// test/doh/upstream-timeout.test.ts
// DoH 上游 fetch 超时/网络失败语义回归:
// 旧实现无 AbortSignal — 上游挂死时 handler 悬到平台强制超时,
// 客户端只见连接断;fetch 抛错则穿透成全局 500 JSON(非 DoH 语义)。
// 契约:超时 → 504,网络失败 → 502,均带 no-store;wire 端点错误
// 不得标 application/dns-message。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { encode } from 'dns-packet';
import { handleRfc8484 } from '../../src/doh/rfc8484';
import { handleJsonApi } from '../../src/doh/json-api';

const ctx = { waitUntil: (_p: Promise<unknown>) => {} } as unknown as ExecutionContext;

function makeQuery(): Uint8Array {
  return encode({
    id: 0, type: 'query', flags: 0x0100,
    questions: [{ type: 'A', name: 'example.com', class: 'IN' }],
  });
}

beforeEach(() => {
  vi.unstubAllGlobals();
});

describe('DoH upstream timeout/network failure semantics', () => {
  it('rfc8484: upstream fetch carries an AbortSignal (timeout guard present)', async () => {
    let seenSignal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn(async (_t: any, init: any) => {
      seenSignal = init?.signal;
      return new Response(makeQuery(), { status: 200 });
    }) as any);
    await handleRfc8484(new Request('https://w.test/dns-query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/dns-message' },
      body: makeQuery(),
    }), ctx);
    expect(seenSignal).toBeInstanceOf(AbortSignal);
  });

  it('rfc8484: upstream timeout maps to 504 (not uncaught 500)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new DOMException('The operation was aborted.', 'TimeoutError');
    }) as any);
    const res = await handleRfc8484(new Request('https://w.test/dns-query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/dns-message' },
      body: makeQuery(),
    }), ctx);
    expect(res.status).toBe(504);
    expect(res.headers.get('Content-Type')).not.toBe('application/dns-message');
  });

  it('rfc8484: upstream network failure maps to 502', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('fetch failed: DNS resolution error');
    }) as any);
    const res = await handleRfc8484(new Request('https://w.test/dns-query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/dns-message' },
      body: makeQuery(),
    }), ctx);
    expect(res.status).toBe(502);
  });

  it('json-api: upstream timeout maps to 504 JSON error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new DOMException('The operation was aborted.', 'TimeoutError');
    }) as any);
    const res = await handleJsonApi(new Request('https://w.test/resolve?name=example.com'));
    expect(res.status).toBe(504);
    const body: any = await res.json();
    expect(body.error).toBeDefined();
  });

  it('json-api: upstream network failure maps to 502 JSON error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('fetch failed');
    }) as any);
    const res = await handleJsonApi(new Request('https://w.test/resolve?name=example.com'));
    expect(res.status).toBe(502);
  });
});