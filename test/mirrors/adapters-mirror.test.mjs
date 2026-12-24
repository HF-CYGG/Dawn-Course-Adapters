import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { commitSnapshot, credentialHelper, mirrorSettings, publicFiles, readSnapshot, verifyRaw } from '../../lib/adapters-mirror.mjs';

const env = {
    PATH: process.env.PATH,
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
};
const parserPaths = ['resources/SCHOOL/one.js', 'resources/SCHOOL/two.js'];
const manifest = 'index/school_index.sig.json';
const directory = 'index/school_index.json';
const registry = 'index/root_index.yaml';
const binaryPath = 'upstream/资料 原件.bin';
const binary = Buffer.from([0, 13, 10, 128, 255, 10]);

function git(work, ...args) {
    return execFileSync('git', args, { cwd: work, env, windowsHide: true });
}

async function repo(t, format, bare = false) {
    const work = await mkdtemp(join(tmpdir(), 'dawn-adapters-mirror-test-'));
    t.after(() => rm(work, { recursive: true, force: true }));
    git(work, 'init', '-q', '--template=', '--object-format=' + format, ...(bare ? ['--bare'] : []), '.');
    return work;
}

async function addFiles(work, files) {
    for (const [path, bytes] of files) {
        const output = join(work, path);
        await mkdir(dirname(output), { recursive: true });
        await writeFile(output, bytes);
    }
    git(work, '-c', 'core.autocrlf=false', 'add', '--', ...files.keys());
}

function commit(work, parent) {
    const tree = git(work, 'write-tree').toString().trim();
    return git(work, 'commit-tree', tree, '-m', 'Fixture', ...(parent ? ['-p', parent] : [])).toString().trim();
}

