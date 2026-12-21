"""用临时裸仓和模拟 PR API 核对双源同步边界。"""

import hashlib
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from urllib.error import HTTPError


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("upstream_snapshot", ROOT / "lib/upstream-snapshot.py")
SYNC = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SYNC)
NOTICE = (ROOT / SYNC.NOTICE).read_bytes()
SCOPED_NOTICE = NOTICE.replace("2025 星河欲转".encode(), "2026 合成维护者".encode())
SCOPED_LICENSE = "qingyu_only/LIGHT/LICENSE"
PARSER = "resources/EXAMPLE/parser.js"
LIGHT = "resources/LIGHT/parser.js"
TIMES = "resources/LIGHT/times.json"
DAWN = {"id": "DAWN", "name": "人工维护示例", "initial": "D", "resource_folder": "DAWN"}


def json_bytes(data):
    return json.dumps(data, sort_keys=True).encode("utf-8")


class Pulls:
    """仅模拟当前开放 PR，分支头从临时 Git 远端读取。"""

    def __init__(self, remote):
        self.remote = remote
        self.number = None
        self.creates = 0
        self.denied = False

    def open(self):
        if self.number:
            return {"number": self.number, "head": {"sha": self.remote.tip(SYNC.REF)}}
        return None

    def create(self, commit):
        if self.denied:
            raise SYNC.SnapshotError("创建同步 PR 被拒（HTTP 403）")
        self.creates += 1
        self.number = self.creates
        return self.number


class UpstreamSnapshotTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="upstream-sync-test-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.remote = self.root / "remote.git"
        self.remote.mkdir()
        self.seed = SYNC.SnapshotGit(self.remote, "sha256", self.remote.as_uri())
        self.seed.git("config", "receive.denyNonFastForwards", "true")
        self.seed.git("config", "receive.denyDeletes", "true")
        self.main = self.commit({
            SYNC.NOTICE: NOTICE,
            "resources/DAWN/dawn.json": b"reviewed",
            "resources/DAWN/parser.js": b"authorized parser",
            SYNC.ROOT_INDEX: json_bytes({"schools": [DAWN]}),
        })
        self.seed.git("update-ref", SYNC.MAIN, self.main)
        self.seed.git("update-ref", "refs/heads/candidate-static", self.main)
        self.seed.git("update-ref", "refs/heads/upstream-candidates", self.main)
        self.pulls = Pulls(self.seed)

    def tearDown(self):
        self.assertEqual(self.main, self.seed.tip(SYNC.MAIN))
        for ref in ("candidate-static", "upstream-candidates"):
            self.assertEqual(self.seed.tip("refs/heads/" + ref),
                             self.seed.git("rev-list", "--max-parents=0", self.main).decode().strip())

    def commit(self, changes, parent=None, title="测试主线", merges=()):
        if parent:
            self.seed.git("read-tree", parent)
        for path, data in changes.items():
            blob = self.seed.git("hash-object", "-w", "--stdin", data=data).decode().strip()
            self.seed.git("update-index", "--add", "--cacheinfo", "100644", blob, path)
        tree = self.seed.git("write-tree").decode().strip()
        parents = [p for sha in ((parent,) if parent else ()) + merges for p in ("-p", sha)]
        return self.seed.git("commit-tree", tree, *parents, "-m", title).decode().strip()

    def merge(self, head, changes=None):
        # 模拟 main 合并审查后的文件，可同时包含人工修订。
        self.seed.git("read-tree", head)
        tree = self.seed.git("write-tree").decode().strip()
        self.main = self.seed.git("commit-tree", tree, "-p", self.main, "-m", "测试压缩合并").decode().strip()
        if changes:
            self.main = self.commit(changes, self.main)
        self.seed.git("update-ref", SYNC.MAIN, self.main)
        self.pulls.number = None

    def client(self, name, kind=SYNC.SnapshotGit):
        work = self.root / name
        work.mkdir()
        return kind(work, "sha256", self.remote.as_uri())

    def candidate(self, name, *, revision="a", previous=None, withdraw=False, conflict=False):
        root = self.root / name
        sources, assets, adapters, indexes = {}, {}, {}, {}
        for source, repository in SYNC.SOURCES.items():
            commit = revision * 40
            sources[source] = {"source": source, "repository": repository, "commit": commit}
            codes = ["EXAMPLE", "DAWN"]
            if source == "qingyu" and not withdraw:
                codes.append("LIGHT")
            indexes[source] = {
                code: {"id": code, "name": code, "initial": code[0], "resource_folder": code} for code in codes
            }
            values = {
                "LICENSE": (NOTICE, "license", ["LICENSE"]),
                SYNC.ROOT_INDEX: (json_bytes({"schools": list(indexes[source].values())}), "root-index", ["LICENSE"]),
            }
            for code in codes:
                base = ("qingyu_only/" if code == "LIGHT" else "resources/") + code
                declaration = f"{base}/adapters.yaml"
                script = f"{base}/parser.js"
                times = f"{base}/times.json" if code == "LIGHT" else None
                local_license = f"{base}/LICENSE" if times else None
                license_paths = ["LICENSE", local_license] if local_license else ["LICENSE"]
                data = f"// {revision}\n".encode()
                if conflict and source == "qingyu" and code == "EXAMPLE":
                    data += b"// alternative\n"
                row = {"adapter_id": "A", "adapter_name": "示例", "category": "BACHELOR_AND_ASSOCIATE",
                       "asset_js_path": "parser.js", "import_url": "https://example.invalid",
                       "maintainer": "示例维护者", "description": "示例"}
                if times:
                    row["time_schemes_file"] = "times.json"
                    values[times] = (b"{}\n", "time-schemes", license_paths)
                    # 固定 Android CLI 为许可证本身只记录原路径，使用它的资产另列许可链。
                    values[local_license] = (SCOPED_NOTICE, "license", [local_license])
                values[declaration] = (json_bytes({"adapters": [row]}), "adapter-index", license_paths)
                values[script] = (data, "browser-script-source", license_paths)
                adapters[f"{source}/{base}/A"] = {
                    "source": source, "upstreamSchoolId": code, "upstreamAdapterId": "A",
                    "upstreamVariant": "qingyu_only" if code == "LIGHT" else "resources",
                    "indexPath": declaration, "scriptPath": script, "timeSchemesPath": times,
                    "metadataSha256": hashlib.sha256(json_bytes(row)).hexdigest(),
                    "scriptSha256": hashlib.sha256(data).hexdigest(), "timeSchemesSha256": "times" if times else None,
                }
            for relative, (data, kind, licenses) in values.items():
                key = f"{source}/{relative}"
                path = root / "assets" / key
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(data)
                assets[key] = {"source": source, "repository": repository, "relativePath": relative,
                               "commit": commit, "license": "MIT", "licensePaths": licenses, "kind": kind,
                               "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
        (root / "inventory.json").write_bytes(json_bytes(
            {"version": 1, "sources": sources, "assets": assets, "indexes": indexes, "adapters": adapters}
        ))
        (root / "catalog-draft.json").write_bytes(json_bytes({"version": 2}))
        (root / "report.json").write_bytes(json_bytes({
            "comparisonBasis": "previous-inventory" if previous else "none",
            "comparedSources": {source: previous * 40 for source in sources} if previous else {},
        }))
        return root

    def plan(self, name, candidate):
        plan = self.root / ("plan-" + name)
        self.client("generate-" + name).generate(self.main, candidate, plan)
        return plan

    def publish(self, name, candidate):
        return self.client(name).publish(self.main, self.plan(name, candidate), self.pulls)

    def show(self, ref, path):
        return self.seed.git("show", f"{ref}:{path}")

    def test_first_update_repeat_and_main_noop(self):
        previous = self.root / "previous.json"
        self.client("before").previous(self.main, previous)
        self.assertFalse(previous.exists())
        candidate = self.candidate("first")
        self.assertEqual("已创建同步 PR #1", self.publish("writer", candidate))
        first = self.seed.tip(SYNC.REF)
        self.assertEqual(self.main, self.seed.git("rev-parse", f"{first}^").decode().strip())
        self.assertEqual(b"// a\n", self.show(SYNC.REF, PARSER))
        self.assertEqual(b"authorized parser", self.show(SYNC.REF, "resources/DAWN/parser.js"))
        self.assertEqual(b"reviewed", self.show(SYNC.REF, "resources/DAWN/dawn.json"))
        self.assertEqual(NOTICE, self.show(SYNC.REF, SYNC.NOTICE))
        files = self.seed.entries(first)
        self.assertFalse(any(path.startswith("upstream/assets/") for path in files))
        self.assertNotIn("resources/EXAMPLE/dawn.json", files)
        self.assertNotIn("index/school_index.sig.json", files)
        license_path, = [path for path in files if path.startswith("resources/LIGHT/LICENSE.qingyu.")]
        self.assertEqual(SCOPED_NOTICE, self.show(SYNC.REF, license_path))
        managed = json.loads(self.show(SYNC.REF, SYNC.MANAGED))
        self.assertEqual(managed["light"]["files"][license_path], {
            "source": f"qingyu/{SCOPED_LICENSE}", "sha256": hashlib.sha256(SCOPED_NOTICE).hexdigest(),
        })
        assets = json.loads(self.show(SYNC.REF, SYNC.INVENTORY))["assets"]
        self.assertEqual([SCOPED_LICENSE], assets[f"qingyu/{SCOPED_LICENSE}"]["licensePaths"])
        self.assertEqual(["LICENSE", SCOPED_LICENSE], assets["qingyu/qingyu_only/LIGHT/times.json"]["licensePaths"])
        self.assertEqual(b"{}\n", self.show(SYNC.REF, TIMES))
        self.assertIn(b"time_schemes_file: times.json", self.show(SYNC.REF, "resources/LIGHT/adapters.yaml"))
        self.assertIn(b"id: LIGHT", self.show(SYNC.REF, SYNC.ROOT_INDEX))
        self.assertEqual("无新变更，保留同步 PR #1", self.publish("repeat", candidate))
        self.assertEqual(first, self.seed.tip(SYNC.REF))

        changed = self.candidate("changed", revision="b", conflict=True)
        self.assertEqual("已更新同步 PR #1", self.publish("updater", changed))
        second = self.seed.tip(SYNC.REF)
        self.assertEqual(first, self.seed.git("rev-parse", f"{second}^").decode().strip())
        self.assertEqual(1, self.pulls.creates)
        report = json.loads(self.show(SYNC.REF, "upstream/report.json"))
        self.assertEqual("shiguang/resources/EXAMPLE/A",
                         report["sharedAdapterDifferences"]["qingyu/resources/EXAMPLE/A"])

        self.merge(second)
        self.assertEqual(b"// b\n", self.show(SYNC.MAIN, PARSER))
        self.assertIn(b"id: EXAMPLE", self.show(SYNC.MAIN, SYNC.ROOT_INDEX))
        self.client("after").previous(self.main, previous)
        self.assertEqual(previous.read_bytes(), (changed / "inventory.json").read_bytes())
        repeated = self.candidate("after-merge", revision="b", previous="b", conflict=True)
        self.assertEqual("本次与 main 相同，无同步 PR", self.publish("after-merge-writer", repeated))
        self.assertEqual(second, self.seed.tip(SYNC.REF))

    def test_next_pr_updates_untouched_school_and_protects_reviewed_school(self):
        self.publish("first", self.candidate("initial"))
        first = self.seed.tip(SYNC.REF)
        self.merge(first, {PARSER: b"// reviewed edit\n", "resources/EXAMPLE/dawn.json": b"latest review"})
        newer = self.candidate("later", revision="b", previous="a")
        self.assertEqual("已创建同步 PR #2", self.publish("second", newer))
        head = self.seed.tip(SYNC.REF)
        self.assertEqual(b"// reviewed edit\n", self.show(head, PARSER))
        self.assertEqual(b"// b\n", self.show(head, LIGHT))
        self.assertEqual(b"latest review", self.show(head, "resources/EXAMPLE/dawn.json"))
        report = json.loads(self.show(head, SYNC.REPORT))
        self.assertIn("example", report["protectedLocalSchools"])
        self.assertEqual([first, self.main],
                         self.seed.git("show", "-s", "--format=%P", head).decode().split())
        self.merge(head)
        self.assertEqual(b"// b\n", self.show(SYNC.MAIN, LIGHT))

        withdrawn = self.candidate("withdrawn", revision="c", previous="b", withdraw=True)
        self.assertEqual("已创建同步 PR #3", self.publish("third", withdrawn))
        self.assertEqual(b"// b\n", self.show(SYNC.REF, LIGHT))
        report = json.loads(self.show(SYNC.REF, SYNC.REPORT))
        self.assertEqual(["light"], report["retainedWithdrawnSchools"])

    def test_case_collision_keeps_dawn_folder_and_blocks_unapproved_plan_path(self):
        self.main = self.commit({"resources/example/parser.js": b"existing"}, self.main)
        self.seed.git("update-ref", SYNC.MAIN, self.main)
        candidate = self.candidate("with-collision")
        self.assertEqual("已创建同步 PR #1", self.publish("case-collision", candidate))
        self.assertEqual(b"existing", self.show(SYNC.REF, "resources/example/parser.js"))
        self.assertNotIn(PARSER, self.seed.entries(self.seed.tip(SYNC.REF)))

        plan = self.plan("tampered", candidate)
        manifest = json.loads((plan / "plan.json").read_bytes())
        manifest["files"]["resources/EXAMPLE/dawn.json"] = "0" * 64
        (plan / "plan.json").write_bytes(json_bytes(manifest))
        with self.assertRaisesRegex(SYNC.SnapshotError, "未授权路径"):
            self.client("invalid").publish(self.main, plan, self.pulls)

    def test_permission_denial_leaves_recoverable_branch_and_reports_failure(self):
        first = self.candidate("pending")
        self.pulls.denied = True
        with self.assertRaisesRegex(SYNC.SnapshotError, "创建同步 PR 被拒"):
            self.publish("denied", first)
        head = self.seed.tip(SYNC.REF)
        self.assertIsNotNone(head)
        self.assertIsNone(self.pulls.open())
        self.pulls.denied = False
        self.assertEqual("已创建同步 PR #1", self.publish("retry", first))
        self.assertEqual(head, self.seed.tip(SYNC.REF))

    def test_open_pr_fast_forwards_after_main_empty_commit(self):
        candidate = self.candidate("candidate")
        self.publish("first", candidate)
        old_head = self.seed.tip(SYNC.REF)
        old_main = self.main
        self.main = self.commit({}, old_main, title="测试主线上空提交")
        self.seed.git("update-ref", SYNC.MAIN, self.main)
        self.assertNotEqual(old_main, self.main)
        self.assertEqual(self.seed.git("rev-parse", f"{old_main}^{{tree}}"),
                         self.seed.git("rev-parse", f"{self.main}^{{tree}}"))

        self.assertEqual("已更新同步 PR #1", self.publish("new-base", candidate))
        new_head = self.seed.tip(SYNC.REF)
        self.assertEqual([old_head, self.main],
                         self.seed.git("show", "-s", "--format=%P", new_head).decode().split())
        self.assertEqual(self.seed.git("rev-parse", f"{old_head}^{{tree}}"),
                         self.seed.git("rev-parse", f"{new_head}^{{tree}}"))
        self.assertEqual("无新变更，保留同步 PR #1", self.publish("repeat-new-base", candidate))
        self.assertEqual(new_head, self.seed.tip(SYNC.REF))
        self.assertEqual(1, self.pulls.creates)

    def test_rechecks_main_after_push_before_confirming_or_creating_pr(self):
        outer = self

        class MainAdvancesOnPush(SYNC.SnapshotGit):
            def git(self, *args, **kwargs):
                result = super().git(*args, **kwargs)
                if args[0] == "push":
                    outer.main = outer.commit({}, outer.main, title="测试推送期间 main 前进")
                    outer.seed.git("update-ref", SYNC.MAIN, outer.main)
                return result

        for revision, expected_pr, retry_result in (
            ("a", None, "已创建同步 PR #1"),
            ("b", 1, "已更新同步 PR #1"),
        ):
            with self.subTest(existing_pr=expected_pr):
                previous_main = self.main
                candidate = self.candidate(f"candidate-{revision}", revision=revision)
                plan = self.plan(f"race-{revision}", candidate)
                with self.assertRaisesRegex(SYNC.SnapshotError, "确认同步 PR 前 main 已前进"):
                    self.client(f"racing-{revision}", MainAdvancesOnPush).publish(previous_main, plan, self.pulls)
                accepted = self.seed.tip(SYNC.REF)
                self.assertNotEqual(previous_main, self.main)
                self.assertEqual(expected_pr, self.pulls.number)
                self.assertIn(previous_main,
                              self.seed.git("show", "-s", "--format=%P", accepted).decode().split())
                self.assertEqual(retry_result, self.publish(f"retry-{revision}", candidate))
                recovered = self.seed.tip(SYNC.REF)
                self.assertEqual([accepted, self.main],
                                 self.seed.git("show", "-s", "--format=%P", recovered).decode().split())
                self.assertEqual(self.seed.git("rev-parse", f"{accepted}^{{tree}}"),
                                 self.seed.git("rev-parse", f"{recovered}^{{tree}}"))

    def test_invalid_asset_license_or_wrong_source_never_pushes(self):
        self.publish("initial", self.candidate("initial-candidate"))
        head = self.seed.tip(SYNC.REF)
        for problem in ("bad-bytes", "missing-license", "wrong-source", "bad-path",
                        "bad-license-self-reference", "bad-mit-notice"):
            with self.subTest(problem=problem):
                candidate = self.candidate(problem, revision="b")
                lock = candidate / "inventory.json"
                inventory = json.loads(lock.read_bytes())
                asset = inventory["assets"]["qingyu/" + PARSER]
                if problem == "bad-bytes":
                    (candidate / "assets/qingyu" / PARSER).write_bytes(b"corrupt")
                elif problem == "missing-license":
                    asset["licensePaths"].append("resources/EXAMPLE/OTHER-LICENSE")
                elif problem == "wrong-source":
                    asset["repository"] = "other/repo"
                elif problem == "bad-path":
                    inventory["assets"]["qingyu/../LICENSE"] = asset
                else:
                    key = f"qingyu/{SCOPED_LICENSE}"
                    license_asset = inventory["assets"][key]
                    if problem == "bad-license-self-reference":
                        license_asset["licensePaths"] = ["LICENSE", SCOPED_LICENSE]
                    else:
                        truncated = SCOPED_NOTICE.split(b"THE SOFTWARE IS PROVIDED")[0]
                        (candidate / "assets" / key).write_bytes(truncated)
                        license_asset.update(bytes=len(truncated), sha256=hashlib.sha256(truncated).hexdigest())
                lock.write_bytes(json_bytes(inventory))
                with self.assertRaises(SYNC.SnapshotError):
                    self.publish(problem + "-writer", candidate)
                self.assertEqual(head, self.seed.tip(SYNC.REF))

    def test_refuses_human_branch_and_racing_push(self):
        candidate = self.candidate("candidate")
        outer = self

        class ConcurrentWriter(SYNC.SnapshotGit):
            def git(self, *args, **kwargs):
                if args[0] == "push":
                    human = outer.commit({"README.md": b"human branch"}, outer.main)
                    outer.seed.git("update-ref", SYNC.REF, human)
                return super().git(*args, **kwargs)

        # 在最后一次远端查询之后插入竞争写入，由普通推送拒绝非快进。
        plan = self.plan("race-source", candidate)
        with self.assertRaisesRegex(SYNC.SnapshotError, "Git push"):
            self.client("racing", ConcurrentWriter).publish(self.main, plan, self.pulls)
        human = self.seed.tip(SYNC.REF)
        with self.assertRaisesRegex(SYNC.SnapshotError, "包含其他提交"):
            self.publish("retry", candidate)
        self.assertEqual(human, self.seed.tip(SYNC.REF))
        self.assertIsNone(self.pulls.open())

    def test_api_rejects_other_pr_and_reports_403(self):
        pulls = SYNC.SyncPulls("fixture")

        class Forbidden:
            def open(self, request, timeout):
                raise HTTPError(request.full_url, 403, "", None, None)

        pulls.http = Forbidden()
        with self.assertRaisesRegex(SYNC.SnapshotError, "允许 GitHub Actions 创建 PR"):
            pulls.create("unused")
        with self.assertRaisesRegex(SYNC.SnapshotError, "非本工作流"):
            pulls.check({"state": "open", "user": {"login": "other"}})


if __name__ == "__main__":
    unittest.main()
