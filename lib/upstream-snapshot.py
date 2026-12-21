"""将双源候选作为数据送入 main 的同步 PR。"""

import argparse
import base64
import hashlib
import json
import os
import re
import runpy
import stat
import subprocess
import sys
import tempfile
from collections import Counter
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import HTTPRedirectHandler, Request, build_opener


PROJECT = "HF-CYGG/Dawn-Course-Adapters"
REPOSITORY = f"https://github.com/{PROJECT}.git"
MAIN = "refs/heads/main"
BRANCH = "automation/upstream-sync"
REF = f"refs/heads/{BRANCH}"
BOT = "upstream-sync@dawn-course.invalid"
SUBJECT = "同步双源学校适配原件"
NOTICE = "LICENSES/upstream-MIT.txt"
INVENTORY = "upstream/inventory.json"
MANAGED = "upstream/managed.json"
REPORT = "upstream/report.json"
ROOT_INDEX = "index/root_index.yaml"
CODE = r"[A-Za-z0-9][A-Za-z0-9_-]{0,79}"
FILE = r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}"
SCHOOL_FILE = re.compile(rf"resources/{CODE}/(?:{CODE}/){{0,3}}{FILE}")
LICENSE_NAME = re.compile(r"(?:LICEN[CS]E|COPYING)(?:[-_.][A-Za-z0-9_.-]+)?", re.I)
# 与固定 Android CLI 的 MIT 正文比较语义一致。只有校验时归一化空白。
MIT_BODY_START = "Permission is hereby granted"
MIT_BODY_SHA256 = "fe2a9817987f862eaced948f0468c7f51d2fedfc48c5c505b246a49a3870e9a5"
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


