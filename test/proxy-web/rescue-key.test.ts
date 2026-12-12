// test/proxy-web/rescue-key.test.ts
// 导航救援 + PROXY_KEY 组合回归:rescueTarget 已含 url.search(带 ?key=),
// 旧实现再追加 `?key=` → Location 出现双问号双 key,checkProxyAuth 的
// searchParams.get('key') 解析成 "SECRET?key=SECRET" ≠ 真 key → 救援 302
// 落地 401,启用用量闸时 JS 相对导航救援全断。
import { describe, it, expect } from 'vitest';
import { rescueNavigation } from '../../src/proxy-web/rescue';
import { checkProxyAuth } from '../../src/proxy-web/auth';

const SELF = 'https://your-worker.your-subdomain.workers.dev';

describe('rescueNavigation with PROXY_KEY in query', () => {
  it('key already in url.search is not appended twice', () => {
    const res = rescueNavigation(new Request(`${SELF}/articles/2?key=SECRET9`, {
      headers: { Referer: `${SELF}/proxy/https://target.com/articles/1` },
    }));
    expect(res?.status).toBe(302);
    const loc = res!.headers.get('Location')!;
    expect(loc).toBe('/proxy/https://target.com/articles/2?key=SECRET9');
    // 救援落地请求必须能过用量闸
    const landed = new Request(`${SELF}${loc}`);
    expect(checkProxyAuth(landed, { PROXY_KEY: 'SECRET9' })).toBeNull();
  });

  it('key coexists with target query params, single ? only', () => {
    const res = rescueNavigation(new Request(`${SELF}/search?q=x&key=SECRET9`, {
      headers: { Referer: `${SELF}/proxy/https://target.com/page` },
    }));
    const loc = res!.headers.get('Location')!;
    expect(loc).toBe('/proxy/https://target.com/search?q=x&key=SECRET9');
    expect(loc.split('?').length).toBe(2); // 只有一个 ?
    const landed = new Request(`${SELF}${loc}`);
    expect(checkProxyAuth(landed, { PROXY_KEY: 'SECRET9' })).toBeNull();
  });

  it('no key in query → location unchanged (no stray ?)', () => {
    const res = rescueNavigation(new Request(`${SELF}/articles/2`, {
      headers: { Referer: `${SELF}/proxy/https://target.com/articles/1` },
    }));
    expect(res!.headers.get('Location')).toBe('/proxy/https://target.com/articles/2');
  });
});