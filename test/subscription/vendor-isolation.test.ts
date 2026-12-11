// test/subscription/vendor-isolation.test.ts
// 端点↔vendor 依赖隔离契约:
// /sub/edgetunnel 只用 edgetunnel 输出,/sub/yonggekkk 只用 yonggekkk 输出。
// 旧实现对所有路径无条件并发 fetch 两家 vendor — 无关 vendor 故障
// 把本可用的端点拖成 500,且每次请求白付一倍 vendor 生成成本;
// 未知路径也在 404 前白白 fetch 两家。
import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = {
  etStatus: 200,
  ykStatus: 200,
  etCalls: 0,
  ykCalls: 0,
};

const etYaml = 'proxies:\n  - name: et1\n    server: s1\n    port: 443\n    type: vless\n';
const ykYaml = 'proxies:\n  - name: yk1\n    server: s2\n    port: 443\n    type: vless\n';

vi.mock('../../vendor/edgetunnel/_worker.js', () => ({
  default: {
    fetch: vi.fn(async () => {
      state.etCalls++;
      return new Response(state.etStatus === 200 ? etYaml : 'vendor down', { status: state.etStatus });
    }),
  },
}));
vi.mock('../../vendor/yonggekkk/_worker.js', () => ({
  default: {
    fetch: vi.fn(async () => {
      state.ykCalls++;
      return new Response(state.ykStatus === 200 ? ykYaml : 'vendor down', { status: state.ykStatus });
    }),
  },
}));

import { handleSubscription } from '../../src/subscription/handler';
import { md5md5 } from '../../src/subscription/md5';

const UUID = 'test-uuid-isolation';
const env = { UUID } as Env;
const ctx = { waitUntil: (_p: Promise<unknown>) => {} } as unknown as ExecutionContext;

async function req(path: string): Promise<Request> {
  const token = await md5md5('x.test' + UUID);
  return new Request(`https://x.test${path}?token=${token}`);
}

beforeEach(() => {
  state.etStatus = 200;
  state.ykStatus = 200;
  state.etCalls = 0;
  state.ykCalls = 0;
});

describe('subscription endpoint vendor isolation', () => {
  it('/sub/edgetunnel survives yonggekkk outage (does not need it)', async () => {
    state.ykStatus = 500;
    const res = await handleSubscription(await req('/sub/edgetunnel'), env, ctx);
    expect(res.status).toBe(200);
    expect(state.ykCalls).toBe(0); // 根本不 fetch 无关 vendor
  });

  it('/sub/yonggekkk survives edgetunnel outage (does not need it)', async () => {
    state.etStatus = 500;
    const res = await handleSubscription(await req('/sub/yonggekkk'), env, ctx);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('yk1');
    expect(state.etCalls).toBe(0);
  });

  it('/sub/all still uses both vendors', async () => {
    const res = await handleSubscription(await req('/sub/all'), env, ctx);
    expect(res.status).toBe(200);
    expect(state.etCalls).toBe(1);
    expect(state.ykCalls).toBe(1);
    const text = await res.text();
    expect(text).toContain('et1');
    expect(text).toContain('yk1');
  });

  it('/sub/all fails when a required vendor is down (fail-visible)', async () => {
    state.etStatus = 500;
    const res = await handleSubscription(await req('/sub/all'), env, ctx);
    expect(res.status).toBe(500);
  });

  it('unknown /sub path returns 404 without fetching any vendor', async () => {
    const res = await handleSubscription(await req('/sub/nope'), env, ctx);
    expect(res.status).toBe(404);
    expect(state.etCalls).toBe(0);
    expect(state.ykCalls).toBe(0);
  });
});