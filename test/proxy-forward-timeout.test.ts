// test/proxy-forward-timeout.test.ts
// 网关 forward 上游生命周期契约:无 signal 时死上游让 handler 悬到平台
// 强制超时(客户端只见连接断);fetch 网络异常直接抛穿成全局 500。
// 契约:响应头阶段 30s 超时 → 504;网络失败 → 502;拿到响应头后计时器
// 必须清除 — 流式直通(SSE/LLM)的长 body 不受超时闸约束。
import { describe, it, expect, vi, afterEach } from "vitest";
import { forward } from "../src/gateway/proxy";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function gwReq(): Request {
  return new Request("https://p.test/api/v1/fetch/https://upstream.test/data");
}

describe("forward upstream failure semantics", () => {
  it("passes an AbortSignal to upstream fetch", async () => {
    const fetchMock = vi.fn(async (_t: unknown, _init: RequestInit) => new Response("ok"));
    vi.stubGlobal("fetch", fetchMock);
    await forward(gwReq(), new URL("https://upstream.test/data"));
    const init = fetchMock.mock.calls[0]![1];
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("dead upstream (headers never arrive) → 504 UPSTREAM_TIMEOUT after 30s", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn((_t: unknown, init: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init.signal!.addEventListener("abort", () =>
          reject(new DOMException("The operation was aborted", "AbortError")));
      })));
    const p = forward(gwReq(), new URL("https://upstream.test/data"));
    await vi.advanceTimersByTimeAsync(30_000);
    const res = await p;
    expect(res.status).toBe(504);
    const body = await res.json() as any;
    expect(body.error.code).toBe("UPSTREAM_TIMEOUT");
  });

  it("network failure (DNS/TCP/TLS) → 502 UPSTREAM_UNREACHABLE, not a thrown 500", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    const res = await forward(gwReq(), new URL("https://upstream.test/data"));
    expect(res.status).toBe(502);
    const body = await res.json() as any;
    expect(body.error.code).toBe("UPSTREAM_UNREACHABLE");
  });

  it("timer cleared once headers arrive: long streaming body survives past 30s", async () => {
    vi.useFakeTimers();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(stream, {
      headers: { "Content-Type": "text/event-stream" },
    })));
    const res = await forward(gwReq(), new URL("https://upstream.test/data"));
    expect(vi.getTimerCount()).toBe(0); // 头已到,超时闸必须解除
    const reader = res.body!.getReader();
    // 60s 后才来的 SSE chunk 仍必须可读(长 LLM 流不被闸杀)
    const late = vi.advanceTimersByTimeAsync(60_000).then(() => {
      controller.enqueue(new TextEncoder().encode("data: late\n\n"));
      controller.close();
    });
    const { value } = await reader.read();
    await late;
    expect(new TextDecoder().decode(value)).toBe("data: late\n\n");
  });
});