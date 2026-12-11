// test/workers-runtime/ws-bridge-key-leak.test.ts
// WS 桥握手 query 凭证泄漏回归:8f4eb3d 把 url.search 整串拼回源站握手
// GET 行,但 cfp 用量闸的 ?key=/__proxy_key= 是浏览器/shim 挂在 cfp 请求上
// 的凭证 — HTTP 代理侧(handleWebProxy merged.delete + dropKeyFromQuery)
// 绝不转发,WS 桥同口径也必须剥掉,否则 PROXY_KEY 进目标站 access log。
// cloudflare:sockets 用 mock(禁打真实上游),捕获握手字节做行为断言。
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

beforeEach(() => {
  captured.handshake = '';
  originReadable = new ReadableStream<Uint8Array>({ start() { /* never enqueues */ } });
});

function wsReq(path: string): Request {
  return new Request(`https://your-worker.your-subdomain.workers.dev${path}`, {
    headers: {
      Upgrade: 'websocket',
      'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
    },
  });
}

function requestLine(): string {
  return captured.handshake.split('\r\n')[0]!;
}

describe('WS bridge handshake never forwards cfp auth key to origin', () => {
  it('cfp key param is stripped while target query params survive', async () => {
    const res = await handleWsBridge(wsReq('/proxy-ws/wss/ws.example.com/chat?token=abc&key=SECRET77&room=1'));
    expect(res.status).toBe(101);
    await vi.waitFor(() => expect(captured.handshake).toContain('\r\n\r\n'));
    const line = requestLine();
    expect(line).not.toContain('SECRET77');
    expect(line).not.toContain('key=');
    expect(line).toBe('GET /chat?token=abc&room=1 HTTP/1.1');
  });

  it('__proxy_key param is stripped too', async () => {
    const res = await handleWsBridge(wsReq('/proxy-ws/wss/ws.example.com/chat?__proxy_key=SECRET77&token=abc'));
    expect(res.status).toBe(101);
    await vi.waitFor(() => expect(captured.handshake).toContain('\r\n\r\n'));
    expect(requestLine()).toBe('GET /chat?token=abc HTTP/1.1');
  });

  it('percent-encoded key param name (%6bey) cannot bypass stripping', async () => {
    const res = await handleWsBridge(wsReq('/proxy-ws/wss/ws.example.com/chat?%6bey=SECRET77&token=abc'));
    expect(res.status).toBe(101);
    await vi.waitFor(() => expect(captured.handshake).toContain('\r\n\r\n'));
    expect(requestLine()).not.toContain('SECRET77');
    expect(requestLine()).toBe('GET /chat?token=abc HTTP/1.1');
  });

  it('key-only query leaves no dangling ? in the GET line', async () => {
    const res = await handleWsBridge(wsReq('/proxy-ws/wss/ws.example.com/chat?key=SECRET77'));
    expect(res.status).toBe(101);
    await vi.waitFor(() => expect(captured.handshake).toContain('\r\n\r\n'));
    expect(requestLine()).toBe('GET /chat HTTP/1.1');
  });

  it('query without credentials passes through untouched (positive control)', async () => {
    const res = await handleWsBridge(wsReq('/proxy-ws/wss/ws.example.com/chat?token=abc&room=1'));
    expect(res.status).toBe(101);
    await vi.waitFor(() => expect(captured.handshake).toContain('\r\n\r\n'));
    expect(requestLine()).toBe('GET /chat?token=abc&room=1 HTTP/1.1');
  });
});