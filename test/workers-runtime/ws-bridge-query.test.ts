// test/workers-runtime/ws-bridge-query.test.ts
// WS 桥握手路径契约:浏览器 shim 把 ws(s)://host/path?query 改写成
// /proxy-ws/<scheme>/<host>/<path>?query — query 在 URL 上,不在 pathname。
// 握手 GET 行必须带上 query,否则带 query 鉴权的 WS 端点(token/ticket)全断。
// cloudflare:sockets 用 mock(禁打真实上游),捕获握手字节做行为断言。
import { describe, it, expect, vi, beforeEach } from 'vitest';

const captured: { handshake: string; closed: boolean; failWrite: boolean } = { handshake: '', closed: false, failWrite: false };
let originReadable: ReadableStream<Uint8Array>;

vi.mock('cloudflare:sockets', () => ({
  connect: vi.fn(() => ({
    writable: {
      getWriter: () => ({
        write: async (bytes: Uint8Array) => {
          if (captured.failWrite) throw new Error('connection refused');
          captured.handshake += new TextDecoder().decode(bytes);
        },
        releaseLock: () => {},
      }),
    },
    readable: originReadable,
    close: () => { captured.closed = true; },
  })),
}));

import { handleWsBridge } from '../../src/proxy-web/ws-bridge';

beforeEach(() => {
  captured.handshake = '';
  captured.closed = false;
  captured.failWrite = false;
  // 源站响应流:保持打开(不发数据),测试只关心握手请求行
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

describe('WS bridge handshake path (workers runtime, mocked sockets)', () => {
  it('preserves query string in the origin handshake GET line', async () => {
    const res = await handleWsBridge(wsReq('/proxy-ws/wss/ws.example.com/chat?token=abc&room=1'));
    expect(res.status).toBe(101);
    await vi.waitFor(() => expect(captured.handshake).toContain('\r\n\r\n'));
    const requestLine = captured.handshake.split('\r\n')[0]!;
    expect(requestLine).toBe('GET /chat?token=abc&room=1 HTTP/1.1');
  });

  it('bare path without query still handsakes /', async () => {
    const res = await handleWsBridge(wsReq('/proxy-ws/wss/ws.example.com'));
    expect(res.status).toBe(101);
    await vi.waitFor(() => expect(captured.handshake).toContain('\r\n\r\n'));
    expect(captured.handshake.split('\r\n')[0]!).toBe('GET / HTTP/1.1');
  });

  it('non-websocket request gets 426 (no socket opened)', async () => {
    const res = await handleWsBridge(new Request('https://your-worker.your-subdomain.workers.dev/proxy-ws/wss/ws.example.com/x'));
    expect(res.status).toBe(426);
    expect(captured.handshake).toBe('');
  });

  it('origin connect/write failure returns 502 (not an uncaught global 500)', async () => {
    captured.failWrite = true;
    const res = await handleWsBridge(wsReq('/proxy-ws/wss/dead.example.com/x'));
    expect(res.status).toBe(502);
    expect(await res.text()).toContain('connection refused');
    expect(captured.closed).toBe(true);
  });
});