import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { apkDownloads, httpsUrl } from './protocol.mjs';

const redirects = new Set([301, 302, 303, 307, 308]);

/** 仅对固定 GitCode API 仓库内的匿名请求追加明确的分支引用。 */
export function gitcodeRawFetcher(root, ref, fetcher = fetch) {
    assert(ref === 'main' || ref === 'candidate-static', 'GitCode 引用无效');
    if (!/^https:\/\/api\.gitcode\.com\/api\/v5\/repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/raw\/$/u.test(root)) {
        return fetcher;
    }
    return (url, init) => {
        // SAFETY: 保持普通 URL 校验与禁止重定向，仅向固定仓库内无查询的请求加引用。
        assert(url.href.startsWith(root) && !url.search && !url.hash, 'GitCode 匿名探测路径超出固定仓库');
        const target = new URL(url.href);
        target.search = '?ref=' + ref;
        return fetcher(target, init);
    };
}

/** 不携带凭据。数据直链禁止重定向，APK 可使用受保护配置指定的终点。 */
export async function anonymousGet(url, {
    limit, expectedSize, expectedSha, allowMissing = false, redirectOrigins = new Set(), fetcher = fetch,
}) {
    const signal = AbortSignal.timeout(expectedSha ? 120_000 : 15_000);
    let target = httpsUrl(url);
    for (let hop = 0; hop <= 3; hop++) {
        const response = await fetcher(target, {
            method: 'GET',
            redirect: 'manual',
            credentials: 'omit',
            headers: { 'Cache-Control': 'no-cache', 'Accept-Encoding': 'identity' },
            signal,
        });
        if (response.status === 404 && allowMissing) {
            await response.body?.cancel();
            return null;
        }
        if (redirects.has(response.status)) {
            await response.body?.cancel();
            assert(hop < 3 && redirectOrigins.size > 0, '匿名端点不允许该重定向');
            const location = response.headers.get('location');
            assert(location, '匿名端点缺少重定向地址');
            target = httpsUrl(new URL(location, target).href, { query: true });
            assert(redirectOrigins.has(target.origin), 'APK 重定向目标未获批准');
            continue;
        }
        try {
            assert(response.status === 200 && response.body, '匿名端点未返回完整响应');
            const advertised = response.headers.get('content-length');
            if (advertised !== null) assert(/^[0-9]+$/u.test(advertised) && Number(advertised) <= limit, '匿名响应超限');
        } catch (error) {
            await response.body?.cancel();
            throw error;
        }
        const hash = expectedSha ? createHash('sha256') : null;
        const chunks = [];
        let size = 0;
        try {
            for await (const chunk of response.body) {
                size += chunk.byteLength;
                assert(size <= limit, '匿名响应超限');
                if (hash) hash.update(chunk);
                else chunks.push(chunk);
            }
        } catch (error) {
            // 异步迭代退出时关闭流，下载不会继续占用带宽。
            throw new Error('匿名响应读取失败', { cause: error });
        }
        assert(size > 0 && (expectedSize === undefined || size === expectedSize), '匿名响应尺寸不符');
        if (hash) {
            assert(hash.digest('hex') === expectedSha, '匿名 APK 摘要不符');
            return true;
        }
        return Buffer.concat(chunks, size);
    }
}

export async function verifyPublicApks(update, options) {
    if (!update) return;
    for (const url of apkDownloads(update)) {
        await anonymousGet(url, {
            ...options, limit: update.fileSize, expectedSize: update.fileSize, expectedSha: update.sha256,
        });
    }
}

/** 分支缓存可能晚于 Git 生效，对已知公开字节作有界重试。 */
export async function verifyPublicBytes(root, path, expected, { fetcher, retryDelay = 2_000 } = {}) {
    for (let attempt = 0; ; attempt++) {
        try {
            const url = new URL(path, root).href;
            const bytes = await anonymousGet(url, { limit: expected.length, expectedSize: expected.length, fetcher });
            assert(expected.equals(bytes), '匿名响应与本地字节不一致');
            return;
        } catch (error) {
            if (attempt === 4) throw new Error('匿名字节核验失败：' + path, { cause: error });
            await delay(retryDelay);
        }
    }
}
