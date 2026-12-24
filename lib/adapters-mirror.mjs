import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateParserPath } from './adapters-schema.mjs';
import { verifyPublicBytes } from './anonymous-http.mjs';
import { verifyResourceBytes } from './protocol.mjs';

const source = 'https://github.com/HF-CYGG/Dawn-Course-Adapters';
const branch = 'refs/heads/main';
const platforms = new Map([
    ['CNB', { hosts: ['cnb.cool'], rawPath: '/-/git/raw/main/', suffix: '' }],
    ['GITCODE', { hosts: ['gitcode.com', 'atomgit.com'], rawPath: '/raw/main/', suffix: '.git' }],
]);
const manifestPath = 'index/school_index.sig.json';
const directoryPath = 'index/school_index.json';
const registryPath = 'index/root_index.yaml';
const templatePath = 'templates/school-parser/README.md';
const operationsPath = 'docs/脚本发布运维.md';
const sourcePaths = ['index', 'resources', 'upstream', 'LICENSE', 'LICENSES', templatePath];
const managedPaths = [...sourcePaths, 'README.md', operationsPath];
const markerPath = 'dawn-adapters-mirror.json';
const reservedPaths = [...managedPaths, markerPath];
const snapshotRef = 'refs/heads/mirror-snapshot';
const parentRef = 'refs/dawn-mirror/base';
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const gitEnv = {
    PATH: process.env.PATH,
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
    GIT_CONFIG_NOSYSTEM: '1',
    // Git for Windows 支持 /dev/null，读取 Node 的 Windows 设备路径会报错。
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
};

// SAFETY: 仅在 Git 请求精确的 HTTPS 仓库凭据时返回环境中的 PAT，不处理持久化操作。
export const credentialHelper = String.raw`!mirror_credential() {
    [ "$1" = get ] || return 0
    protocol= host= path=
    while IFS= read -r line && [ -n "$line" ]; do
        case "$line" in
            protocol=*) protocol="$line" ;;
            host=*) host="$line" ;;
            path=*) path="$line" ;;
        esac
    done
    if [ "$protocol" = protocol=https ] && [ "$host" = "host=$MIRROR_GIT_HOST" ] && [ "$path" = "path=$MIRROR_GIT_PATH" ]; then
        printf 'username=%s\npassword=%s\n' "$MIRROR_GIT_USERNAME" "$MIRROR_GIT_PAT"
    fi
}; mirror_credential`;

/** 通过平台和仓库坐标构造 Git 与匿名 Raw 地址，配置值不作为命令或完整 URL 处理。 */
export function mirrorSettings(site, env) {
    const platform = platforms.get(site);
    assert(platform, '镜像平台未知');
    const enabled = env.MIRROR_ENABLED ?? '';
    assert(['', 'false', 'true'].includes(enabled), '镜像开关须填写 true 或 false');
    if (enabled !== 'true') return null;

    const host = env.MIRROR_HOST || platform.hosts[0];
    assert(platform.hosts.includes(host), '镜像 Git 域名不在该站允许范围');
    const repo = env.MIRROR_REPO ?? '';
    const username = env.MIRROR_USERNAME || (site === 'CNB' ? 'cnb' : '');
    const pat = env.MIRROR_PAT ?? '';
    assert(repo && username && pat, '镜像已启用，但缺少仓库、Git 用户名或 PAT');
    const parts = repo.split('/');
    assert(parts.length >= 2 && (site === 'CNB' || parts.length === 2) &&
        parts.every((part) => /^[A-Za-z0-9_.-]+$/u.test(part) && part !== '.' && part !== '..') &&
        !/\.git$/iu.test(parts.at(-1)), '镜像仓库须填写组名或用户名与仓库名');
    assert(!/^dawn-?course(?:-server)?$/iu.test(parts.at(-1)), '旧 Android 或服务器仓库不接收教务镜像');
    assert(username.length <= 100 && !/[:\s\p{Cc}]/u.test(username) &&
        pat.length <= 2_048 && !/[\s\p{Cc}]/u.test(pat), '镜像 Git 凭据格式无效');

    const path = repo + platform.suffix;
    const rawHost = site === 'CNB' ? host : 'raw.' + host;
    const rawRoot = host === 'gitcode.com'
        ? 'https://api.gitcode.com/api/v5/repos/' + repo + '/raw/'
        : 'https://' + rawHost + '/' + repo + platform.rawPath;
    return {
        gitUrl: 'https://' + host + '/' + path,
        rawRoot,
        credentials: {
            MIRROR_GIT_HOST: host,
            MIRROR_GIT_PATH: path,
            MIRROR_GIT_USERNAME: username,
            MIRROR_GIT_PAT: pat,
        },
    };
}

