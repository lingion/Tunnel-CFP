// test/doh/json-api-cache.test.ts
// /resolve 缓存契约(性能):rfc8484 wire 端点走 Cache API 30s 缓存,
// /resolve 却每次请求都打上游 — 同一 name+type 高频轮询(客户端 DoH
// 探活/广告过滤)全量穿透,白付上游延迟与配额。契约:
// 1) 200 响应写缓存(后台),同 name+type 第二次命中不回源
// 2) 非 2xx / 上游错误不缓存
// 3) 不同 name/type 不串缓存
// node 池无 caches,用内存 fake 锁行为(真 caches 语义由 workers 池
// 的 rfc8484 缓存测试覆盖同一 Cache API 形态)
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { encode } from 'dns-packet';
import { handleJsonApi } from '../../src/doh/json-api';

const validDnsResponse = encode({
  id: 0, type: 'response', flags: 0x8180,
  questions: [{ type: 'A', name: 'example.com', class: 'IN' }],
  answers: [{ type: 'A', name: 'example.com', class: 'IN', ttl: 60, data: '93.184.216.34' }],
});

function makeFakeCaches() {
  const store = new Map<string, Response>();
  const cache = {
    match: async (req: Request) => {
      const hit = store.get(req.url);
      return hit ? hit.clone() : undefined;
    },
    put: async (req: Request, res: Response) => {
      // 模拟 CF Cache:消费 body 存储
      store.set(req.url, new Response(await res.arrayBuffer(), res));
    },
  };
  return { caches: { default: cache }, store };
}

const tasks: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => { tasks.push(p); } } as unknown as ExecutionContext;
async function flush() { await Promise.allSettled(tasks.splice(0)); }

beforeEach(() => {
  vi.unstubAllGlobals();
});

describe('/resolve response caching', () => {
  it('second identical query hits cache (upstream called once)', async () => {
    const fake = makeFakeCaches();
    vi.stubGlobal('caches', fake.caches);
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls++;
      return new Response(validDnsResponse, { status: 200 });
    }) as any);
    const u = 'https://w.test/resolve?name=example.com&type=A';
    const r1 = await handleJsonApi(new Request(u), ctx);
    expect(r1.status).toBe(200);
    await flush();
    const r2 = await handleJsonApi(new Request(u), ctx);
    expect(r2.status).toBe(200);
    const b1: any = await r1.json();
    const b2: any = await r2.json();
    expect(b2.Answer[0].data).toBe(b1.Answer[0].data);
    expect(calls).toBe(1);
  });

  it('different name does not share cache entry', async () => {
    const fake = makeFakeCaches();
    vi.stubGlobal('caches', fake.caches);
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls++;
      return new Response(validDnsResponse, { status: 200 });
    }) as any);
    await handleJsonApi(new Request('https://w.test/resolve?name=a.example&type=A'), ctx);
    await flush();
    await handleJsonApi(new Request('https://w.test/resolve?name=b.example&type=A'), ctx);
    await flush();
    expect(calls).toBe(2);
  });

  it('upstream error responses are not cached', async () => {
    const fake = makeFakeCaches();
    vi.stubGlobal('caches', fake.caches);
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls++;
      if (calls === 1) return new Response('boom', { status: 503 });
      return new Response(validDnsResponse, { status: 200 });
    }) as any);
    const u = 'https://w.test/resolve?name=flap.example&type=A';
    const r1 = await handleJsonApi(new Request(u), ctx);
    expect(r1.status).toBe(502);
    await flush();
    const r2 = await handleJsonApi(new Request(u), ctx);
    expect(r2.status).toBe(200);
    expect(calls).toBe(2);
  });

  it('no caches runtime (node prod-less) degrades to direct upstream', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls++;
      return new Response(validDnsResponse, { status: 200 });
    }) as any);
    const u = 'https://w.test/resolve?name=nocache.example&type=A';
    await handleJsonApi(new Request(u), ctx);
    await handleJsonApi(new Request(u), ctx);
    expect(calls).toBe(2); // 无 caches 不炸,只是不缓存
  });
});