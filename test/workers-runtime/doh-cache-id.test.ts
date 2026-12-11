// test/workers-runtime/doh-cache-id.test.ts
// RFC 8484 §4.1 缓存最大化契约:DNS message ID 与问题无关(HTTP 关联请求),
// 客户端随机 ID 不得让同一问题的缓存永远 miss。
// 旧实现缓存键 = 整个 query hex(含 ID)→ 不同 ID 同问题全部穿透上游;
// 且响应 ID 必须回显请求 ID(客户端按 ID 匹配响应)。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleRfc8484 } from '../../src/doh/rfc8484';

const tasks: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => { tasks.push(p); } } as unknown as ExecutionContext;
async function flush() { await Promise.allSettled(tasks.splice(0)); }

function makeQuery(name: string, id: number): Uint8Array {
  const labels = name.split('.');
  const qname: number[] = [];
  for (const l of labels) {
    qname.push(l.length);
    for (let i = 0; i < l.length; i++) qname.push(l.charCodeAt(i));
  }
  qname.push(0);
  return new Uint8Array([
    (id >> 8) & 0xff, id & 0xff,
    0x01, 0x00,
    0, 1,
    0, 0, 0, 0, 0, 0,
    ...qname,
    0, 1, 0, 1,
  ]);
}

function makeResponse(name: string): Uint8Array {
  const q = makeQuery(name, 0);
  const answer = [0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 93, 184, 216, 34];
  const out = new Uint8Array(q.length + answer.length);
  out.set(q);
  out.set(answer, q.length);
  out[2] = 0x81; out[3] = 0x80;
  out[7] = 1;
  return out;
}

function postReq(query: Uint8Array): Request {
  return new Request('https://your-worker.your-subdomain.workers.dev/dns-query', {
    method: 'POST',
    headers: { 'Content-Type': 'application/dns-message' },
    body: query,
  });
}

beforeEach(() => {
  vi.unstubAllGlobals();
});

describe('DoH cache key normalizes DNS ID (RFC 8484 §4.1)', () => {
  it('same question with different client IDs hits cache once', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async (_t: any, init: any) => {
      calls++;
      // 上游回显收到的 query ID
      const q = new Uint8Array(init.body as Uint8Array);
      const resp = makeResponse('idcache.example');
      resp[0] = q[0]!; resp[1] = q[1]!;
      return new Response(resp, { status: 200, headers: { 'Content-Type': 'application/dns-message' } });
    }) as any);
    const r1 = await handleRfc8484(postReq(makeQuery('idcache.example', 0x1234)), ctx);
    await r1.arrayBuffer();
    await flush();
    const r2 = await handleRfc8484(postReq(makeQuery('idcache.example', 0x5678)), ctx);
    await flush();
    expect(calls).toBe(1); // 同问题不同 ID 必须命中缓存
    expect(r2.status).toBe(200);
  });

  it('response ID echoes the client request ID on both miss and hit', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_t: any, init: any) => {
      const q = new Uint8Array(init.body as Uint8Array);
      const resp = makeResponse('idecho.example');
      resp[0] = q[0]!; resp[1] = q[1]!;
      return new Response(resp, { status: 200, headers: { 'Content-Type': 'application/dns-message' } });
    }) as any);
    const r1 = await handleRfc8484(postReq(makeQuery('idecho.example', 0xabcd)), ctx);
    const b1 = new Uint8Array(await r1.arrayBuffer());
    await flush();
    expect(((b1[0]! << 8) | b1[1]!)).toBe(0xabcd);
    const r2 = await handleRfc8484(postReq(makeQuery('idecho.example', 0x4242)), ctx);
    const b2 = new Uint8Array(await r2.arrayBuffer());
    await flush();
    expect(((b2[0]! << 8) | b2[1]!)).toBe(0x4242); // 缓存命中也要回显本次请求 ID
  });
});