function git(cwd, args, { input, network = false, credentials } = {}) {
    const options = network ? ['-c', 'http.followRedirects=false'] : [];
    if (credentials) {
        options.push('-c', 'credential.useHttpPath=true', '-c', 'credential.helper=' + credentialHelper);
    }
    const env = {
        ...gitEnv,
        ...(network && { GIT_ALLOW_PROTOCOL: 'https' }),
        ...credentials,
    };
    return new Promise((resolve, reject) => {
        const child = execFile('git', [...options, ...args], {
            cwd, env, timeout: 120_000, maxBuffer: 64 * 1_024 * 1_024, encoding: 'buffer', windowsHide: true,
        }, (error, stdout) => {
            // 远端输出和进程参数可能含敏感信息，错误只报告 Git 操作和进程状态。
            if (error) reject(new Error('Git ' + args[0] + ' 失败（' + (error.code ?? '超时或进程中断') + '）'));
            else resolve(stdout);
        });
        child.stdin.on('error', () => {});
        child.stdin.end(input);
    });
}

function under(path, root) {
    return path === root || path.startsWith(root + '/');
}

async function treeEntries(work, ref, paths = [], includeTrees = false) {
    const args = includeTrees ? '-rtz' : '-rz';
    const entries = utf8.decode(await git(work, ['ls-tree', args, ref, '--', ...paths]));
    return entries.split('\0').slice(0, -1).map((entry) => {
        const split = entry.indexOf('\t');
        const [mode, type, oid] = entry.slice(0, split).split(' ');
        return { mode, type, oid, path: entry.slice(split + 1) };
    });
}

function addText(files, path, text) {
    files.set(path, { mode: '100644', bytes: Buffer.from(text) });
}

/** 读取固定 main 提交中的 Blob，避免工作区转码、过滤器和换行转换。 */
export async function readSnapshot(work, head) {
    const entries = await treeEntries(work, head, sourcePaths);
    for (const { mode, type, path } of entries) {
        assert(type === 'blob' && ['100644', '100755'].includes(mode) &&
            !/[\\\p{Cc}]/u.test(path) && !path.split('/').some((part) =>
                /^(?:\.git(?:hub|code)?|\.cnb(?:\.ya?ml)?|\.atomgit|\.env(?:\..*)?)$/iu.test(part)),
        '源快照含非普通文件、自动化配置或不支持的路径');
    }
    const batch = await git(work, ['cat-file', '--batch'], { input: entries.map(({ oid }) => oid + '\n').join('') });
    const files = new Map();
    let offset = 0;
    for (const { mode, oid, path } of entries) {
        const headerEnd = batch.indexOf(10, offset);
        const [actual, type, length] = batch.toString('ascii', offset, headerEnd).split(' ');
        const size = Number(length);
        const dataStart = headerEnd + 1;
        assert(headerEnd >= offset && actual === oid && type === 'blob' && /^\d+$/u.test(length) &&
            Number.isSafeInteger(size) && batch[dataStart + size] === 10, '源 Git Blob 响应格式无效');
        files.set(path, { mode, bytes: batch.subarray(dataStart, dataStart + size) });
        offset = dataStart + size + 1;
    }
    assert(offset === batch.length, '源 Git Blob 响应长度不符');
    for (const path of ['LICENSE', 'LICENSES/upstream-MIT.txt', templatePath]) {
        assert(files.has(path), '源缺少镜像所需许可或引用：' + path);
    }

    const sourceReadme = source + '/blob/main/README.md';
    addText(files, 'README.md', [
        '# Dawn Course 教务适配镜像', '',
        '本仓库提供 [Dawn Course 教务适配源仓](' + source + ') 的公开内容快照。贡献、问题反馈和发布记录请前往源仓。', '',
        '[签名索引](' + manifestPath + ') · [学校目录](' + directoryPath + ') · [适配入口](upstream/assets/poxiao/README.md)', '',
        '[GPL-3.0](LICENSE) · [上游 MIT 声明](LICENSES/upstream-MIT.txt)', '',
        '## 学校登记与文件命名', '', '[查看源仓指南](' + sourceReadme + '#学校登记与文件命名)。', '',
        '## 解析脚本示例', '', '[查看源仓示例](' + sourceReadme + '#解析脚本示例)。', '',
        '## 本地回放', '', '[查看源仓回放命令](' + sourceReadme + '#本地回放)。', '',
    ].join('\n'));
    addText(files, operationsPath, '# 脚本发布运维\n\n## 审阅和联调\n\n[查看源仓运维文档](' +
        source + '/blob/main/docs/' + encodeURIComponent('脚本发布运维.md') + '#审阅和联调)。\n');
    return files;
}

