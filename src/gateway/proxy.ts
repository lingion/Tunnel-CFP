const HOP_BY_HOP_STRIP = [
  "host", "content-length", "accept-encoding",
];

export class BadTargetError extends Error {
  constructor(message: string) { super(message); this.name = "BadTargetError"; }
}

/** 值级擦除: 值命中 redactValues（网关鉴权值）的头被剔除, 其余照传。 */
export function sanitizeRequestHeaders(h: Headers, redactValues: string[] = []): Headers {
  const out = new Headers();
  for (const [k, v] of h.entries()) {
    const lower = k.toLowerCase();
    if (HOP_BY_HOP_STRIP.includes(lower)) continue;
    if (lower.startsWith("cf-")) continue;
    if (lower.startsWith("x-forwarded-")) continue;
    if (v !== "" && redactValues.includes(v)) continue;
    out.set(k, v);
  }
  return out;
}

/** pathAfterPrefix 形如 "/https://api.target.com/v1/chat?x=1"（可能是百分号编码后的） */
export function buildTargetUrl(pathAfterPrefix: string, incomingUrl: string): URL {
  let raw = pathAfterPrefix.slice(1); // 去掉开头 /
  try { raw = decodeURIComponent(raw); } catch { /* 原样使用 */ }
  // 目标自身 query 可能已被 CF 侧 encodeURIComponent 进路径；先尝试整体解析
  let target: URL;
  try {
    target = new URL(raw);
  } catch {
    throw new BadTargetError(`invalid target url: ${raw.slice(0, 100)}`);
  }
  if (target.protocol !== "https:" && target.protocol !== "http:") {
    throw new BadTargetError(`unsupported scheme: ${target.protocol}`);
  }
  // 合并入口 URL 的 query（排除 key）
  const incoming = new URL(incomingUrl);
  for (const [k, v] of incoming.searchParams) {
    if (k === "key") continue;
    target.searchParams.set(k, v);
  }
  return target;
}

/** 上游响应头等待上限:死上游不再悬到平台强制超时(客户端只见连接断) */
const UPSTREAM_HEADER_TIMEOUT_MS = 30_000;

function gatewayError(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message } }, { status });
}

export async function forward(req: Request, target: URL, redactValues: string[] = []): Promise<Response> {
  const headers = sanitizeRequestHeaders(req.headers, redactValues);
  const hasBody = !["GET", "HEAD"].includes(req.method);
  // 超时只罩"等响应头"阶段:AbortSignal.timeout 会在到点后连 body 流一起
  // abort,长 SSE/LLM 流(首 token 后持续数分钟)会被误杀 — 手动 controller,
  // fetch resolve(头已到)即 clearTimeout,body 阶段不设限
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new DOMException("upstream header timeout", "TimeoutError")), UPSTREAM_HEADER_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(target, {
      method: req.method,
      headers,
      body: hasBody ? req.body : undefined,
      redirect: "manual",
      signal: ac.signal,
    });
  } catch (e) {
    const timedOut = /abort|timeout/i.test((e as Error).name + (e as Error).message);
    return gatewayError(
      timedOut ? 504 : 502,
      timedOut ? "UPSTREAM_TIMEOUT" : "UPSTREAM_UNREACHABLE",
      timedOut ? "upstream did not respond in 30s" : `upstream unreachable: ${(e as Error).message}`.slice(0, 200),
    );
  } finally {
    clearTimeout(timer);
  }
  // 流式直通：不 await res.text()/arrayBuffer()，body 原样移交
  const out = new Response(res.body, res);
  return out;
}
