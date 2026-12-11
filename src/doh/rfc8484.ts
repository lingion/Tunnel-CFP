// src/doh/rfc8484.ts
// RFC 8484 DoH wire format handler (application/dns-message)
// GET ?dns=<base64url-no-pad> · POST body=binary wire · Response 2xx=valid DNS
import {
  DOH_CONTENT_TYPE,
  DOH_CACHE_TTL_SECONDS,
  UPSTREAM_DOH_URL,
} from './types';
import { getCachedResponse, putCachedResponse } from './cache';

// RFC 4648 §5: base64url alphabet (no padding)
function base64urlEncode(data: Uint8Array): string {
  let b64 = btoa(String.fromCharCode(...data));
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

function base64urlDecode(str: string): Uint8Array {
  // Add padding back
  const padded = str.replace(/-/g, '+').replace(/_/g, '/');
  const padded2 = padded + '='.repeat((4 - (padded.length % 4)) % 4);
  const binary = atob(padded2);
  return new Uint8Array([...binary].map((c) => c.charCodeAt(0)));
}

export async function handleRfc8484(request: Request, ctx: ExecutionContext): Promise<Response> {
  let wireQuery: Uint8Array;

  if (request.method === 'POST') {
    // RFC 8484 §4.1: POST body = wire format, Content-Type = application/dns-message
    const contentType = request.headers.get('Content-Type') || '';
    if (!contentType.includes(DOH_CONTENT_TYPE)) {
      return new Response('Unsupported Media Type', { status: 415 });
    }
    wireQuery = new Uint8Array(await request.arrayBuffer());
  } else if (request.method === 'GET') {
    // RFC 8484 §4.1: GET ?dns=base64url, no padding
    const dnsParam = new URL(request.url).searchParams.get('dns');
    if (!dnsParam) {
      return new Response('Bad Request: missing dns param', { status: 400 });
    }
    try {
      wireQuery = base64urlDecode(dnsParam);
    } catch {
      return new Response('Bad Request: invalid base64url', { status: 400 });
    }
  } else {
    return new Response('Method Not Allowed', { status: 405 });
  }

  // Enforce DNS query size limit (§6: max 65,535 bytes)
  if (wireQuery.length > 65535) {
    return new Response('Payload Too Large', { status: 413 });
  }

  // RFC 8484 §4.1: ID SHOULD be 0(HTTP 关联请求,ID 无意义)。客户端
  // 随机 ID 若进缓存键,同一问题永远 miss——归一 ID=0 做键与上游转发,
  // 响应回显本次请求 ID(客户端按 ID 匹配响应)
  const clientId = wireQuery.length >= 2 ? ((wireQuery[0]! << 8) | wireQuery[1]!) : 0;
  const normQuery = new Uint8Array(wireQuery);
  if (normQuery.length >= 2) { normQuery[0] = 0; normQuery[1] = 0; }

  // Check cache
  const cached = await getCachedResponse(normQuery);
  if (cached) {
    const bytes = new Uint8Array(await cached.arrayBuffer());
    return new Response(withClientId(bytes, clientId), {
      status: cached.status,
      headers: cached.headers,
    });
  }

  // Forward to upstream。10s 罩上游生命周期:无 signal 时上游挂死
  // handler 悬到平台强制超时,客户端只见连接断;超时/网络失败按
  // DoH 语义回 504/502(no-store),不穿透成全局 500 JSON
  let upstream: Response;
  try {
    upstream = await fetch(UPSTREAM_DOH_URL, {
      method: 'POST',
      headers: { 'Content-Type': DOH_CONTENT_TYPE, Accept: DOH_CONTENT_TYPE },
      body: normQuery,
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    const timedOut = /abort|timeout/i.test((e as Error).name + (e as Error).message);
    return new Response(timedOut ? 'Upstream DoH timeout' : 'Upstream DoH unreachable', {
      status: timedOut ? 504 : 502,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  // RFC 8484 §4.2: any 2xx = valid DNS response (even SERVFAIL/NXDOMAIN)。
  // 非 2xx 是上游 HTTP 层错误(body 常为 HTML 错误页),不是 DNS wire:
  // 透传 dns-message Content-Type 会让客户端把 HTML 当 wire 解析;
  // 写缓存会把瞬时上游故障固化 30s(同 query 全部命中脏缓存)。
  if (!upstream.ok) {
    return new Response(`Upstream DoH error: ${upstream.status}`, {
      status: upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  const responseBytes = new Uint8Array(await upstream.arrayBuffer());
  // 缓存存 ID=0 规范形态(与 normQuery 键对齐);回给客户端时回显其 ID
  const normResponse = withClientId(responseBytes, 0);

  // Cache result（真实 ctx —— {} 冒充会在 cache.put 的 waitUntil 上炸 1101）
  await putCachedResponse(ctx, normQuery, normResponse);

  return new Response(withClientId(responseBytes, clientId), {
    status: upstream.status,
    headers: { 'Content-Type': DOH_CONTENT_TYPE },
  });
}

/** 复制 wire 并写入指定 message ID(前 2 字节);短包原样返回 */
function withClientId(bytes: Uint8Array, id: number): Uint8Array {
  if (bytes.length < 2) return bytes;
  const out = new Uint8Array(bytes);
  out[0] = (id >> 8) & 0xff;
  out[1] = id & 0xff;
  return out;
}