function parseJson(bytes, message) {
    try {
        return JSON.parse(utf8.decode(bytes));
    } catch {
        throw new Error(message);
    }
}

/** 从已有签名描述定位目录和全部脚本，原样使用受保护 main 上的字节。 */
export function publicFiles(files) {
    function required(path) {
        const bytes = files.get(path)?.bytes;
        assert(bytes?.length, '源缺少镜像校验所需文件：' + path);
        return bytes;
    }
    const envelope = parseJson(required(manifestPath), '源签名索引格式无效');
    assert(typeof envelope?.payload === 'string', '源签名索引缺少 payload');
    const payload = parseJson(Buffer.from(envelope.payload, 'base64'), '源签名索引 payload 格式无效');
    const descriptor = payload?.resources?.directory;
    assert(descriptor?.path === directoryPath, '源签名索引的目录路径无效');
    const directoryBytes = required(directoryPath);
    verifyResourceBytes(descriptor, directoryBytes);
    const directory = parseJson(directoryBytes, '源学校目录格式无效');
    assert(Array.isArray(directory?.parserObjects), '源学校目录缺少脚本清单');
    const probes = new Map([
        [manifestPath, required(manifestPath)], [directoryPath, directoryBytes], [registryPath, required(registryPath)],
    ]);
    for (const entry of directory.parserObjects) {
        validateParserPath(entry?.path);
        const bytes = required(entry.path);
        verifyResourceBytes(entry, bytes);
        probes.set(entry.path, bytes);
    }
    return probes;
}

function marker(entries) {
    // 使用模式、SHA-1 Git Blob ID 与路径识别上一次由镜像管理的内容。
    const managed = entries.map(({ mode, oid, path }) => [path, mode, oid]);
    managed.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    return Buffer.from(JSON.stringify({
        source, branch: 'main', managedTreeSha256: createHash('sha256').update(JSON.stringify(managed)).digest('hex'),
    }, null, 2) + '\n');
}

function assertNoPathConflicts(entries) {
    for (const entry of entries) {
        const folded = entry.path.toLowerCase();
        for (const reserved of reservedPaths) {
            const reservedFolded = reserved.toLowerCase();
            if (under(folded, reservedFolded)) {
                assert(under(entry.path, reserved) && !(entry.path === markerPath && entry.type !== 'blob'),
                    '目标镜像路径存在大小写或类型冲突');
            } else if (under(reservedFolded, folded)) {
                assert(entry.type === 'tree' && under(reserved, entry.path), '目标非镜像文件占用了镜像目录');
            }
        }
    }
}

/** 在隔离的 SHA-1 仓库中构造快照，返回 null 表示目标已是同一份内容。 */
export async function commitSnapshot(work, parent, files, head) {
    const entries = parent ? await treeEntries(work, parent, [], true) : [];
    assertNoPathConflicts(entries);
    const owned = entries.filter(({ type, path }) => type !== 'tree' &&
        managedPaths.some((reserved) => under(path, reserved)));
    const existingMarker = entries.find(({ path }) => path === markerPath);
    const previousMarker = marker(owned);
    if (existingMarker) {
        assert(existingMarker.mode === '100644' &&
            previousMarker.equals(await git(work, ['cat-file', 'blob', existingMarker.oid])),
        '目标镜像内容或归属标记已被改动，请维护者核对冲突');
    } else {
        assert(!entries.some(({ path }) => managedPaths.some((reserved) => under(path, reserved))),
            '目标已有镜像路径且缺少归属标记，请维护者核对冲突');
    }

    const nextMarker = marker([...files].map(([path, { mode, bytes }]) => ({
        path, mode, oid: createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex'),
    })));
    if (existingMarker && nextMarker.equals(previousMarker)) return null;

    // Git fast-import 在父提交树上仅替换已管理的路径，未归属的路径仍由目标维护。
    const message = Buffer.from('同步教务适配快照\n\n来源 ' + source + '/commit/' + head + '\n');
    const now = Math.floor(Date.now() / 1_000);
    const input = [
        Buffer.from('commit ' + snapshotRef + '\ncommitter Dawn Course Adapters <adapters-mirror@dawn-course.invalid> ' +
            now + ' +0000\ndata ' + message.length + '\n'),
        message, Buffer.from('\n'),
    ];
    if (parent) input.push(Buffer.from('from ' + parent + '\n'));
    for (const path of managedPaths) input.push(Buffer.from('D ' + path + '\n'));
    for (const [path, { mode, bytes }] of [...files, [markerPath, { mode: '100644', bytes: nextMarker }]]) {
        input.push(Buffer.from('M ' + mode + ' inline ' + path + '\ndata ' + bytes.length + '\n'), bytes, Buffer.from('\n'));
    }
    input.push(Buffer.from('\ndone\n'));
    await git(work, ['fast-import', '--quiet', '--done'], { input: Buffer.concat(input) });
    return (await git(work, ['rev-parse', snapshotRef])).toString('ascii').trim();
}

