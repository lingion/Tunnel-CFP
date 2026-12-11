// test/workers-runtime/ws-bridge-cookies.test.ts
// WS 桥握手身份契约:HTTP 代理会把 __pw<hash>_ cookie 还原成目标站原名
// 转发,WS 桥却一个 Cookie 头都不发 — cookie 鉴权的 WS 端点(聊天室/
// 协作面板)经桥必被拒。UA 同理:握手无 UA,目标站 WAF 见裸握手直接拦。
import { describe, it, expect, vi, beforeEach } from 'vitest';

const captured: { handshake: string } = { handshake: '' };
let originReadable: ReadableStream<Uint8Array>;

vi.mock('cloudflare:sockets', () => ({
  connect: vi.fn(() => ({
    writable: {
      getWriter: () => ({
        write: async (bytes: Uint8Array) => {
          captured.handshake += new TextDecoder().decode(bytes);
        },
        releaseLock: () => {},
      }),
    },
    readable: originReadable,
    close: () => {},
  })),
}));

import { handleWsBridge } from '../../src/proxy-web/ws-bridge';

// 与 handler.hostTag 同算法(行为级对齐,不 import 私有函数)
function hostTag(host: string): string {
  let h = 0;
  for (let i = 0; i < host.length; i++) h = (h * 31 + host.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36).padStart(8, '0').slice(0, 8);
}

beforeEach(() => {
  captured.handshake = '';
  originReadable = new ReadableStream<Uint8Array>({ start() {} });
});

function wsReq(path: string, headers: Record<string, string> = {}): Request {
  return new Request(`https://your-worker.your-subdomain.workers.dev${path}`, {
    headers: {
      Upgrade: 'websocket',
      'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      ...headers,
    },
  });
}

describe('WS bridge handshake forwards restored cookies and UA', () => {
  it('restores target-host __pw cookies into origin handshake Cookie header', async () => {
    const tag = hostTag('ws.example.com');
    const res = await handleWsBridge(wsReq('/proxy-ws/wss/ws.example.com/room', {
      Cookie: `__pw${tag}_sid=abc123; unrelated=1`,
    }));
    expect(res.status).toBe(101);
    await vi.waitFor(() => expect(captured.handshake).toContain('\r\n\r\n'));
    const cookieLine = captured.handshake.split('\r\n').find((l) => /^cookie:/i.test(l));
    expect(cookieLine).toBeDefined();
    expect(cookieLine).toContain('sid=abc123');
    expect(cookieLine).not.toContain('unrelated');
    expect(cookieLine).not.toContain('__pw');
  });

  it('cookies of other hosts are not leaked to this origin', async () => {
    const otherTag = hostTag('other.example.com');
    const res = await handleWsBridge(wsReq('/proxy-ws/wss/ws.example.com/room', {
      Cookie: `__pw${otherTag}_secret=leak`,
    }));
    expect(res.status).toBe(101);
    await vi.waitFor(() => expect(captured.handshake).toContain('\r\n\r\n'));
    expect(captured.handshake.toLowerCase()).not.toContain('cookie:');
    expect(captured.handshake).not.toContain('leak');
  });

  it('forwards browser User-Agent in handshake', async () => {
    const ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
    const res = await handleWsBridge(wsReq('/proxy-ws/wss/ws.example.com/room', { 'User-Agent': ua }));
    expect(res.status).toBe(101);
    await vi.waitFor(() => expect(captured.handshake).toContain('\r\n\r\n'));
    expect(captured.handshake).toContain(`User-Agent: ${ua}`);
  });

  it('no cookies and no UA → handshake has neither header (no stray lines)', async () => {
    const res = await handleWsBridge(wsReq('/proxy-ws/wss/ws.example.com/room'));
    expect(res.status).toBe(101);
    await vi.waitFor(() => expect(captured.handshake).toContain('\r\n\r\n'));
    expect(captured.handshake.toLowerCase()).not.toContain('cookie:');
    expect(captured.handshake.toLowerCase()).not.toContain('user-agent:');
  });
});