def validate_mit(data):
    """允许原始版权和排版不同，确保 MIT 授权、保留声明及免责正文完整。"""
    header, start, body = data.decode("utf-8-sig").partition(MIT_BODY_START)
    notices = [line.strip() for line in header.splitlines() if line.strip()]
    require(len(notices) >= 2 and notices[0] == "MIT License" and
            all(re.fullmatch(r"Copyright \(c\) \S+\s+\S.*", line) for line in notices[1:]),
            "来源 MIT 许可证标题或版权声明无效")
    normalized = " ".join((start + body).split()).encode("utf-8")
    require(start and digest(normalized) == MIT_BODY_SHA256, "来源 MIT 许可证的授权或免责正文不完整")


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
    paths = set()
    for key, asset in assets.items():
        source, separator, relative = key.partition("/")
        parts = key.split("/")
        require(separator and source in SOURCES and all(
            part and part.casefold() not in (".", "..", ".git") and not part.endswith((" ", "."))
            and not re.search(r'[\\:*?"<>|\x00-\x1f\x7f]', part) for part in parts
        ), "候选资产路径无效")
        require(key.casefold() not in paths, "候选资产路径大小写冲突")
        paths.add(key.casefold())
        require(isinstance(asset, dict) and asset.get("source") == source and asset.get("relativePath") == relative
                and asset.get("repository") == SOURCES[source]
                and asset.get("commit") == sources[source]["commit"] and asset.get("license") == "MIT"
                and type(asset.get("bytes")) is int and 0 < asset["bytes"] <= ASSET_LIMIT
                and oid(asset.get("sha256"), 64), "候选资产未绑定到清单")
        kind = asset.get("kind")
        require(kind in ("license", "root-index", "adapter-index", "browser-script-source", "time-schemes"),
                "候选包含非上游资产")
        licenses = asset.get("licensePaths")
        if kind == "license":
            # 上游根及局部许可证在清单中仅自引用，普通资产另列适用的许可链。
            require(licenses == [relative] and LICENSE_NAME.fullmatch(parts[-1]),
                    "来源许可证资产必须仅自引用原路径")
        else:
            require(isinstance(licenses, list) and "LICENSE" in licenses and all(
                isinstance(license_path, str)
                and (license_path == "LICENSE" or relative.startswith(license_path.rpartition("/")[0] + "/"))
                and isinstance(assets.get(f"{source}/{license_path}"), dict)
                and assets[f"{source}/{license_path}"].get("kind") == "license"
                for license_path in licenses
            ), "候选资产缺少适用的来源许可证")
        path = root / "assets"
        plain_path(path, stat.S_ISDIR)
        for part in parts[:-1]:
            path /= part
            plain_path(path, stat.S_ISDIR)
        data = read_file(path / parts[-1], asset["bytes"])
        require(len(data) == asset["bytes"] and digest(data) == asset["sha256"],
                "候选资产与清单摘要不符")
        if kind == "license":
            validate_mit(data)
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
            GIT_AUTHOR_EMAIL=BOT,
            GIT_COMMITTER_NAME="Dawn Course Upstream",
            GIT_COMMITTER_EMAIL=BOT,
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

    def tip(self, ref):
        line = self.git("ls-remote", "--refs", "--", self.remote, ref, remote=True).decode("ascii")
        if not line:
            return None
        commit = line.partition("\t")[0]
        require(oid(commit, self.oid_length) and line == f"{commit}\t{ref}\n", "同步分支查询结果无效")
        return commit

    def fetch(self, ref, expected):
        self.git("fetch", "--depth=1", "--no-tags", "--no-recurse-submodules", "--",
                 self.remote, ref, remote=True)
        require(self.git("rev-parse", "FETCH_HEAD").decode().strip() == expected, "读取期间远端分支已变化")

    def entries(self, base):
        paths = {}
        for entry in self.git("ls-tree", "-r", "-z", base).split(b"\x00"):
            if entry:
                description, _, path = entry.partition(b"\t")
                mode, _, blob = description.decode("ascii").split(" ")
                paths[path.decode("utf-8")] = (mode, blob)
        return paths

    def blob(self, entry, limit):
        require(entry is not None and entry[0] == "100644", "预期普通资料文件")
        size = int(self.git("cat-file", "-s", entry[1]))
        require(0 < size <= limit, "资料文件大小无效")
        return self.git("cat-file", "blob", entry[1])

    def previous(self, main, output):
        self.fetch(MAIN, main)
        previous = self.entries(main).get(INVENTORY)
        if previous is not None:
            with output.open("xb") as stream:
                stream.write(self.blob(previous, INVENTORY_LIMIT))

    def generate(self, main, candidate, output):
        self.fetch(MAIN, main)
        planned = plan_sources(self, main, candidate)
        output.mkdir()
        for path, data in planned.items():
            target = output / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
        (output / "plan.json").write_bytes(json_bytes({
            "base": main, "files": {path: digest(data) for path, data in planned.items()}
        }))

    def prepare(self, main, plan, pulls):
        updates = read_plan(main, plan)
        require(self.tip(MAIN) == main, "main 已前进，请从当前 main 重新运行")
        self.fetch(MAIN, main)
        check_destinations(self.entries(main), updates)
        existing = pulls.open()
        old_head = self.tip(REF)
        if existing:
            require(existing["head"]["sha"] == old_head, "同步 PR 与分支头不一致")
        parents = ["-p", main]
        based_on_main = old_head == main
        if old_head and old_head != main:
            self.fetch(REF, old_head)
            author = self.git("show", "-s", "--format=%ce%x00%s", old_head).decode("utf-8").rstrip("\n")
            require(author == BOT + "\x00" + SUBJECT, "同步分支包含其他提交，请维护者处理")
            # 只浅取远端分支头。每次新写入直接记录 main 父提交，便于下次证明基线。
            parents = ["-p", old_head, "-p", main]
            prior_parents = self.git("cat-file", "commit", old_head).split(b"\n\n", 1)[0].splitlines()
            based_on_main = b"parent " + main.encode("ascii") in prior_parents
        if not updates:
            require(not existing, "main 已包含本次同步结果，仍有开放同步 PR，请维护者核对")
            return None
        self.git("read-tree", main)
        entries = bytearray()
        for path, data in updates.items():
            blob = self.git("hash-object", "-w", "--stdin", data=data).strip()
            entries.extend(b"100644 " + blob + b"\t" + path.encode("utf-8") + b"\x00")
        self.git("update-index", "-z", "--index-info", data=entries)
        tree = self.git("write-tree").decode("ascii").strip()
        # 同一 main 及同一候选复用待审提交。上次建 PR 被拒时仍可继续恢复。
        if based_on_main and self.git("rev-parse", f"{old_head}^{{tree}}").decode("ascii").strip() == tree:
            require(self.tip(MAIN) == main and self.tip(REF) == old_head, "核对期间远端分支已变化")
            return old_head, existing, False

        commit = self.git("commit-tree", tree, *parents, "-m", SUBJECT).decode("ascii").strip()
        require(self.tip(MAIN) == main and self.tip(REF) == old_head, "写入前远端分支已变化")
        self.git("push", "--porcelain", "--", self.remote, f"{commit}:{REF}", remote=True)
        return commit, existing, True

    def publish(self, main, plan, pulls):
        prepared = self.prepare(main, plan, pulls)
        if prepared is None:
            return "本次与 main 相同，无同步 PR"
        commit, existing, updated = prepared
        current = pulls.open()
        if not current:
            require(self.tip(REF) == commit, "创建 PR 前同步分支已变化")
        # 普通推送只更新同步分支，main 可能在分支写入窗口内前进。
        require(self.tip(MAIN) == main, "确认同步 PR 前 main 已前进，请从当前 main 重新运行")
        if current:
            require(current["head"]["sha"] == commit and
                    (not existing or current["number"] == existing["number"]), "同步 PR 已变化")
            action = "已更新" if updated else "无新变更，保留"
            return f"{action}同步 PR #{current['number']}"
        require(not existing, "写入期间同步 PR 已关闭，请维护者核对")
        number = pulls.create(commit)
        return f"已创建同步 PR #{number}"