function description(path, bytes) {
    return { path, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

async function sourceFixture(t) {
    const work = await repo(t, 'sha256');
    const files = new Map([
        [parserPaths[0], Buffer.from('// one\r\n')],
        [parserPaths[1], Buffer.from('// two\n')],
        [binaryPath, binary], [registry, Buffer.from('schools: []\n')],
        ['LICENSE', Buffer.from('fixture license\n')], ['LICENSES/upstream-MIT.txt', Buffer.from('fixture MIT\n')],
        ['templates/school-parser/README.md', Buffer.from('fixture guide\n')],
    ]);
    const catalog = Buffer.from(JSON.stringify({
        parserObjects: parserPaths.map((path) => description(path, files.get(path))),
    }) + '\n');
    const payload = Buffer.from(JSON.stringify({ resources: { directory: description(directory, catalog) } }));
    // 固定占位签名只用于验证镜像保留原始字节，测试不签发任何工件。
    files.set(manifest, Buffer.from(JSON.stringify({ payload: payload.toString('base64'), signature: 'Zml4dHVyZQ==' }) + '\n'));
    files.set(directory, catalog);
    await addFiles(work, new Map([...files, ['.github/workflows/fixture.yml', 'fixture'], ['scripts.mjs', 'fixture']]));
    const head = commit(work);
    return { work, head, files };
}

test('两站的 Git 和 Raw 地址固定到同一仓库，第二站可选 AtomGit', () => {
    const config = { MIRROR_ENABLED: 'true', MIRROR_REPO: 'group/repo', MIRROR_USERNAME: 'user', MIRROR_PAT: 'fixture' };
    const cnb = mirrorSettings('CNB', { ...config, MIRROR_REPO: 'group/sub/repo', MIRROR_USERNAME: '' });
    assert.equal(cnb.gitUrl, 'https://cnb.cool/group/sub/repo');
    assert.equal(cnb.rawRoot, 'https://cnb.cool/group/sub/repo/-/git/raw/main/');
    assert.equal(cnb.credentials.MIRROR_GIT_USERNAME, 'cnb');
    for (const host of ['gitcode.com', 'atomgit.com']) {
        const target = mirrorSettings('GITCODE', { ...config, MIRROR_HOST: host });
        assert.equal(target.gitUrl, 'https://' + host + '/group/repo.git');
        assert.equal(target.rawRoot, host === 'gitcode.com'
            ? 'https://api.gitcode.com/api/v5/repos/group/repo/raw/'
            : 'https://raw.atomgit.com/group/repo/raw/main/');
    }
    assert.equal(mirrorSettings('GITCODE', {}), null);
    assert.throws(() => mirrorSettings('CNB', { ...config, MIRROR_HOST: 'atomgit.com' }), /域名/u);
    assert.throws(() => mirrorSettings('GITCODE', { ...config, MIRROR_HOST: 'raw.gitcode.com' }), /域名/u);
    assert.throws(() => mirrorSettings('GITCODE', { ...config, MIRROR_PAT: '' }), /缺少/u);
    for (const repo of ['https://gitcode.com/group/repo', 'group/../repo', 'group/repo?token=fixture', 'group/repo.git']) {
        assert.throws(() => mirrorSettings('GITCODE', { ...config, MIRROR_REPO: repo }), /仓库须填写/u);
    }
});

test('GitCode 公开 API 探测仅对固定仓库路径附加 main 引用', async () => {
    const root = 'https://api.gitcode.com/api/v5/repos/group/repo/raw/';
    const probes = new Map([
        ['index/school_index.sig.json', Buffer.from('index')],
        ['resources/SCHOOL/parser.js', Buffer.from('parser')],
    ]);
    const seen = new Set();
    await verifyRaw(root, probes, { fetcher: async (url, options) => {
        assert.equal(url.origin, 'https://api.gitcode.com');
        assert.equal(url.search, '?ref=main');
        assert.equal(options.credentials, 'omit');
        assert.equal(options.redirect, 'manual');
        assert.equal(options.headers.Authorization, undefined);
        const path = url.pathname.slice(new URL(root).pathname.length);
        assert.ok(probes.has(path));
        seen.add(path);
        return new Response(probes.get(path));
    } });
    assert.deepEqual(seen, new Set(probes.keys()));

    let called = false;
    await assert.rejects(verifyRaw(root, new Map([['../outside', Buffer.from('x')]]), {
        retryDelay: 0,
        fetcher: async () => { called = true; return new Response('x'); },
    }), /匿名字节核验失败/u);
    assert.equal(called, false);

    const probe = new Map([['resources/SCHOOL/parser.js', Buffer.from('parser')]]);
    for (const fetcher of [
        async () => new Response('Parser'),
        async () => new Response(null, { status: 302, headers: { Location: 'https://example.invalid/' } }),
    ]) {
        await assert.rejects(verifyRaw(root, probe, { fetcher, retryDelay: 0 }), /匿名字节核验失败/u);
    }
});

test('CNB 和 AtomGit 匿名探测不附加 GitCode 的分支查询', async () => {
    const probes = new Map([['index/school_index.sig.json', Buffer.from('index')]]);
    for (const root of ['https://cnb.cool/group/repo/-/git/raw/main/',
        'https://raw.atomgit.com/group/repo/raw/main/']) {
        await verifyRaw(root, probes, { fetcher: async (url, options) => {
            assert.equal(url.href, root + 'index/school_index.sig.json');
            assert.equal(url.search, '');
            assert.equal(options.credentials, 'omit');
            return new Response('index');
        } });
    }
});

test('Git 凭据助手仅应答精确 HTTPS 仓库坐标', () => {
    const config = mirrorSettings('GITCODE', {
        MIRROR_ENABLED: 'true', MIRROR_REPO: 'group/repo', MIRROR_USERNAME: 'user', MIRROR_PAT: 'fixture',
    });
    function fill(url) {
        return spawnSync('git', [
            '-c', 'credential.useHttpPath=true', '-c', 'credential.helper=' + credentialHelper, 'credential', 'fill',
        ], { env: { ...env, ...config.credentials }, input: 'url=' + url + '\n\n', encoding: 'utf8', windowsHide: true });
    }
    const valid = fill(config.gitUrl);
    assert.equal(valid.status, 0);
    assert.match(valid.stdout, /^password=fixture$/mu);
    for (const url of ['http://gitcode.com/group/repo.git', 'https://raw.gitcode.com/group/repo.git',
        'https://gitcode.com/group/repo.git/other', 'https://gitcode.com/group/another.git']) {
        const rejected = fill(url);
        assert.equal(rejected.status, 128);
        assert.doesNotMatch(rejected.stdout, /password=/u);
    }
});

test('空仓初始化保留 SHA-256 来源 Blob 字节并且重复同步不生成提交', async (t) => {
    const fixture = await sourceFixture(t);
    assert.equal(fixture.head.length, 64);
    const snapshot = await readSnapshot(fixture.work, fixture.head);
    const target = await repo(t, 'sha1', true);
    const next = await commitSnapshot(target, null, snapshot, fixture.head);
    assert.equal(next.length, 40);
    assert.equal(git(target, 'show', '-s', '--format=%P', next).toString().trim(), '');
    for (const [path, bytes] of fixture.files) assert.deepEqual(git(target, 'show', next + ':' + path), bytes, path);
    const paths = git(target, 'ls-tree', '-r', '--name-only', next).toString();
    assert.doesNotMatch(paths, /\.github|scripts\.mjs/u);
    assert.match(git(target, 'show', next + ':README.md').toString(), /github\.com\/HF-CYGG\/Dawn-Course-Adapters/u);
    assert.equal(await commitSnapshot(target, next, snapshot, fixture.head), null);
});

test('沿目标现有提交快进，保留无关路径，移除源撤下的镜像文件并拒绝覆盖人工改动', async (t) => {
    const fixture = await sourceFixture(t);
    const snapshot = await readSnapshot(fixture.work, fixture.head);
    const target = await repo(t, 'sha1');
    await addFiles(target, new Map([['owner.txt', '由目标维护\n'], ['docs/owner.md', '目标文档\n']]));
    const parent = commit(target);
    const first = await commitSnapshot(target, parent, snapshot, fixture.head);
    assert.equal(git(target, 'show', '-s', '--format=%P', first).toString().trim(), parent);

    const changed = new Map(snapshot);
    changed.delete(binaryPath);
    const next = await commitSnapshot(target, first, changed, fixture.head);
    assert.equal(git(target, 'show', '-s', '--format=%P', next).toString().trim(), first);
    assert.equal(git(target, 'ls-tree', next, '--', binaryPath).toString(), '');
    for (const path of ['owner.txt', 'docs/owner.md']) {
        assert.deepEqual(git(target, 'show', next + ':' + path), git(target, 'show', parent + ':' + path));
    }

    git(target, 'read-tree', next);
    await addFiles(target, new Map([[parserPaths[0], '// owner edited\n']]));
    await assert.rejects(commitSnapshot(target, commit(target, next), changed, fixture.head), /归属标记已被改动/u);
});

test('无归属标记时保留现有同名文件及大小写冲突文件', async (t) => {
    const fixture = await sourceFixture(t);
    const snapshot = await readSnapshot(fixture.work, fixture.head);
    const target = await repo(t, 'sha1');
    await addFiles(target, new Map([['README.md', '目标 README\n']]));
    await assert.rejects(commitSnapshot(target, commit(target), snapshot, fixture.head), /缺少归属标记/u);
    await addFiles(target, new Map([['Templates/owner.md', '目标模板\n']]));
    await assert.rejects(commitSnapshot(target, commit(target), snapshot, fixture.head), /占用了镜像目录/u);
});

test('用匿名 Raw 逐字节探测两份索引、根索引和全部签名脚本，拒绝重定向及等长变更', async (t) => {
    const fixture = await sourceFixture(t);
    const snapshot = await readSnapshot(fixture.work, fixture.head);
    const probes = publicFiles(snapshot);
    assert.deepEqual([...probes.keys()], [manifest, directory, registry, ...parserPaths]);
    assert.throws(() => publicFiles(new Map([...snapshot].filter(([path]) => path !== parserPaths[1]))), /源缺少/u);
    const rawRoot = 'https://raw.atomgit.com/group/repo/raw/main/';
    const seen = new Set();
    await verifyRaw(rawRoot, probes, { fetcher: async (url, options) => {
        assert.ok(url.href.startsWith(rawRoot));
        assert.equal(options.credentials, 'omit');
        assert.equal(options.redirect, 'manual');
        assert.equal(options.headers.Authorization, undefined);
        const path = url.href.slice(rawRoot.length);
        seen.add(path);
        return new Response(probes.get(path));
    } });
    assert.deepEqual(seen, new Set(probes.keys()));

    const script = new Map([[parserPaths[1], probes.get(parserPaths[1])]]);
    const altered = Buffer.from(script.get(parserPaths[1]));
    altered[0] ^= 1;
    for (const fetcher of [
        async () => new Response(altered),
        async () => new Response(null, { status: 302, headers: { Location: 'https://example.invalid/' } }),
    ]) {
        await assert.rejects(verifyRaw(rawRoot, script, { fetcher, retryDelay: 0 }), /匿名字节核验失败/u);
    }
});
