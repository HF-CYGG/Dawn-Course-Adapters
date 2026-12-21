import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';

const source = readFileSync(new URL('../.github/workflows/claim-school-adapter.yml', import.meta.url), 'utf8');
const program = source.match(/^ +node <<'NODE'\r?\n([\s\S]+?)^ +NODE\r?$/m)?.[1];
assert.ok(program, '应测试工作流实际运行的脚本');

async function claim({ body = '/claim', payload = {}, latest = {}, assigned, status = 201 } = {}) {
    const user = { type: 'User', login: 'volunteer', id: 42 };
    const event = {
        repository: { full_name: 'HF-CYGG/Dawn-Course-Adapters', private: false },
        sender: user,
        issue: { number: 7, assignees: [] },
        comment: { body, user },
        ...payload,
    };
    const calls = [];
    const output = [];
    const process = { env: { GH_TOKEN: 'fixture', GITHUB_EVENT_PATH: 'event.json' } };
    await runInNewContext(program, {
        require: module => {
            assert.equal(module, 'node:fs');
            return { readFileSync: path => {
                assert.equal(path, 'event.json');
                return JSON.stringify(event);
            } };
        },
        process,
        console: { error: value => output.push(value), log: value => output.push(value) },
        fetch: async (url, options) => {
            assert.equal(options.redirect, 'error');
            assert.equal(options.headers.Authorization, 'Bearer fixture');
            calls.push({ url, method: options.method, body: options.body });
            if (options.method === 'POST') {
                return { ok: status === 201, status, json: async () => ({ assignees: assigned ?? [user] }) };
            }
            return { ok: true, json: async () => ({
                title: '[教务适配] 示例学校', state: 'open', assignees: [], ...latest,
            }) };
        },
    });
    return { calls, output, exitCode: process.exitCode };
}

test('公开贡献者仅将自己追加为负责人', async () => {
    const result = await claim();
    assert.equal(result.exitCode, undefined);
    assert.deepEqual(result.calls.map(({ url, method }) => [url, method]), [
        ['https://api.github.com/repos/HF-CYGG/Dawn-Course-Adapters/issues/7', undefined],
        ['https://api.github.com/repos/HF-CYGG/Dawn-Course-Adapters/issues/7/assignees', 'POST'],
    ]);
    assert.deepEqual(JSON.parse(result.calls[1].body), { assignees: ['volunteer'] });
});

test('指令精确匹配，私有仓和 PR 评论不访问 API', async () => {
    for (const body of ['/CLAIM', '/claim ', '/claim\n', '/claim anyone', '/claim\nconsole.log(99)']) {
        assert.deepEqual((await claim({ body })).calls, []);
    }
    assert.deepEqual((await claim({ payload: { repository: { private: true } } })).calls, []);
    assert.deepEqual((await claim({ payload: { issue: { number: 7, pull_request: {} } } })).calls, []);
});

test('排队后检查实时 Issue，保留既有负责人和管理员调整', async () => {
    for (const latest of [{ assignees: [{ id: 99 }] }, { state: 'closed' },
        { title: '其他反馈' }, { locked: true }, { pull_request: {} }]) {
        const result = await claim({ latest });
        assert.equal(result.calls.length, 1);
        assert.equal(result.calls[0].method, undefined);
        assert.deepEqual(result.output, []);
    }
});

test('GitHub 拒绝或忽略指派时报告失败', async () => {
    const ignored = await claim({ assigned: [] });
    assert.equal(ignored.exitCode, 1);
    assert.match(ignored.output[0], /未将评论者/);
    const forbidden = await claim({ status: 403 });
    assert.equal(forbidden.exitCode, 1);
    assert.match(forbidden.output[0], /HTTP 403/);
});