def digest(data):
    return hashlib.sha256(data).hexdigest()


def json_bytes(value):
    return (json.dumps(value, ensure_ascii=False, sort_keys=True, indent=2) + "\n").encode("utf-8")


def school_path(path):
    if not SCHOOL_FILE.fullmatch(path):
        return False
    tail = path.split("/")[2:]
    return ("fixtures" not in [part.casefold() for part in tail[:-1]]
            and tail[-1].casefold() != "dawn.json"
            and ((len(tail) == 1 and (tail[0] == "adapters.yaml" or LICENSE_NAME.fullmatch(tail[0])))
                 or tail[-1].lower().endswith((".js", ".json", ".yaml", ".yml"))))


def check_destinations(current, updates):
    """防止计划在已有树上增加大小写别名，或以文件占据原目录。"""
    files, directories = {}, {}
    for path in current:
        key = path.casefold()
        files[key] = path if key not in files else None
        parent = path.rpartition("/")[0]
        while parent:
            key = parent.casefold()
            if key in directories:
                if directories[key] != parent:
                    directories[key] = None
                break
            directories[key] = parent
            parent = parent.rpartition("/")[0]
    for path in updates:
        key = path.casefold()
        require(key not in directories and files.get(key, path) == path
                and current.get(path, ("100644", ""))[0] == "100644",
                "写入路径与 main 文件类型或大小写冲突")
        parent = path.rpartition("/")[0]
        while parent:
            key = parent.casefold()
            require(key not in files and directories.get(key, parent) == parent,
                    "写入路径与 main 父目录冲突")
            parent = parent.rpartition("/")[0]


