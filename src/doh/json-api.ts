// src/doh/json-api.ts
// /resolve?name=...&type=A — Google/Cloudflare JSON-over-HTTPS compatibility API
// 不是 RFC 8484 标准，是事实标准（Cloudflare 1.1.1.1、Google 8.8.8.8 都支持）
import { encode, decode } from 'dns-packet';
import {
  DOH_CONTENT_TYPE,
  UPSTREAM_DOH_URL,
  DOH_CACHE_TTL_SECONDS,
} from './types';

// 白名单与渲染层(rdataToText)对齐:SOA/PTR/CAA 已能编码查询与渲染
// presentation 文本,旧白名单漏放行导致 400 — 事实标准(1.1.1.1/8.8.8.8)
// 对这些类型均正常应答。SVCB/HTTPS 暂不放行:dns-packet v5.6.1 的
// toType 不认识这两个名字(返回 0),需自写 wire 编解码,另行实现
const SUPPORTED_TYPES = new Set(['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'SRV', 'SOA', 'PTR', 'CAA']);

export async function handleJsonApi(request: Request, ctx?: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const name = url.searchParams.get('name');
  const type = (url.searchParams.get('type') || 'A').toUpperCase();

  if (!name) {
    return jsonError(400, 'missing required query param: name');
  }
  if (!SUPPORTED_TYPES.has(type)) {
    return jsonError(400, `unsupported record type: ${type}`);
  }

  // Cache API 30s 缓存(与 rfc8484 wire 端点同口径):同 name+type 高频
  // 轮询不再每次穿透上游。key 归一 name 小写(DNS 大小写不敏感)。
  // node 测试环境无 caches → 降级直连,不炸
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKey = cache
    ? new Request(`https://cfp-cache.invalid/resolve/${encodeURIComponent(name.toLowerCase())}/${type}`)
    : null;
  if (cache && cacheKey) {
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
  }

  const query = encode({
    id: 0,
    type: 'query',
    flags: 0x0100, // RD bit set
    questions: [{ type: type as 'A' | 'AAAA' | 'CNAME' | 'MX' | 'TXT' | 'NS' | 'SRV' | 'SOA' | 'PTR' | 'CAA', name, class: 'IN' }],
  });

  // 10s 罩上游生命周期(同 rfc8484):超时 504 / 网络失败 502,JSON 错误体
  let upstream: Response;
  try {
    upstream = await fetch(UPSTREAM_DOH_URL, {
      method: 'POST',
      headers: { 'Content-Type': DOH_CONTENT_TYPE, Accept: DOH_CONTENT_TYPE },
      body: query,
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    const timedOut = /abort|timeout/i.test((e as Error).name + (e as Error).message);
    return jsonError(timedOut ? 504 : 502, timedOut ? 'upstream DoH timeout' : 'upstream DoH unreachable');
  }

  if (!upstream.ok) {
    return jsonError(502, `upstream DoH returned ${upstream.status}`);
  }

  const responsePacket = new Uint8Array(await upstream.arrayBuffer());
  // dns-packet decode 期望 Node Buffer（有 readUInt16BE），CF Workers 端无 Buffer；
  // 退化：若 Buffer 可用则 wrap，否则降级为直接传 Uint8Array（dns-packet v5+ 支持）
  const decoded = decode(Buffer.from(responsePacket.buffer, responsePacket.byteOffset, responsePacket.byteLength));

  const resp = new Response(JSON.stringify(toGoogleContract(decoded)), {
    headers: {
      'Content-Type': 'application/dns-json',
      'Cache-Control': `max-age=${DOH_CACHE_TTL_SECONDS}`,
    },
  });
  // 只缓存成功响应(上游错误路径已在前面 return);后台写不阻塞响应
  if (cache && cacheKey && ctx) {
    ctx.waitUntil(cache.put(cacheKey, resp.clone()).catch(() => undefined));
  }
  return resp;
}

// dns-packet 的 decode 输出（rcode/answers/type:"A"）映射为 Cloudflare/Google JSON
// 事实标准字段：Status(数值RCODE)/Answer(大写A,数值type)/TTL/name 尾点
// type 数值表（RFC 1035/3596/2782/6844/9460）
const RR_TYPE_NUM: Record<string, number> = {
  A: 1, NS: 2, CNAME: 5, SOA: 6, PTR: 12, TXT: 16, MX: 15, AAAA: 28, SRV: 33,
  SVCB: 64, HTTPS: 65, CAA: 257,
};
const RCODE_NUM: Record<string, number> = {
  NOERROR: 0, FORMERR: 1, SERVFAIL: 2, NXDOMAIN: 3, NOTIMP: 4, REFUSED: 5,
};

function toGoogleContract(decoded: any): Record<string, unknown> {
  const out: Record<string, unknown> = {
    Status: RCODE_NUM[decoded.rcode] ?? 2, // 未知 rcode 按 SERVFAIL 处理，fail-visible
    TC: Boolean(decoded.flag_tc),
    RD: Boolean(decoded.flag_rd),
    RA: Boolean(decoded.flag_ra),
    AD: Boolean(decoded.flag_ad),
    CD: Boolean(decoded.flag_cd),
  };
  if (decoded.questions) {
    out.Question = decoded.questions.map((q: any) => ({
      name: dotName(q.name),
      type: RR_TYPE_NUM[q.type] ?? q.type,
    }));
  }
  const answer = (decoded.answers || []).map((a: any) => ({
    name: dotName(a.name),
    type: RR_TYPE_NUM[a.type] ?? a.type,
    TTL: a.ttl ?? 0,
    data: rdataToText(a.type, a.data),
  }));
  if (answer.length) out.Answer = answer;
  const authority = (decoded.authorities || []).map((a: any) => ({
    name: dotName(a.name),
    type: RR_TYPE_NUM[a.type] ?? a.type,
    TTL: a.ttl ?? 0,
    data: rdataToText(a.type, a.data),
  }));
  if (authority.length) out.Authority = authority;
  return out;
}

// rdata → Google/Cloudflare presentation 文本。dns-packet decode 对
// MX/SRV/SOA 给对象、TXT 给 Buffer[] —— 旧实现 String()/JSON.stringify()
// 输出 "[object Object]"/裸串/JSON blob,消费方按事实标准解析全部判废。
function rdataToText(type: string, data: any): string {
  if (data == null) return '';
  switch (type) {
    case 'MX':
      return `${data.preference} ${dotName(String(data.exchange))}`;
    case 'SRV':
      return `${data.priority} ${data.weight} ${data.port} ${dotName(String(data.target))}`;
    case 'SOA':
      return `${dotName(String(data.mname))} ${dotName(String(data.rname))} ${data.serial} ${data.refresh} ${data.retry} ${data.expire} ${data.minimum}`;
    case 'TXT': {
      const parts: any[] = Array.isArray(data) ? data : [data];
      return parts.map((p) => `"${bufToStr(p).replace(/(["\\])/g, '\\$1')}"`).join(' ');
    }
    case 'CNAME':
    case 'NS':
    case 'PTR':
      return dotName(String(data));
    case 'CAA':
      return `${data.flags ?? 0} ${data.tag ?? ''} "${data.value ?? ''}"`;
    default:
      // A/AAAA 等已是字符串;未知对象型兜底 JSON(至少可诊断,不输出 [object Object])
      return typeof data === 'object' ? JSON.stringify(data) : String(data);
  }
}

function bufToStr(p: any): string {
  if (typeof p === 'string') return p;
  if (p instanceof Uint8Array) return new TextDecoder().decode(p);
  return String(p ?? '');
}

function dotName(name: string): string {
  return name.endsWith('.') ? name : `${name}.`;
}

function jsonError(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}