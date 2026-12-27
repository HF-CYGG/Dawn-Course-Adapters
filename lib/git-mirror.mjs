import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { fields, httpsUrl, list, publicText } from './protocol.mjs';

const branchName = 'candidate-static';
const branch = 'refs/heads/' + branchName;
const rawRoutes = new Map([
    ['github', new Map([['github.com', ['raw.githubusercontent.com', '/' + branch]]])],
    ['cnb', new Map([['cnb.cool', ['cnb.cool', '/-/git/raw/' + branchName]]])],
    ['gitcode', new Map([
        ['gitcode.com', ['raw.gitcode.com', '/raw/' + branchName]],
        ['atomgit.com', ['raw.atomgit.com', '/raw/' + branchName]],
    ])],
]);

const gitCodeStaticLegacyRoot = /^https:\/\/raw\.gitcode\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/raw\/candidate-static\/$/u;
const gitCodeStaticApiRoot = /^https:\/\/api\.gitcode\.com\/api\/v5\/repos\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/raw\/$/u;

/**
 * GitCode 的 raw.gitcode.com 会对海外 CI Runner 返回 WAF HTTP 418；
 * 对静态候选分支的匿名探测统一改走官方 OpenAPI Raw 端点并附加固定分支引用。
 */
export function staticProbeFetcher(publicRoot, fetcher) {
    const match = gitCodeStaticLegacyRoot.exec(publicRoot) ?? gitCodeStaticApiRoot.exec(publicRoot);
    if (!match) return fetcher;
    const [, owner, repo] = match;
    if (owner === '.' || owner === '..' || repo === '.' || repo === '..') return fetcher;
    const apiBase = 'https://api.gitcode.com/api/v5/repos/' + owner + '/' + repo + '/raw/';
    return (url, init) => {
        const parsed = url instanceof URL ? url : new URL(url);
        assert(parsed.href.startsWith(publicRoot) && !parsed.search && !parsed.hash, 'GitCode 匿名探测路径超出固定仓库');
        const relative = parsed.href.slice(publicRoot.length);
        const target = new URL(apiBase + relative + '?ref=' + branchName);
        return (fetcher ?? fetch)(target, init);
    };
}

export function mirrorConfig(config) {
    fields(config, ['mirrors'], ['apkRedirectOrigins']);
    const ids = new Set();
    const mirrors = list(config.mirrors, rawRoutes.size).map((mirror) => {
        fields(mirror, ['id', 'gitUrl', 'publicRoot'], ['objectFormat']);
        const platform = rawRoutes.get(mirror.id);
        assert(platform && !ids.has(mirror.id), '镜像平台未知或重复');
        const git = httpsUrl(mirror.gitUrl);
        const route = platform.get(git.host);
        const repoPath = git.pathname.replace(/\.git$/iu, '');
        const segments = repoPath.slice(1).split('/');
        assert(route && git.href === mirror.gitUrl && segments.length >= 2 &&
            (mirror.id === 'cnb' || segments.length === 2) &&
            segments.every((segment) => /^[A-Za-z0-9_.-]+$/u.test(segment) && segment !== '.' && segment !== '..'),
            '镜像 Git 地址无效');
        assert(!/^dawn-?course(?:-server)?$/iu.test(segments.at(-1)), '旧 Android 或服务器仓库不接收静态候选');
        const root = httpsUrl(mirror.publicRoot);
        const [rawHost, refPath] = route;
        const expectedRoot = 'https://' + rawHost + repoPath + refPath + '/';
        assert(root.href === expectedRoot && root.href === mirror.publicRoot, '匿名 Raw 根须精确对应 Git 仓库的候选分支');
        const objectFormat = mirror.objectFormat ?? 'sha1';
        assert(objectFormat === 'sha1' || objectFormat === 'sha256', 'Git 对象格式无效');
        ids.add(mirror.id);
        return { id: mirror.id, gitUrl: git.href, publicRoot: root.href, objectFormat };
    });
    assert(mirrors.length > 0, '未配置任何镜像');
    const redirectOrigins = new Set(list(config.apkRedirectOrigins ?? [], 12).map((entry) => {
        const url = httpsUrl(entry);
        assert(url.origin === entry, 'APK 重定向允许清单仅接收精确 origin');
        return entry;
    }));
    return { mirrors, redirectOrigins };
}