def read_plan(main, root):
    """写入作业只校验基线、允许写入的路径和字节绑定。"""
    plain_path(root, stat.S_ISDIR)
    plan = document(read_file(root / "plan.json", INVENTORY_LIMIT))
    files = plan.get("files")
    require(plan.get("base") == main and isinstance(files, dict) and len(files) <= 24_000,
            "同步计划未绑定到本次 main")
    require(not files or REPORT in files, "变更计划缺少审阅报告")
    updates = {}
    seen = {}
    total = 0
    for path, fingerprint in files.items():
        metadata = path in (INVENTORY, MANAGED, REPORT)
        require(metadata or path == ROOT_INDEX or school_path(path), "同步计划包含未授权路径")
        target = root
        for part in path.split("/")[:-1]:
            target /= part
            plain_path(target, stat.S_ISDIR)
        data = read_file(target / path.rsplit("/", 1)[-1], INVENTORY_LIMIT if metadata else ASSET_LIMIT)
        require(digest(data) == fingerprint, "同步计划与文件摘要不符")
        total += len(data)
        require(total <= 192 * 1024 * 1024, "同步计划文件总量过大")
        prefix = ""
        for part in path.split("/"):
            prefix = f"{prefix}/{part}" if prefix else part
            require(seen.setdefault(prefix.casefold(), prefix) == prefix, "同步计划路径大小写冲突")
        updates[path] = data
    return updates


def rows_by_key(rows, field, limit):
    require(isinstance(rows, list) and len(rows) <= limit, "上游索引或登记行数量无效")
    result = {}
    for row in rows:
        require(isinstance(row, dict) and re.fullmatch(CODE, row.get(field, "")),
                "上游索引或登记行标识无效")
        key = row[field].casefold()
        require(key not in result, "大小写归一后上游索引或登记行重复")
        result[key] = row
    return result


def project_schools(inventory, files, parse, conflicts):
    """按固定源优先级投影。每条登记连同引用文件一起选择或跳过。"""
    assets = inventory["assets"]
    indexes = inventory["indexes"]
    schools = {}
    for source in SOURCES:
        for school_id, row in indexes[source].items():
            key = school_id.casefold()
            folder = row["resource_folder"]
            require(set(row) == {"id", "name", "initial", "resource_folder"}
                    and row["id"] == school_id and re.fullmatch(CODE, school_id)
                    and re.fullmatch(CODE, folder), "上游学校行结构无效")
            schools.setdefault(key, {"row": row, "rows": {}, "files": {}})
            if schools[key]["row"] != row:
                conflicts[f"{source}/{school_id}"] = "学校登记字段不同，沿用优先来源"

    declarations = {}
    rows = inventory["adapters"]
    order = sorted(rows, key=lambda ref: (rows[ref]["source"] != "shiguang",
                                          rows[ref]["upstreamVariant"] != "resources", ref))
    for ref in order:
        source_row = rows[ref]
        source = source_row["source"]
        source_school = indexes[source][source_row["upstreamSchoolId"]]
        school = schools[source_school["id"].casefold()]
        target = school["row"]
        folder = target["resource_folder"]
        if any(source_school[field] != target[field] for field in ("id", "resource_folder", "name")):
            conflicts[ref] = "学校身份或资源目录不同，保留给人工核实"
            continue
        declaration_key = f"{source}/{source_row['indexPath']}"
        if declaration_key not in declarations:
            require(assets[declaration_key]["kind"] == "adapter-index", "登记文件类型与清单不符")
            declaration = parse(files[f"assets/{declaration_key}"])
            require(isinstance(declaration, dict) and set(declaration) == {"adapters"}, "原始适配登记结构无效")
            declarations[declaration_key] = rows_by_key(declaration["adapters"], "adapter_id", 250)
        adapter_id = source_row["upstreamAdapterId"]
        key = adapter_id.casefold()
        row = declarations[declaration_key][key]
        require(row["adapter_id"] == adapter_id, "原始适配登记与清单编号不符")
        attached = {}
        base = f"resources/{folder}"
        references = [(row["asset_js_path"], source_row["scriptPath"], "browser-script-source")]
        if "time_schemes_file" in row:
            references.append((row["time_schemes_file"], source_row["timeSchemesPath"], "time-schemes"))
        licenses = set(assets[declaration_key]["licensePaths"])
        for filename, relative, kind in references:
            asset_key = f"{source}/{relative}"
            target_path = f"{base}/{filename}"
            extension = filename.lower().rsplit(".", 1)[-1]
            if (not school_path(target_path)
                    or extension not in ({"js"} if kind == "browser-script-source" else {"json", "yaml", "yml"})):
                conflicts[ref] = "引用路径与规范源树的资源约束冲突"
                break
            record = assets[asset_key]
            require(record["kind"] == kind, "学校资源类型与清单不符")
            attached[target_path] = asset_key
            licenses.update(record["licensePaths"])
        else:
            # 源目录不同也可保留独立版权文本。名称含来源和摘要，避免不同原始许可同名。
            for relative in sorted(licenses - {"LICENSE"}):
                license_key = f"{source}/{relative}"
                name = f"LICENSE.{source}.{assets[license_key]['sha256'][:16]}"
                attached[f"{base}/{name}"] = license_key
            fingerprints = {path: assets[asset]["sha256"] for path, asset in attached.items()}
            if key in school["rows"]:
                previous = school["rows"][key]
                if previous["row"] != row or previous["fingerprints"] != fingerprints:
                    conflicts[ref] = "适配器编号重复，保留优先来源"
                continue
            known = {path.casefold(): path for path in school["files"]}
            if any(path.casefold() in known and
                   (known[path.casefold()] != path or
                    assets[school["files"][path]]["sha256"] != fingerprints[path]) for path in attached):
                conflicts[ref] = "同校原件路径冲突，保留优先来源"
                continue
            school["rows"][key] = {"ref": ref, "row": row, "fingerprints": fingerprints}
            for path, asset_key in attached.items():
                school["files"].setdefault(path, asset_key)
    return schools


