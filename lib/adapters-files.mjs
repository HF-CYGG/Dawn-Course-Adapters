import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { integer, readFileBounded } from './protocol.mjs';

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export const decodeUtf8 = (bytes) => decoder.decode(bytes);
const yamlLimit = 256 * 1024;
const yamlTool = fileURLToPath(new URL('./adapters-yaml.py', import.meta.url));
const oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

export const isOid = (value) => typeof value === 'string' && oidPattern.test(value);

/** 编译器的内部路径只由已校验的 ASCII 组件组成。 */
function sourceParts(path) {
    const parts = path.split('/');
    assert(parts.every((part) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,131}$/u.test(part) &&
        part === part.trimEnd() && !part.endsWith('.')), '资源相对路径无效');
    return parts;
}

async function stat(path) {
    try {
        return await lstat(path);
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return null;
    }
}

export async function plainFile(path, limit) {
    assert((await lstat(path)).isFile(), '输入必须是普通文件');
    return readFileBounded(path, limit);
}

/** 本地检查拒绝路径中的链接和非普通文件。 */
async function diskPath(root, path, optional, directory) {
    assert((await lstat(root)).isDirectory(), '源根须是普通目录');
    const parts = sourceParts(path);
    let current = root;
    for (const part of directory ? parts : parts.slice(0, -1)) {
        current = join(current, part);
        const parent = await stat(current);
        if (parent === null && optional) return null;
        assert(parent?.isDirectory(), '资源父路径必须是普通目录');
    }
    return directory ? current : join(current, parts.at(-1));
}

export function diskFiles(root) {
    const read = async (path, limit, optional = false) => {
        const file = await diskPath(root, path, optional, false);
        if (file === null || (optional && await stat(file) === null)) return null;
        return plainFile(file, limit);
    };
    read.children = async (path) => readdir(await diskPath(root, path, false, true));
    return read;
}

// Git 与 Python 子进程仅继承工具定位所需的环境。签发私钥及 GitHub 令牌留在父进程。
const toolEnv = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => /^(?:PATH|SYSTEMROOT|WINDIR|TMP|TEMP|TMPDIR)$/iu.test(key)));
const gitEnv = {
    ...toolEnv,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_TERMINAL_PROMPT: '0',
};

/** 直接读固定 Git 树。Blob 原字节未经 checkout、过滤器、换行转换或归档属性处理。 */
export function gitFiles(root, tree) {
    assert(isOid(tree), '需要完整 Git 提交 ID');
    const git = (args, maxBuffer) => {
        const result = spawnSync('git', ['--literal-pathspecs', ...args], {
            cwd: root, env: gitEnv, maxBuffer, timeout: 10_000,
        });
        assert(result.status === 0 && !result.error, 'Git 数据读取失败或超过大小限制');
        return result.stdout;
    };
    assert(git(['cat-file', '-t', tree], 32).toString('ascii') === 'commit\n', '需要精确的 Git 提交对象');
    const read = (path, limit, optional = false) => {
        sourceParts(path);
        const entry = git(['ls-tree', '--full-tree', '-z', tree, '--', path], 1024).toString('utf8');
        if (entry === '' && optional) return null;
        const match = /^(?:100644|100755) blob ([0-9a-f]+)\t([^\0]+)\0$/u.exec(entry);
        assert(match && isOid(match[1]) && match[2] === path, 'Git 树中缺少普通资源文件');
        const size = Number(git(['cat-file', '-s', match[1]], 32).toString('ascii').trim());
        integer(size, 1, limit);
        const bytes = git(['cat-file', 'blob', match[1]], limit + 1);
        assert(bytes.length === size, 'Git Blob 大小不一致');
        return bytes;
    };
    read.children = (path) => {
        sourceParts(path);
        const data = git(['ls-tree', '--name-only', '-z', tree + ':' + path], 64 * 1024);
        return decodeUtf8(data).split('\0').slice(0, -1);
    };
    return read;
}

/** 两批读取根索引和各校登记，避免为每所学校启动 Python。 */
export async function readYamls(read, paths) {
    if (paths.length === 0) return [];
    const docs = [];
    let total = 0;
    for (const path of paths) {
        const bytes = await read(path, yamlLimit);
        total += bytes.length;
        assert(total <= 8 * 1024 * 1024, 'YAML 登记总大小超过 8 MiB');
        docs.push(decodeUtf8(bytes));
    }
    const result = spawnSync('python', ['-IB', yamlTool], {
        input: Buffer.from(JSON.stringify(docs)), env: toolEnv, maxBuffer: 48 * 1024 * 1024, timeout: 30_000,
    });
    assert(result.status === 0 && !result.error, 'YAML 读取失败，请检查 PyYAML 6.0.2、重复键和文档结构');
    return JSON.parse(result.stdout.toString('ascii'));
}
