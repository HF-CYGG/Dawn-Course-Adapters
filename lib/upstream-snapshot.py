"""把已验证的双源候选保存为专用分支的完整快照。"""

import argparse
import base64
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
from collections import Counter
from pathlib import Path


REPOSITORY = "https://github.com/HF-CYGG/Dawn-Course-Adapters.git"
REF = "refs/heads/upstream-candidates"
ABSENT = "absent"
SOURCES = {
    "shiguang": "ShiGuangSchedule/shiguang_warehouse",
    "qingyu": "Mutx163/qingyu_warehouse",
}
INVENTORY_LIMIT = 32 * 1024 * 1024
ASSET_LIMIT = 512 * 1024


class SnapshotError(ValueError):
    """消息只描述失败阶段，不包含候选内容或凭据。"""


def require(condition, message):
    if not condition:
        raise SnapshotError(message)


def oid(value, length):
    return isinstance(value, str) and re.fullmatch(r"[0-9a-f]+", value) and len(value) == length


def document(data):
    try:
        result = json.loads(data.decode("utf-8"))
    except (ValueError, RecursionError):
        raise SnapshotError("候选 JSON 无法读取") from None
    require(isinstance(result, dict), "候选 JSON 须为对象")
    return result


def plain_path(path, kind):
    metadata = path.lstat()
    require(kind(metadata.st_mode) and
            not (getattr(metadata, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT),
            "候选包含链接或非预期的文件类型")


def read_file(path, limit):
    plain_path(path, stat.S_ISREG)
    with path.open("rb") as stream:
        data = stream.read(limit + 1)
    require(0 < len(data) <= limit, "候选文件为空或超过大小上限")
    return data


def candidate_files(root):
    plain_path(root, stat.S_ISDIR)
    inventory_bytes = read_file(root / "inventory.json", INVENTORY_LIMIT)
    draft_bytes = read_file(root / "catalog-draft.json", ASSET_LIMIT)
    report_bytes = read_file(root / "report.json", INVENTORY_LIMIT)
    inventory = document(inventory_bytes)
    sources, assets = inventory.get("sources"), inventory.get("assets")
    require(inventory.get("version") == 1 and isinstance(sources, dict) and sources.keys() == SOURCES.keys()
            and isinstance(assets, dict) and len(assets) <= 24_000, "候选缺少完整的双源清单")
    require(document(draft_bytes).get("version") == 2, "候选缺少 V2 目录")
    require(document(report_bytes).get("comparisonBasis") in ("none", "previous-inventory"), "候选缺少变更报告")
    for source, repository in SOURCES.items():
        info = sources[source]
        require(isinstance(info, dict) and info.get("source") == source and info.get("repository") == repository
                and oid(info.get("commit"), 40), "候选来源或上游提交无效")
        require(f"{source}/LICENSE" in assets and f"{source}/index/root_index.yaml" in assets,
                "候选缺少来源许可或根索引")

    yield "inventory.json", inventory_bytes
    yield "catalog-draft.json", draft_bytes
    yield "report.json", report_bytes
    totals = Counter()
    for key, asset in assets.items():
        source, separator, relative = key.partition("/")
        parts = key.split("/")
        require(separator and source in SOURCES and all(
            part and part.casefold() not in (".", "..", ".git") and not part.endswith((" ", "."))
            and not re.search(r'[\\:*?"<>|\x00-\x1f\x7f]', part) for part in parts
        ), "候选资产路径无效")
        require(isinstance(asset, dict) and asset.get("source") == source and asset.get("relativePath") == relative
                and asset.get("commit") == sources[source]["commit"] and asset.get("license") == "MIT"
                and type(asset.get("bytes")) is int and 0 < asset["bytes"] <= ASSET_LIMIT
                and oid(asset.get("sha256"), 64), "候选资产未绑定到清单")
        path = root / "assets"
        plain_path(path, stat.S_ISDIR)
        for part in parts[:-1]:
            path /= part
            plain_path(path, stat.S_ISDIR)
        data = read_file(path / parts[-1], asset["bytes"])
        require(len(data) == asset["bytes"] and hashlib.sha256(data).hexdigest() == asset["sha256"],
                "候选资产与清单摘要不符")
        totals[source] += len(data)
        require(totals[source] <= 64 * 1024 * 1024, "来源选中资产超过大小上限")
        yield f"assets/{key}", data


class SnapshotGit:
    """只在临时裸仓存取对象，把凭据限制在固定仓库的 Git 请求内。"""

    def __init__(self, work, object_format, remote=REPOSITORY, token=None):
        self.work = work
        self.remote = remote
        self.oid_length = {"sha1": 40, "sha256": 64}[object_format]
        # 沿用镜像发布的凭据隔离，跳过本机 Git 配置和模板钩子。
        self.env = {key: os.environ[key] for key in ("PATH", "SystemRoot") if key in os.environ}
        self.env.update(
            GIT_CONFIG_NOSYSTEM="1",
            GIT_CONFIG_GLOBAL=os.devnull,
            GIT_TERMINAL_PROMPT="0",
            GIT_AUTHOR_NAME="Dawn Course Upstream",
            GIT_AUTHOR_EMAIL="upstream-sync@dawn-course.invalid",
            GIT_COMMITTER_NAME="Dawn Course Upstream",
            GIT_COMMITTER_EMAIL="upstream-sync@dawn-course.invalid",
        )
        self.remote_env = dict(self.env, GIT_ALLOW_PROTOCOL="file" if remote != REPOSITORY else "https")
        if remote == REPOSITORY:
            require(token, "缺少本仓作业令牌")
            credential = base64.b64encode(f"x-access-token:{token}".encode()).decode("ascii")
            self.remote_env.update(
                GIT_CONFIG_COUNT="2",
                GIT_CONFIG_KEY_0="http.followRedirects",
                GIT_CONFIG_VALUE_0="false",
                GIT_CONFIG_KEY_1=f"http.{REPOSITORY}.extraHeader",
                GIT_CONFIG_VALUE_1=f"Authorization: Basic {credential}",
            )
        self.git("init", "--bare", "--quiet", "--template=", f"--object-format={object_format}")

    def git(self, *args, data=None, remote=False):
        result = subprocess.run(
            ["git", *args], cwd=self.work, env=self.remote_env if remote else self.env,
            input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=120, check=False,
        )
        require(result.returncode == 0, f"Git {args[0]} 失败（退出 {result.returncode}）")
        return result.stdout

    def tip(self):
        line = self.git("ls-remote", "--refs", "--", self.remote, REF, remote=True).decode("ascii")
        if not line:
            return ABSENT
        base = line.partition("\t")[0]
        require(oid(base, self.oid_length) and line == f"{base}\t{REF}\n", "候选分支查询结果无效")
        return base

    def fetch(self, expected):
        self.git("fetch", "--depth=1", "--no-tags", "--no-recurse-submodules", "--",
                 self.remote, REF, remote=True)
        require(self.git("rev-parse", "FETCH_HEAD").decode().strip() == expected, "候选分支已变化")
        root = self.git("ls-tree", "-z", expected)
        require(re.fullmatch(rb"040000 tree [0-9a-f]+\tupstream\x00", root), "候选分支缺少专用目录或含额外根条目")

    def previous(self, output):
        base = self.tip()
        if base != ABSENT:
            self.fetch(base)
            entry = self.git("ls-tree", "-z", base, "--", "upstream/inventory.json")
            require(re.fullmatch(rb"100644 blob [0-9a-f]+\tupstream/inventory\.json\x00", entry),
                    "上次快照缺少普通清单文件")
            blob = f"{base}:upstream/inventory.json"
            size = int(self.git("cat-file", "-s", blob))
            require(0 < size <= INVENTORY_LIMIT, "上次快照清单大小无效")
            with output.open("xb") as stream:
                stream.write(self.git("cat-file", "blob", blob))
        return base

    def comparable(self, tree):
        # 比较实际写入的目录、清单与资产。报告依赖上次清单，单独变化不产生提交。
        entries = self.git("ls-tree", "-z", f"{tree}:upstream").split(b"\x00")
        require(any(re.fullmatch(rb"100644 blob [0-9a-f]+\treport\.json", entry) for entry in entries),
                "候选快照缺少普通变更报告")
        return [entry for entry in entries if entry.partition(b"\t")[2] != b"report.json"]

    def publish(self, expected, candidate):
        require(self.tip() == expected, "候选生成后分支已变化")
        if expected != ABSENT:
            self.fetch(expected)
        entries = bytearray()
        for path, data in candidate_files(candidate):
            blob = self.git("hash-object", "-w", "--stdin", data=data).strip()
            entries.extend(b"100644 " + blob + b"\tupstream/" + path.encode("utf-8") + b"\x00")
        self.git("update-index", "-z", "--index-info", data=entries)
        tree = self.git("write-tree").decode().strip()
        require(self.tip() == expected, "候选写入前分支已变化")
        if expected != ABSENT and self.comparable(tree) == self.comparable(expected):
            return None
        parents = [] if expected == ABSENT else ["-p", expected]
        commit = self.git("commit-tree", tree, *parents, "-m", "同步双源学校适配候选").decode().strip()
        # 普通推送以本次检查的提交为父提交。服务端分支规则禁止删除或非快进更新。
        self.git("push", "--porcelain", "--", self.remote, f"{commit}:{REF}", remote=True)
        return commit


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["previous", "publish"])
    parser.add_argument("path", type=Path)
    parser.add_argument("--base")
    args = parser.parse_args()
    event_sha = os.environ.get("GITHUB_SHA", "")
    require(oid(event_sha, 40) or oid(event_sha, 64), "无法从 GitHub 提交识别本仓 Git 对象格式")
    with tempfile.TemporaryDirectory(prefix="upstream-git-") as work:
        repo = SnapshotGit(work, "sha256" if len(event_sha) == 64 else "sha1",
                           token=os.environ.get("DAWN_UPSTREAM_GIT_TOKEN"))
        if args.command == "previous":
            print(repo.previous(args.path))
        else:
            require(args.base == ABSENT or oid(args.base, repo.oid_length), "缺少候选的比较基准")
            commit = repo.publish(args.base, args.path)
            print(f"候选快照 {commit}" if commit else "候选内容未变化")


if __name__ == "__main__":
    try:
        main()
    except SnapshotError as error:
        sys.exit(str(error))
    except (OSError, subprocess.TimeoutExpired, ValueError):
        sys.exit("候选文件或 Git 对象读取失败")