def plan_sources(repo, main, candidate):
    """从当前 main 生成源树变更，只更新机械管辖且仍与上次写入一致的学校。"""
    import yaml

    loader = runpy.run_path(str(Path(__file__).with_name("adapters-yaml.py")))["WarehouseLoader"]

    def parse(data):
        try:
            return yaml.load(data.decode("utf-8-sig"), Loader=loader)
        except (ValueError, yaml.YAMLError):
            raise SnapshotError("规范源树 YAML 格式无效") from None

    def dump(value):
        return yaml.safe_dump(value, allow_unicode=True, sort_keys=False).encode("utf-8")

    files = dict(candidate_files(candidate))
    current = repo.entries(main)

    def old_json(path):
        return document(repo.blob(current[path], INVENTORY_LIMIT)) if path in current else {}

    old = old_json(INVENTORY)
    managed = old_json(MANAGED)
    inventory = document(files["inventory.json"])
    report = document(files["report.json"])
    require(report["comparisonBasis"] == ("previous-inventory" if old else "none")
            and report.get("comparedSources") ==
            {source: info["commit"] for source, info in old.get("sources", {}).items()},
            "候选报告与 main 的比较基准不符")
    notice = repo.blob(current.get(NOTICE), 64 * 1024)
    require(all(files[f"assets/{source}/LICENSE"] == notice for source in SOURCES),
            "来源根许可证与仓内共同声明不同，需要人工核对")

    original = repo.blob(current.get(ROOT_INDEX), ASSET_LIMIT)
    index = parse(original)
    require(isinstance(index, dict) and set(index) == {"schools"}, "main 学校索引结构无效")
    base = rows_by_key(index["schools"], "id", 1000)
    folders = {row["resource_folder"].casefold(): key for key, row in base.items()}
    require(len(folders) == len(base), "main 有重复学校目录")
    existing = {}
    for path in current:
        parts = path.split("/")
        if parts[0].casefold() == "resources" and len(parts) > 1:
            existing.setdefault(parts[1].casefold(), []).append(path)
    require(all(path.casefold() != "resources" for path in current), "resources 被文件占用")

    updates, conflicts, protected = {}, {}, {}
    projected = project_schools(inventory, files, parse, conflicts)
    applied = dict(managed)
    for key, school in projected.items():
        row = school["row"]
        folder = row["resource_folder"].casefold()
        if not school["rows"]:
            continue
        if folder in folders and folders[folder] != key:
            conflicts[key] = "学校资源目录已被其他编号占用"
            continue
        previous = managed.get(key)
        actual_paths = existing.get(folder, [])
        previous_paths = previous["files"] if previous else {}
        if previous:
            same_row = base.get(key) == previous["row"] and row["resource_folder"] == previous["row"]["resource_folder"]
            same_paths = set(actual_paths) == previous_paths.keys()
            if not same_row or not same_paths or any(
                current[path][0] != "100644" or digest(repo.blob(current[path], ASSET_LIMIT)) != entry["sha256"]
                for path, entry in previous_paths.items()
            ):
                protected[key] = "学校登记或文件已人工调整"
                continue
        elif key in base or actual_paths:
            protected[key] = "已有独立登记或资源目录"
            continue

        declarations = {code: definition["ref"] for code, definition in school["rows"].items()}
        path = f"resources/{row['resource_folder']}/adapters.yaml"
        new_files = {target: (files["assets/" + source], source) for target, source in school["files"].items()}
        new_files[path] = (dump({"adapters": [definition["row"] for definition in school["rows"].values()]}), None)
        if previous:
            retired = not previous_paths.keys() <= new_files.keys()
            switched = any(declarations.get(code) != ref for code, ref in previous["adapters"].items())
            if retired or switched or any(
                source != previous_paths[target]["source"] and digest(data) != previous_paths[target]["sha256"]
                for target, (data, source) in new_files.items() if target in previous_paths
            ):
                protected[key] = "上游撤回、来源更换或迁移路径，保留现有登记和原件"
                continue
        require(len(school["rows"]) <= 250, "合并后的学校登记超过数量限制")
        record = {"row": row, "adapters": declarations, "files": {}}
        for target, (data, source) in new_files.items():
            require(school_path(target) and len(data) <= ASSET_LIMIT, "规范原件路径或大小无效")
            entry = {"sha256": digest(data), "source": source}
            record["files"][target] = entry
            if previous_paths.get(target, {}).get("sha256") != entry["sha256"]:
                updates[target] = data
        folders[folder] = key
        applied[key] = record
        base[key] = row

    require(len(base) <= 1000, "合并后的学校数量超过索引限制")
    if list(base.values()) != index["schools"]:
        # 保留根文件开头的维护说明，以及所有已有学校的字段和次序。
        header = bytearray()
        for line in original.splitlines(keepends=True):
            if line.strip() and not line.lstrip().startswith(b"#"):
                break
            header.extend(line)
        updates[ROOT_INDEX] = bytes(header) + dump({"schools": list(base.values())})
    if inventory != old:
        updates[INVENTORY] = files["inventory.json"]
    if applied != managed:
        updates[MANAGED] = json_bytes(applied)
    if updates:
        check_destinations(current, updates | {REPORT: b""})
        report["protectedLocalSchools"] = protected
        report["sourceConflicts"] = conflicts
        report["sharedAdapterDifferences"] = shared_differences(inventory["adapters"])
        report["retainedWithdrawnSchools"] = sorted(managed.keys() - projected.keys())
        updates[REPORT] = json_bytes(report)
    return updates




