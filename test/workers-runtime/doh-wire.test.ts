// test/workers-runtime/doh-wire.test.ts
// RFC 8484 §4.2 响应构造契约(真 workers runtime,真 caches):
// 非 2xx 上游错误(HTML 错误页)不得被当成 DNS wire 缓存/透传;
// 2xx 的 SERVFAIL/NXDOMAIN wire 是合法 DNS,必须原样返回。
// DNS wire 手工构造(dns-packet 的 exports.null 在 vitest-pool CJS 转换下
// 无法装载,生产 wrangler bundle 无此问题;这里只需要最小 query/response)
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleRfc8484 } from '../../src/doh/rfc8484';

// waitUntil 收集器:cache.put 在 waitUntil 窗口内执行,测试结束前必须 flush,
// 否则 isolated storage 弹出时 Cache 写入还在跑(miniflare 已知问题)
const tasks: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => { tasks.push(p); } } as unknown as ExecutionContext;
async function flush() { await Promise.allSettled(tasks.splice(0)); }

/** 最小 DNS query wire:id=0, RD=1, qdcount=1, QNAME, A/IN */
function makeQuery(name: string): Uint8Array {
  const labels = name.split('.');
  const qname: number[] = [];
  for (const l of labels) {
    qname.push(l.length);
    for (let i = 0; i < l.length; i++) qname.push(l.charCodeAt(i));
  }
  qname.push(0);
  const bytes = [
    0, 0, // id
    0x01, 0x00, // flags RD
    0, 1, // qdcount
    0, 0, 0, 0, 0, 0, // an/ns/ar
    ...qname,
    0, 1, // QTYPE A
    0, 1, // QCLASS IN
  ];
  return new Uint8Array(bytes);
}

/** 最小 DNS response wire:question + 1 条 A answer,rcode 可调 */
function makeResponse(name: string, rcode: number, ip: [number, number, number, number]): Uint8Array {
  const q = makeQuery(name);
  const answer = [
    0xc0, 0x0c, // name pointer to question
    0, 1, // type A
    0, 1, // class IN
    0, 0, 0, 60, // ttl
    0, 4, // rdlength
    ...ip,
  ];
  const out = new Uint8Array(q.length + answer.length);
  out.set(q);
  out.set(answer, q.length);
  out[3] = 0x80 | rcode; // QR=1 + rcode(RD 位丢,解析只看 rcode)
  out[7] = 1; // ancount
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

describe('RFC 8484 upstream error semantics (workers runtime)', () => {
  it('upstream 502 with HTML body is NOT passed through as dns-message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response('<html>cloudflare error 1000</html>', {
        status: 502,
        headers: { 'Content-Type': 'text/html' },
      })
    ) as any);
    const res = await handleRfc8484(postReq(makeQuery('bad-upstream.example')), ctx);
    await flush();
    expect(res.status).toBe(502);
    expect(res.headers.get('Content-Type')).not.toBe('application/dns-message');
  });

  it('non-2xx upstream response is never cached (second request hits upstream again)', async () => {
    let calls = 0;
    const good = makeResponse('flap-upstream.example', 0, [93, 184, 216, 34]);
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls++;
      if (calls === 1) {
        return new Response('<html>error</html>', { status: 503, headers: { 'Content-Type': 'text/html' } });
      }
      return new Response(good, { status: 200, headers: { 'Content-Type': 'application/dns-message' } });
    }) as any);
    const q = makeQuery('flap-upstream.example');
    const first = await handleRfc8484(postReq(q), ctx);
    expect(first.status).toBe(503);
    // flush 后台缓存任务窗口(若错误地写了缓存,第二次会命中脏缓存)
    await flush();
    const second = await handleRfc8484(postReq(q), ctx);
    await flush();
    expect(second.status).toBe(200);
    expect(calls).toBe(2);
    const bytes = new Uint8Array(await second.arrayBuffer());
    expect(bytes[3]! & 0x0f).toBe(0); // NOERROR
    expect(bytes[7]).toBe(1); // ancount=1
  });

  it('2xx SERVFAIL wire IS returned as dns-message (valid DNS per §4.2)', async () => {
    const servfail = makeResponse('servfail.example', 2, [0, 0, 0, 0]);
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(servfail, { status: 200, headers: { 'Content-Type': 'application/dns-message' } })
    ) as any);
    const res = await handleRfc8484(postReq(makeQuery('servfail.example')), ctx);
    await flush();
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/dns-message');
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(bytes[3]! & 0x0f).toBe(2); // SERVFAIL rcode preserved
  });

  it('2xx response IS cached (second identical query does not hit upstream)', async () => {
    let calls = 0;
    const good = makeResponse('cached.example', 0, [1, 2, 3, 4]);
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls++;
      return new Response(good, { status: 200, headers: { 'Content-Type': 'application/dns-message' } });
    }) as any);
    const q = makeQuery('cached.example');
    const first = await handleRfc8484(postReq(q), ctx);
    expect(first.status).toBe(200);
    await flush();
    const second = await handleRfc8484(postReq(q), ctx);
    await flush();
    expect(second.status).toBe(200);
    expect(calls).toBe(1);
  });
});