async function remoteMain(work, gitUrl, { target = false } = {}) {
    // 先匿名确认仓库可读。没有 main 时，只接受未广告任何引用的空仓。
    const args = ['ls-remote', '--refs', '--', gitUrl, ...(target ? [] : [branch])];
    let refs;
    try {
        refs = (await git(work, args, { network: true })).toString('ascii').trim();
    } catch (error) {
        throw new Error((target ? '目标' : '源仓') + '匿名 Git 读取失败。' + error.message);
    }
    const lines = refs ? refs.split('\n') : [];
    const head = lines.find((line) => line.endsWith('\t' + branch))?.split('\t')[0] ?? null;
    if (target) {
        assert(!lines.some((line) => line.endsWith('\trefs/tags/main')), '目标有同名 main 标签，匿名 Raw 读取存在歧义');
        assert(head ? /^[a-f0-9]{40}$/u.test(head) : !refs, '目标须有 SHA-1 main 或为完全空仓');
    } else {
        assert(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(head ?? ''), '无法定位源仓 main');
    }
    return head;
}

export async function verifyRaw(rawRoot, probes, options) {
    // SAFETY: 仅 GitCode 的固定公开 API 根可在匿名探测边界追加固定 main 引用。
    const gitcodeApi = /^https:\/\/api\.gitcode\.com\/api\/v5\/repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/raw\/$/u.test(rawRoot);
    const probeOptions = gitcodeApi ? {
        ...options,
        fetcher: (url, init) => {
            assert(url.href.startsWith(rawRoot) && !url.search && !url.hash, 'GitCode 匿名探测路径超出固定仓库');
            const target = new URL(url.href);
            target.search = '?ref=main';
            return (options?.fetcher ?? fetch)(target, init);
        },
    } : options;
    const paths = [...probes];
    for (let offset = 0; offset < paths.length; offset += 8) {
        await Promise.all(paths.slice(offset, offset + 8).map(([path, bytes]) =>
            verifyPublicBytes(rawRoot, path.split('/').map(encodeURIComponent).join('/'), bytes, probeOptions)));
    }
}

async function mirror(site, settings) {
    const sourceWork = process.cwd();
    const head = (await git(sourceWork, ['rev-parse', 'HEAD'])).toString('ascii').trim();
    const work = await mkdtemp(join(tmpdir(), 'dawn-adapters-mirror-'));
    try {
        await git(work, ['init', '--bare', '--template=', '--object-format=sha1', '.']);
        assert(await remoteMain(work, source + '.git') === head, '检出的提交不是当前公开源仓 main');
        const files = await readSnapshot(sourceWork, head);
        const probes = publicFiles(files);
        const { gitUrl, rawRoot, credentials } = settings;
        const parent = await remoteMain(work, gitUrl, { target: true });
        if (parent) {
            await git(work, ['fetch', '--depth=1', '--no-tags', '--no-recurse-submodules', '--',
                gitUrl, branch + ':' + parentRef], { network: true });
            assert((await git(work, ['rev-parse', parentRef])).toString('ascii').trim() === parent,
                '目标 main 在读取期间移动');
        }
        const next = await commitSnapshot(work, parent, files, head);
        assert(await remoteMain(work, gitUrl, { target: true }) === parent, '目标 main 在生成快照期间移动');
        assert(await remoteMain(work, source + '.git') === head, '源 main 已移动，请从最新 main 重新运行');
        if (next) {
            await git(work, ['push', '--porcelain', '--', gitUrl, next + ':' + branch], { network: true, credentials });
            console.log(site + '：目标 main 已快进至 ' + next + '，开始匿名 Raw 校验');
        }
        await verifyRaw(rawRoot, probes);
        assert(await remoteMain(work, gitUrl, { target: true }) === (next ?? parent), '目标 main 在匿名校验期间移动');
        console.log(site + '：' + (next ? '镜像已更新' : '镜像内容已是最新') + '，匿名逐字节校验通过（' + probes.size + ' 个文件）');
    } finally {
        await rm(work, { recursive: true, force: true });
    }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const site = process.argv[2];
    try {
        const settings = mirrorSettings(site, process.env);
        if (settings) await mirror(site, settings);
        else console.log(site + '：' + (process.env.MIRROR_ENABLED === 'false' ? '镜像已关闭' : '未配置镜像开关'));
    } catch (error) {
        console.error((platforms.has(site) ? site : '镜像') + '：' + error.message);
        process.exitCode = 1;
    }
}