def shared_differences(adapters):
    """报告两源同编号的差异，完整原件保留于候选输入。"""
    primary = {(row["upstreamSchoolId"].casefold(), row["upstreamAdapterId"].casefold()): key
               for key, row in adapters.items() if row["source"] == "shiguang"}
    differences = {}
    for key, row in adapters.items():
        if row["source"] == "qingyu":
            match = primary.get((row["upstreamSchoolId"].casefold(), row["upstreamAdapterId"].casefold()))
            if match and any(row[field] != adapters[match][field] for field in
                             ("metadataSha256", "scriptSha256", "timeSchemesSha256")):
                differences[key] = match
    return differences


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class SyncPulls:
    """只管理正式仓固定分支指向 main 的同步 PR。"""

    def __init__(self, token):
        self.token = token
        self.http = build_opener(NoRedirect)

    def request(self, suffix="", data=None):
        request = Request(
            f"https://api.github.com/repos/{PROJECT}/pulls{suffix}",
            data=json.dumps(data).encode("utf-8") if data else None,
            headers={"Authorization": f"Bearer {self.token}", "Accept": "application/vnd.github+json",
                     "Content-Type": "application/json"},
        )
        try:
            with self.http.open(request, timeout=30) as response:
                return json.load(response)
        except HTTPError as error:
            if data and error.code == 403:
                raise SnapshotError("创建同步 PR 被拒（HTTP 403），请核对仓库允许 GitHub Actions 创建 PR 的设置") from None
            raise SnapshotError(f"同步 PR 请求失败（HTTP {error.code}）") from None

    def check(self, pull):
        require(pull["state"] == "open" and pull["user"]["login"] == "github-actions[bot]"
                and pull["head"]["ref"] == BRANCH and pull["base"]["ref"] == "main"
                and pull["head"]["repo"]["full_name"] == PROJECT and pull["base"]["repo"]["full_name"] == PROJECT
                and type(pull["number"]) is int, "同步分支已有非本工作流的开放 PR")
        return pull

    def open(self):
        query = urlencode({"state": "open", "head": f"HF-CYGG:{BRANCH}", "per_page": 2})
        pulls = self.request("?" + query)
        require(isinstance(pulls, list) and len(pulls) <= 1, "同步分支有多个开放 PR")
        return self.check(pulls[0]) if pulls else None

    def create(self, commit):
        pull = self.check(self.request(data={
            "title": SUBJECT, "head": BRANCH, "base": "main",
            "body": "请核对规范源树与 `upstream/report.json` 中的来源差异、撤回和人工保留项。"
                    "浏览器原件需要另行审核编配及回放，才能进入 Dawn 执行索引。",
        }))
        require(pull["head"]["sha"] == commit, "已创建 PR 的分支头发生变化，请维护者核对")
        return pull["number"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["previous", "generate", "publish"])
    parser.add_argument("path", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    event_sha = os.environ.get("GITHUB_SHA", "")
    require(oid(event_sha, 40) or oid(event_sha, 64), "无法识别 main 的 Git 对象格式")
    require(os.environ.get("GITHUB_REPOSITORY") == PROJECT and os.environ.get("GITHUB_REF") == MAIN,
            "同步只能从正式仓 main 运行")
    token = os.environ.get("DAWN_UPSTREAM_GIT_TOKEN")
    with tempfile.TemporaryDirectory(prefix="upstream-git-") as work:
        repo = SnapshotGit(work, "sha256" if len(event_sha) == 64 else "sha1", token=token)
        if args.command == "previous":
            repo.previous(event_sha, args.path)
        elif args.command == "generate":
            require(args.output is not None, "缺少同步计划输出目录")
            repo.generate(event_sha, args.path, args.output)
        else:
            print(repo.publish(event_sha, args.path, SyncPulls(token)))


if __name__ == "__main__":
    try:
        main()
    except SnapshotError as error:
        sys.exit(str(error))
    except (OSError, subprocess.TimeoutExpired, ValueError, KeyError, TypeError):
        sys.exit("同步资料、Git 对象或 PR 响应读取失败")
