// test/workers-runtime/web-proxy-leak.test.ts
// 出站凭证/跨用户缓存泄漏回归:
// 1) Referer 改写链上 dropKeyFromQuery 对畸形 % 序列 decodeURIComponent 抛
//    URIError → 外层 catch "保原值" 把 cfp 域 Referer(含 ?key= 用量闸凭证)
//    原样发给目标站 — 凭证进目标站 access log,违反 key 绝不转发不变量。
// 2) cacheable 只看 Cookie,不看 Authorization:带 Bearer 的个性化 .js/.png
//    响应被写进共享 Cache,跨用户串号(A 的鉴权内容发给 B)。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleWebProxy } from '../../src/proxy-web/handler';

const SELF = 'https://your-worker.your-subdomain.workers.dev';

function makeWaitUntil() {
  const tasks: Promise<any>[] = [];
  return {
    waitUntil: (p: Promise<any>) => tasks.push(p),
    flush: async () => { await Promise.allSettled(tasks); },
  };
}

beforeEach(() => {
  vi.unstubAllGlobals();
});

describe('Referer credential leak on malformed query', () => {
  it('malformed %-sequence in referer query never forwards cfp key to target', async () => {
    let seen: Headers | null = null;
    vi.stubGlobal('fetch', vi.fn(async (_t: any, init: any) => {
      seen = init.headers;
      return new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } });
    }) as any);
    await handleWebProxy(new Request(`${SELF}/proxy/${encodeURIComponent('https://target.com/next')}`, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
        // %zz 非法百分号序列:decodeURIComponent 抛 URIError
        Referer: `${SELF}/proxy/https://target.com/page?%zz=1&key=SECRET77`,
      },
    }));
    const ref = seen!.get('referer') ?? '';
    expect(ref).not.toContain('SECRET77');
    expect(ref).not.toContain('your-subdomain.workers.dev');
  });

  it('well-formed referer with malformed sibling param still rewrites and drops key', async () => {
    let seen: Headers | null = null;
    vi.stubGlobal('fetch', vi.fn(async (_t: any, init: any) => {
      seen = init.headers;
      return new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } });
    }) as any);
    await handleWebProxy(new Request(`${SELF}/proxy/${encodeURIComponent('https://target.com/next')}`, {
      headers: {
        Referer: `${SELF}/proxy/https://target.com/page?ok=1&%zz=2&key=SECRET77`,
      },
    }));
    const ref = seen!.get('referer') ?? '';
    expect(ref).not.toContain('SECRET77');
    expect(ref).toContain('https://target.com/page');
    expect(ref).toContain('ok=1');
  });
});

describe('Authorization-aware cache gating', () => {
  it('responses to Authorization-bearing requests are not cached (no cross-user leak)', async () => {
    const { waitUntil, flush } = makeWaitUntil();
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls++;
      return new Response(`user-specific-${calls}`, { headers: { 'Content-Type': 'application/javascript' } });
    }) as any);
    const u = `${SELF}/proxy/${encodeURIComponent('https://target.com/user/config.js')}`;
    const r1 = await handleWebProxy(new Request(u, { headers: { Authorization: 'Bearer userA' } }), waitUntil);
    await r1.text();
    await flush();
    const r2 = await handleWebProxy(new Request(u, { headers: { Authorization: 'Bearer userB' } }), waitUntil);
    const body2 = await r2.text();
    await flush();
    expect(calls).toBe(2); // 两次都回源,B  never 拿到 A 的缓存
    expect(body2).toBe('user-specific-2');
  });

  it('anonymous cacheable asset still caches (positive control)', async () => {
    const { waitUntil, flush } = makeWaitUntil();
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls++;
      return new Response('static-asset', { headers: { 'Content-Type': 'application/javascript' } });
    }) as any);
    const u = `${SELF}/proxy/${encodeURIComponent('https://target.com/static/app.js')}`;
    const r1 = await handleWebProxy(new Request(u), waitUntil);
    await r1.text();
    await flush();
    const r2 = await handleWebProxy(new Request(u), waitUntil);
    await r2.text();
    await flush();
    expect(calls).toBe(1);
    expect(r2.headers.get('X-Proxy-Cache')).toBe('HIT');
  });
});