"""用本机裸仓验证候选分支的读取、写入和冲突处理。"""

import hashlib
import importlib.util
import json
import subprocess
import tempfile
import unittest
from pathlib import Path


SPEC = importlib.util.spec_from_file_location(
    "upstream_snapshot", Path(__file__).resolve().parents[1] / "lib/upstream-snapshot.py"
)
SYNC = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SYNC)


def write_json(path, data):
    path.write_bytes(json.dumps(data, sort_keys=True).encode("utf-8"))


class UpstreamSnapshotTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="upstream-snapshot-test-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.remote = self.root / "remote.git"
        self.remote.mkdir()
        seed = SYNC.SnapshotGit(self.remote, "sha256", self.remote.as_uri())

        # 仓库只接受普通快进。另两个分支分别保存可核对的基线。
        seed.git("config", "receive.denyNonFastForwards", "true")
        seed.git("config", "receive.denyDeletes", "true")
        tree = seed.git("mktree", data=b"").decode().strip()
        self.main = seed.git("commit-tree", tree, "-m", "测试主线").decode().strip()
        self.static = seed.git("commit-tree", tree, "-m", "测试静态分支").decode().strip()
        seed.git("update-ref", "refs/heads/main", self.main)
        seed.git("update-ref", "refs/heads/candidate-static", self.static)

    def tearDown(self):
        self.assertEqual(self.main, self.ref("refs/heads/main"))
        self.assertEqual(self.static, self.ref("refs/heads/candidate-static"))

    def git(self, *args):
        return subprocess.check_output(["git", "-C", str(self.remote), *args])

    def ref(self, name):
        return self.git("rev-parse", name).decode().strip()

    def client(self, name, kind=SYNC.SnapshotGit):
        work = self.root / name
        work.mkdir()
        return kind(work, "sha256", self.remote.as_uri())

    def candidate(self, name, changed=False, comparison="none"):
        root = self.root / name
        sources, assets = {}, {}
        for source, repository in SYNC.SOURCES.items():
            commit = ("b" if changed and source == "shiguang" else "a") * 40
            sources[source] = {"source": source, "repository": repository, "commit": commit}
            values = {
                "LICENSE": b"MIT fixture",
                "index/root_index.yaml": b"schools: []\n",
                "scripts/parser with space.js": b"// changed\n" if changed else b"// fixture\n",
            }
            for relative, data in values.items():
                key = f"{source}/{relative}"
                path = root / "assets" / key
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(data)
                assets[key] = {"source": source, "relativePath": relative, "commit": commit, "license": "MIT",
                               "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
        write_json(root / "inventory.json", {"version": 1, "sources": sources, "assets": assets})
        write_json(root / "catalog-draft.json", {"version": 2, "schools": [], "adapters": []})
        write_json(root / "report.json", {"comparisonBasis": comparison})
        return root

    def test_first_snapshot_then_fast_forward_and_report_only_noop(self):
        candidate = self.candidate("first")
        previous = self.root / "previous.json"
        self.assertEqual(SYNC.ABSENT, self.client("first-reader").previous(previous))
        self.assertFalse(previous.exists())
        first = self.client("first-writer").publish(SYNC.ABSENT, candidate)
        self.assertEqual(len(first), 64)
        self.assertEqual(self.git("rev-list", "--parents", first).split(), [first.encode()])
        self.assertEqual(self.git("ls-tree", "--name-only", first), b"upstream\n")
        self.assertEqual(self.client("second-reader").previous(previous), first)
        self.assertEqual(previous.read_bytes(), (candidate / "inventory.json").read_bytes())

        changed = self.candidate("updated", changed=True, comparison="previous-inventory")
        second = self.client("second-writer").publish(first, changed)
        self.assertEqual(self.ref(SYNC.REF), second)
        self.assertEqual(self.ref(f"{second}^"), first)
        self.assertEqual(self.git("show", f"{second}:upstream/assets/shiguang/scripts/parser with space.js"),
                         b"// changed\n")
        write_json(changed / "report.json", {"comparisonBasis": "previous-inventory", "newBase": second})
        self.assertIsNone(self.client("no-op-writer").publish(second, changed))
        self.assertEqual(self.ref(SYNC.REF), second)
        self.assertNotIn(second.encode(), self.git("show", f"{second}:upstream/report.json"))

    def test_incomplete_or_corrupt_candidate_leaves_previous_tip(self):
        first = self.client("initial-writer").publish(SYNC.ABSENT, self.candidate("initial"))
        missing = self.candidate("missing", changed=True)
        (missing / "assets/qingyu/LICENSE").unlink()
        with self.assertRaises(FileNotFoundError):
            self.client("missing-writer").publish(first, missing)
        corrupt = self.candidate("corrupt", changed=True)
        (corrupt / "assets/qingyu/LICENSE").write_bytes(b"bad fixture")
        with self.assertRaisesRegex(SYNC.SnapshotError, "摘要"):
            self.client("corrupt-writer").publish(first, corrupt)
        one_source = self.candidate("single-source")
        lock = one_source / "inventory.json"
        inventory = json.loads(lock.read_bytes())
        del inventory["sources"]["qingyu"]
        write_json(lock, inventory)
        with self.assertRaisesRegex(SYNC.SnapshotError, "双源"):
            self.client("single-source-writer").publish(first, one_source)
        unsafe = self.candidate("unsafe")
        lock = unsafe / "inventory.json"
        inventory = json.loads(lock.read_bytes())
        inventory["assets"]["shiguang/../index.yaml"] = inventory["assets"]["shiguang/index/root_index.yaml"]
        write_json(lock, inventory)
        with self.assertRaisesRegex(SYNC.SnapshotError, "路径"):
            self.client("unsafe-writer").publish(first, unsafe)
        self.assertEqual(self.ref(SYNC.REF), first)

    def test_rejects_concurrent_update_after_preflight(self):
        first = self.client("initial-writer").publish(SYNC.ABSENT, self.candidate("initial"))
        winner = self.client("winner")
        competing = self.candidate("competing", changed=True)
        losing = self.candidate("losing", changed=True)
        write_json(losing / "catalog-draft.json", {"version": 2, "schools": [], "adapters": [], "revision": 2})
        committed = []

        class ConcurrentWriter(SYNC.SnapshotGit):
            def git(self, *args, **kwargs):
                if args[0] == "push":
                    committed.append(winner.publish(first, competing))
                return super().git(*args, **kwargs)

        # 在待测推送前插入真正的竞争推送，覆盖最后一次远端查询后的窗口。
        with self.assertRaisesRegex(SYNC.SnapshotError, "Git push"):
            self.client("loser", ConcurrentWriter).publish(first, losing)
        self.assertEqual(len(committed), 1)
        self.assertEqual(self.ref(SYNC.REF), committed[0])
        with self.assertRaisesRegex(SYNC.SnapshotError, "分支已变化"):
            self.client("stale").publish(first, losing)


if __name__ == "__main__":
    unittest.main()