export function mirrorAuth(auth, mirrors) {
    const ids = mirrors.map(({ id }) => id);
    fields(auth, ids);
    for (const id of ids) {
        fields(auth[id], ['username', 'token']);
        publicText(auth[id].username, 100);
        publicText(auth[id].token, 2_048);
        assert(!auth[id].username.includes(':') && !/\s/u.test(auth[id].token), '镜像 Git 凭据格式无效');
    }
    return auth;
}

function runGit(work, env, args, input) {
    return new Promise((resolve, reject) => {
        const child = execFile('git', args, {
            cwd: work, env, timeout: 120_000, encoding: 'buffer', maxBuffer: 9 * 1_024 * 1_024, windowsHide: true,
        }, (error, stdout) => {
            // Git 报错可能包含远端返回内容，日志仅保留命令类型与状态。
            if (error) reject(new Error('Git ' + args[0] + ' 失败（' + (error.code ?? '超时或进程中断') + '）'));
            else resolve(stdout);
        });
        child.stdin.on('error', () => {});
        child.stdin.end(input);
    });
}

/** 只拉取专用分支，通过 Git 对象和索引写入指定文件，不检出或执行镜像文件。 */
export async function openGitMirror(config, credential, work) {
    await mkdir(work);
    const env = {
        PATH: process.env.PATH,
        ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
        GIT_AUTHOR_NAME: 'Dawn Course Static',
        GIT_AUTHOR_EMAIL: 'static-release@dawn-course.invalid',
        GIT_COMMITTER_NAME: 'Dawn Course Static',
        GIT_COMMITTER_EMAIL: 'static-release@dawn-course.invalid',
    };
    const basic = Buffer.from(credential.username + ':' + credential.token).toString('base64');
    const remoteEnv = {
        ...env,
        GIT_CONFIG_COUNT: '3',
        GIT_CONFIG_KEY_0: 'http.followRedirects',
        GIT_CONFIG_VALUE_0: 'false',
        GIT_CONFIG_KEY_1: 'http.' + config.gitUrl + '.extraHeader',
        GIT_CONFIG_VALUE_1: 'Authorization: Basic ' + basic,
        GIT_CONFIG_KEY_2: 'protocol.allow',
        GIT_CONFIG_VALUE_2: 'never',
        GIT_ALLOW_PROTOCOL: 'https',
    };
    const local = (args, input) => runGit(work, env, args, input);
    const remote = (args) => runGit(work, remoteEnv, args);
    const output = (bytes) => bytes.toString('utf8').trim();

    await local(['init', '--bare', '--template=', '--object-format=' + config.objectFormat, '.']);
    await remote(['fetch', '--depth=1', '--no-tags', '--no-recurse-submodules', '--', config.gitUrl, branch]);
    let head = output(await local(['rev-parse', 'FETCH_HEAD']));

    async function requireStableHead() {
        // CNB 和 GitCode 的 Raw 路径使用短分支名，同名标签会让读取目标产生歧义。
        const refs = config.id === 'github' ? [branch] : [branch, 'refs/tags/' + branchName];
        const tip = output(await remote(['ls-remote', '--exit-code', '--refs', '--', config.gitUrl, ...refs]));
        assert(tip === head + '\t' + branch, '镜像分支已变化或存在同名标签');
    }

    async function read(path, limit) {
        const result = output(await local(['ls-tree', head, '--', path]));
        if (!result) return null;
        const [metadata, matchedPath] = result.split('\t');
        const [mode, type, oid] = metadata.split(' ');
        assert(mode === '100644' && type === 'blob' && matchedPath === path, '镜像条目不是普通数据文件');
        const size = Number(output(await local(['cat-file', '-s', oid])));
        assert(Number.isSafeInteger(size) && size > 0 && size <= limit, '镜像文件尺寸越界');
        return local(['cat-file', 'blob', oid]);
    }

    async function write(files, message) {
        await requireStableHead();
        if (files.size === 0) return;
        await local(['read-tree', head]);
        for (const [path, bytes] of files) {
            const oid = output(await local(['hash-object', '-w', '--stdin'], bytes));
            await local(['update-index', '--add', '--cacheinfo', '100644,' + oid + ',' + path]);
        }
        const tree = output(await local(['write-tree']));
        const next = output(await local(['commit-tree', tree, '-p', head, '-m', message]));
        // 父提交固定为已检查的版本。服务端必须禁用删除及非快进更新。
        await remote(['push', '--porcelain', '--', config.gitUrl, next + ':' + branch]);
        head = next;
    }

    return { config, read, write, requireStableHead };
}
