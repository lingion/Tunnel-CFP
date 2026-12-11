// test/workers-runtime/web-proxy-overflow.test.ts
// 超大 JS/CSS 降级契约:readBounded 超限后上游流已 cancel,剩余字节拿不到。
// 旧实现把已消费的前 5MB 直接丢掉回 502 文本 — 大 JS  bundle(常见 >5MB)
// 整站脚本全废。正确降级:把已读出的前缀原样透传(不重写),客户端至少
// 拿到可用的前缀内容;截断由剥 Content-Length 后的连接语义自然表达。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleWebProxy } from '../../src/proxy-web/handler';

const SELF = 'https://your-worker.your-subdomain.workers.dev';

function proxyReq(target: string): Request {
  return new Request(`${SELF}/proxy/${encodeURIComponent(target)}`);
}

beforeEach(() => {
  vi.unstubAllGlobals();
});

describe('oversized JS/CSS graceful degradation', () => {
  it('JS over 5MB cap: already-read prefix is passed through (not discarded into 502)', async () => {
    // 6MB 的 JS:前缀含可识别标记,超限部分不可达
    const chunk = 'var x = "https://cdn.example.com/a.png";\n'; // 41 bytes
    const body = chunk.repeat(Math.ceil(6_000_000 / chunk.length));
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(body, { headers: { 'Content-Type': 'application/javascript' } })
    ) as any);
    const res = await handleWebProxy(proxyReq('https://target.com/big.js'));
    expect(res.status).toBe(200);
    const text = await res.text();
    // 保留的是 cap 以下最后一个完整 chunk 边界(超限 chunk 丢弃),≈5MB
    expect(text.length).toBeGreaterThan(4_900_000);
    expect(text.length).toBeLessThanOrEqual(5_000_000);
    expect(text).toContain('var x =');
    // 超限降级不做重写(前缀原样),URL 保持源站形态
    expect(text).toContain('https://cdn.example.com/a.png');
    expect(text).not.toContain('/proxy/https://cdn.example.com');
    expect(res.headers.get('Content-Length')).toBeNull();
  });

  it('CSS over cap: prefix passed through with text/css content type', async () => {
    const chunk = 'a{background:url(https://cdn.example.com/b.png)}\n';
    const body = chunk.repeat(Math.ceil(6_000_000 / chunk.length));
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(body, { headers: { 'Content-Type': 'text/css' } })
    ) as any);
    const res = await handleWebProxy(proxyReq('https://target.com/big.css'));
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/css');
    const text = await res.text();
    expect(text.length).toBeGreaterThan(4_900_000);
    expect(text.length).toBeLessThanOrEqual(5_000_000);
    expect(text).toContain('a{background:url(');
  });

  it('small JS under cap still gets rewritten (regression guard)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response('var u="https://cdn.example.com/x.png";', {
        headers: { 'Content-Type': 'application/javascript' },
      })
    ) as any);
    const res = await handleWebProxy(proxyReq('https://target.com/small.js'));
    expect(await res.text()).toContain('/proxy/https://cdn.example.com/x.png');
  });
});