// test/subscription/roundtrip.test.ts
// /sub/edgetunnel 导出链路回归:parseShareLink 读入的 security 语义
// 必须在 clashToVlessLinks 导出时还原 —— 明文 ws 节点(security 缺省)
// 曾被导出端硬编码 security=tls,客户端对明文端口发起 TLS 握手必失败
import { describe, it, expect, vi } from 'vitest';

const UUID = 'test-uuid-roundtrip';

const etLinks = [
  // 明文 ws 节点:无 security 参数,80 端口
  `vless://12345678-1234-4123-8123-123456789abc@www.visa.com.sg:80?type=ws&host=cfp.example.test&path=%2F%3Fed%3D2560&encryption=none#%E6%98%8E%E6%96%87%E8%8A%82%E7%82%B9`,
  // TLS ws 节点:443
  `vless://12345678-1234-4123-8123-123456789abc@104.17.1.1:443?security=tls&type=ws&host=cfp.example.test&fp=chrome&sni=cfp.example.test&path=%2F&encryption=none#TLS%E8%8A%82%E7%82%B9`,
].join('\n');

const etB64 = Buffer.from(etLinks).toString('base64');

vi.mock('../../vendor/edgetunnel/_worker.js', () => ({
  default: { fetch: vi.fn(async () => new Response(etB64, { status: 200 })) },
}));
vi.mock('../../vendor/yonggekkk/_worker.js', () => ({
  default: { fetch: vi.fn(async () => new Response('proxies: []\n', { status: 200 })) },
}));

import { handleSubscription, clashToVlessLinks } from '../../src/subscription/handler';
import { md5md5 } from '../../src/subscription/md5';
import * as yaml from 'js-yaml';

const env = { UUID } as Env;
const ctx = { waitUntil: (_p: Promise<unknown>) => {} } as unknown as ExecutionContext;

function parseLink(link: string): URL {
  return new URL(link);
}

describe('/sub/edgetunnel export roundtrip (security semantics)', () => {
  it('plaintext node (no security param) exports WITHOUT security=tls', async () => {
    const token = await md5md5('x.test' + UUID);
    const res = await handleSubscription(new Request(`https://x.test/sub/edgetunnel?token=${token}`), env, ctx);
    expect(res.status).toBe(200);
    const text = Buffer.from((await res.text()).trim(), 'base64').toString('utf8');
    const plain = text.split('\n').find((l) => l.includes('www.visa.com.sg:80'));
    expect(plain).toBeDefined();
    const u = parseLink(plain!);
    expect(u.searchParams.get('security')).not.toBe('tls');
    expect(u.searchParams.get('encryption')).toBe('none');
    expect(u.searchParams.get('type')).toBe('ws');
  });

  it('TLS node still exports security=tls + sni + fp', async () => {
    const token = await md5md5('x.test' + UUID);
    const res = await handleSubscription(new Request(`https://x.test/sub/edgetunnel?token=${token}`), env, ctx);
    const text = Buffer.from((await res.text()).trim(), 'base64').toString('utf8');
    const tls = text.split('\n').find((l) => l.includes('104.17.1.1:443'));
    expect(tls).toBeDefined();
    const u = parseLink(tls!);
    expect(u.searchParams.get('security')).toBe('tls');
    expect(u.searchParams.get('sni')).toBe('cfp.example.test');
    expect(u.searchParams.get('fp')).toBe('chrome');
  });

  it('ws path with query survives roundtrip exactly (/?ed=2560)', async () => {
    const token = await md5md5('x.test' + UUID);
    const res = await handleSubscription(new Request(`https://x.test/sub/edgetunnel?token=${token}`), env, ctx);
    const text = Buffer.from((await res.text()).trim(), 'base64').toString('utf8');
    const plain = text.split('\n').find((l) => l.includes('www.visa.com.sg:80'))!;
    const u = parseLink(plain);
    expect(u.searchParams.get('path')).toBe('/?ed=2560');
    expect(u.searchParams.get('host')).toBe('cfp.example.test');
  });
});

describe('clashToVlessLinks direct contract', () => {
  it('trojan/vmess entries are skipped (vless-only exporter)', () => {
    const y = yaml.dump({
      proxies: [
        { name: 't1', type: 'trojan', server: 'a.com', port: 443, password: 'p' },
        { name: 'v1', type: 'vless', server: 'b.com', port: 80, uuid: 'u', tls: false, network: 'ws', 'ws-opts': { path: '/' } },
      ],
    });
    const links = clashToVlessLinks(y);
    expect(links).not.toContain('a.com');
    expect(links).toContain('vless://u@b.com:80');
    expect(links).not.toContain('security=tls');
  });

  it('reality node exports reality params instead of tls', () => {
    const y = yaml.dump({
      proxies: [{
        name: 'r1', type: 'vless', server: 'c.com', port: 443, uuid: 'u', tls: true, network: 'tcp',
        'server-name': 'www.microsoft.com', 'client-fingerprint': 'chrome',
        'reality-opts': { 'public-key': 'PUBKEY', 'short-id': 'abcd' },
      }],
    });
    const links = clashToVlessLinks(y);
    const u = parseLink(links);
    expect(u.searchParams.get('security')).toBe('reality');
    expect(u.searchParams.get('pbk')).toBe('PUBKEY');
    expect(u.searchParams.get('sid')).toBe('abcd');
    expect(u.searchParams.get('type')).toBe('tcp');
  });
});