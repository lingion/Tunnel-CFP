// src/proxy-web/handler.ts
// /proxy/<encoded target url> 完整 HTML/CSS 重写代理
// HTML → 属性/样式/shim 全量重写;CSS → body 内 url()/@import 重写;其他 → 透传
import { createRewriter } from './rewriter';
import { rewriteCssUrls, rewriteJsUrls, resolveToAbsolute } from './url-resolver';
import { validateTargetUrl, SecurityError } from './security';
import type { WebProxyContext } from './types';

export async function handleWebProxy(request: Request, waitUntil?: (p: Promise<any>) => void): Promise<Response> {
  const url = new URL(request.url);

  // path = /proxy/<encoded target url> (URI-encoded)
  const encoded = url.pathname.slice('/proxy/'.length);
  if (!encoded) {
    return new Response('Missing target URL after /proxy/', { status: 400 });
  }

  let target: string;
  try {
    target = decodeURIComponent(encoded);
  } catch {
    return new Response('Invalid URL encoding', { status: 400 });
  }
  // 浏览器对 form GET / shim 拼接后的请求,query 会挂在 cfp 请求上;合入目标。
  // key 参数是本代理的用量闸凭证,绝不能转发给目标站
  if (url.search) {
    const merged = new URLSearchParams(url.search);
    merged.delete('key');
    const flat = merged.toString();
    if (flat) target += (target.includes('?') ? '&' : '?') + flat;
  }

  try {
    validateTargetUrl(target);
  } catch (e) {
    if (e instanceof SecurityError) {
      return new Response(`Security error: ${e.message}`, {
        status: 400,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }
    throw e;
  }

  // 转发请求到目标:流式 body(duplex half,不缓冲)、超时、Cache API 旁路
  // caches 仅存在于 workers runtime;nodejs 测试环境降级为不缓存
  const hasCache = typeof caches !== 'undefined';
  const cache = hasCache ? caches.default : null;
  // 条件缓存:带 Cookie/Authorization 的请求按会话/身份个性化,一律 miss
  // (防跨用户串号 — Bearer 鉴权的 .js/.png 响应进共享 Cache 会把 A 的内容发给 B)
  const cacheable = hasCache && request.method === 'GET'
    && !request.headers.get('Cookie') && !request.headers.get('Authorization')
    && isCacheableAsset(target);
  // cachePut 阻塞响应 = 缓存类资源(图片/字体/视频)TTFB = 全量下载(审计 Critical);
  // 改 waitUntil 后台写,响应立即回流。nodejs 测试无 ctx 时退同步(测试断言依赖)
  const defer = waitUntil ?? ((p: Promise<any>) => { void p; });
  let cachedResponse: Response | undefined;
  if (cache && cacheable) {
    cachedResponse = await cache.match(request);
    if (cachedResponse) {
      const hit = new Response(cachedResponse.body, cachedResponse);
      hit.headers.set('X-Proxy-Cache', 'HIT');
      return hit;
    }
  }

  let targetRes: Response;
  try {
    targetRes = await fetch(target, {
      method: request.method,
      headers: sanitizeOutgoingHeaders(request.headers, target, request.method),
      body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
      // @ts-expect-error — workers types require manual duplex opt-in for streaming bodies
      duplex: 'half',
      // manual:跟随会丢 302 链上的 cookie 语义,且跨域 Location 会直连原站。
      // 由我们把 Location 重写成 /proxy/ 形态,浏览器自己跟
      redirect: 'manual',
      // 60s 罩整个 fetch 生命周期(headers+body)。30s 对慢速源站大文件会
      // 中途掐断 body;而 cleanResponseHeaders 已删 CL,截断不可检测(审计 F6)
      signal: AbortSignal.timeout(60_000),
    });
  } catch (e) {
    return errorPage(request, target, e as Error);
  }

  // 3xx → Location 重写交还浏览器(opaqueredirect 无 Location 时按透传)
  if (targetRes.status >= 300 && targetRes.status < 400) {
    return transformRedirect(targetRes, target);
  }

  const contentType = targetRes.headers.get('Content-Type') || '';
  // redirect: 'follow' 后,res.url 是最终 URL(可能和 target 不同,如 http→https / 302)
  const finalUrl = targetRes.url || target;

  // HTML → 全量重写
  if (contentType.includes('text/html')) {
    return transformHtml(targetRes, finalUrl);
  }

  // JS → 字符串字面量内的绝对 URL 重写(有界缓冲,防 128MB isolate 爆;
  // 无 Content-Length 时 chunked 常态,必须靠读流计数,不能信 !len 放行)
  if (isJsContentType(contentType)) {
    const { body, over } = await readBounded(targetRes, MAX_REWRITE_BYTES);
    if (over) {
      // 超限:重写不可行(流已 cancel,剩余字节不可达)。已读前缀原样透传,
      // 不丢弃成 502 — 大 bundle 整站脚本全废比截断更糟
      return truncatedPassThrough(targetRes, finalUrl, body);
    }
    return transformJsBody(targetRes, finalUrl, body, cache, cacheable ? request : null, defer);
  }

  // CSS → 重写 body 内的 url()/@import(同 JS:有界缓冲)
  if (contentType.includes('text/css')) {
    const { body, over } = await readBounded(targetRes, MAX_REWRITE_BYTES);
    if (over) {
      return truncatedPassThrough(targetRes, finalUrl, body);
    }
    const rewritten = rewriteCssUrls(body, cssCtx(finalUrl));
    const headers = cleanResponseHeaders(targetRes, new URL(finalUrl).host);
    const resp = new Response(rewritten, { status: targetRes.status, headers });
    if (cache && cacheable && targetRes.status === 200) {
      return cachePut(cache, request, resp, defer);
    }
    return resp;
  }

  // 其他资源(图片/字体/JS/JSON…)→ 透传
  const resp = passThrough(targetRes, new URL(finalUrl).host);
  if (cache && cacheable && targetRes.status === 200) {
    return cachePut(cache, request, resp, defer);
  }
  return resp;
}

/** 重写路径缓冲上限:V8 UTF-16 实占×2,128MB isolate 共享,5MB 字节上限合理 */
const MAX_REWRITE_BYTES = 5_000_000;

/**
 * 有界读 body:按字节计数,超过 cap 返回 over=true 并附已读前缀(流已 cancel)。
 * Content-Length 可缺失/可伪造 — 计数是唯一可信口径。
 */
async function readBounded(res: Response, cap: number): Promise<{ body: string; over: boolean }> {
  const reader = res.body?.getReader();
  if (!reader) return { body: '', over: false };
  const chunks: Uint8Array[] = [];
  let total = 0;
  let over = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > cap) {
      over = true;
      try { await reader.cancel(); } catch { /* already closed */ }
      break;
    }
    chunks.push(value);
  }
  const kept = chunks.reduce((n, c) => n + c.byteLength, 0);
  const buf = new Uint8Array(kept);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
  // stream:true 容忍末块在多字节字符中间截断(降级前缀场景)
  return { body: new TextDecoder().decode(buf, { stream: over }), over };
}

/**
 * 超限降级:上游流已 cancel,剩余字节不可达 — 已读前缀原样透传(不重写)。
 * 剥 Content-Length(长度已变),截断由连接关闭语义自然表达;
 * 比把 5MB 前缀丢成 502 文本可用得多(大 JS bundle 常见 >5MB)。
 */
function truncatedPassThrough(targetRes: Response, finalUrl: string, prefix: string): Response {
  const headers = cleanResponseHeaders(targetRes, new URL(finalUrl).host);
  headers.set('X-Proxy-Truncated', `1; cap=${MAX_REWRITE_BYTES}`);
  return new Response(prefix, { status: targetRes.status, headers });
}

function cssCtx(finalUrl: string): WebProxyContext {
  const u = new URL(finalUrl);
  return { currentOrigin: `${u.protocol}//${u.host}`, currentPath: u.pathname };
}

/** 可缓存判定:静态资源扩展名(HTML/JSON 不缓存 — 内容因会话/上下文而异) */
function isCacheableAsset(target: string, _hint?: string): boolean {
  try {
    const path = new URL(target).pathname;
    return /\.(css|js|mjs|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot|mp4|webm|mp3)$/i.test(path);
  } catch {
    return false;
  }
}

/**
 * 缓存写入:tee 一份进缓存,**后台写不阻塞响应**(await put 会让视频/字体
 * 的 TTFB = 全量下载时间,审计 Critical);另一份立即回流。
 * Set-Cookie 先剥(CF Cache 对带 Set-Cookie 的 put 静默拒绝,永远存不进去)。
 * request 引用 outside closure:tee 的 a 流消费发生在 waitUntil 窗口内。
 */
function cachePut(cache: Cache, request: Request, resp: Response, defer: (p: Promise<any>) => void): Response {
  if (!resp.body) return resp;
  const [a, b] = resp.body.tee();
  defer((async () => {
    try {
      const forCache = new Response(a, resp);
      forCache.headers.delete('Set-Cookie');
      // 代理是缓存唯一写者,由我们定策略:1h 边缘缓存
      if (!forCache.headers.has('Cache-Control')) {
        forCache.headers.set('Cache-Control', 'public, s-maxage=3600');
      }
      await cache.put(request, forCache);
    } catch {
      /* 缓存失败不影响主流程(a 流被弃,workers 无泄漏问题) */
    }
  })());
  return new Response(b, resp);
}

/** 优雅错误页:超时/DNS 失败/连接拒绝分语义 — 504 仅超时,DNS/拒连是 502(审计) */
function errorPage(request: Request, target: string, e: Error): Response {
  const timedOut = /abort|timeout/i.test(e.name + e.message);
  const status = timedOut ? 504 : 502;
  const reason = timedOut
    ? '60 秒内未收到响应,目标站可能不可达或过于缓慢。'
    : escapeHtml(e.message || '未知错误');
  const html = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>代理请求失败</title>
<style>body{font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:90vh;margin:0;background:#f6f7f9;color:#1f2328}
.card{max-width:520px;padding:40px;border-radius:12px;background:#fff;box-shadow:0 2px 12px rgba(0,0,0,.06)}
h1{font-size:20px;margin:0 0 12px}code{background:#f0f2f4;padding:2px 6px;border-radius:4px;font-size:13px;word-break:break-all}
p{color:#57606a;font-size:14px;line-height:1.6}</style></head>
<body><div class="card"><h1>${timedOut ? '目标站点响应超时' : '代理请求失败'}</h1>
<p>目标:<code>${escapeHtml(target)}</code></p>
<p>${reason}</p>
<p><a href="javascript:history.back()">← 返回上一页</a></p></div></body></html>`;
  // HEAD 不得有 body(RFC 9110 §9.3.2)
  const body = request.method === 'HEAD' ? null : html;
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string,
  );
}

async function transformHtml(targetRes: Response, finalUrl: string): Promise<Response> {
  const targetUrl = new URL(finalUrl);
  const ctx: WebProxyContext = {
    currentOrigin: `${targetUrl.protocol}//${targetUrl.host}`,
    currentPath: targetUrl.pathname,
  };

  const newHeaders = cleanResponseHeaders(targetRes, targetUrl.host);

  // 注入 shim 配置(目标站 origin+path),供运行时解析相对 URL
  const baseInject = new HTMLRewriter().on('head', {
    element(el: any) {
      el.prepend(
        `<script>window.__PROXY_BASE__ = ${JSON.stringify(ctx.currentOrigin + ctx.currentPath)};</script>`,
        { html: true },
      );
    },
  }).transform(targetRes);

  // rescue 用的 __proxy_last_host 改服务端 Set-Cookie(旧 JS document.cookie 写入
  // 无 HttpOnly,目标站 JS 可读可改 — 篡改成任意 host 就是 SSRF 跳板,审计 F3/F6)。
  // HttpOnly + Secure;rescue 侧仍按域名格式白名单校验(深度防御)
  const lastHost = targetUrl.hostname;
  if (!newHeaders.has('Set-Cookie')) {
    newHeaders.append(
      'Set-Cookie',
      `__proxy_last_host=${lastHost}; path=/; max-age=86400; SameSite=Lax; Secure; HttpOnly`,
    );
  }

  const rewriter = createRewriter(ctx);
  const transformed = rewriter.transform(baseInject);
  // no-transform:CF 边缘见此头会跳过自动 RUM beacon 注入(官方 FAQ 语义),
  // 否则注入的 cloudflareinsights 脚本外域直连 + 拖住 load 事件
  newHeaders.set('Cache-Control', 'no-transform');
  // HTMLRewriter.transform 不改变 body 长度无关性,但内容已变 → 必须不带 content-length
  return new Response(transformed.body, {
    status: targetRes.status,
    headers: newHeaders,
  });
}

/** 3xx 响应:重写 Location 为 /proxy/ 形态;无 Location 的按透传处理 */
function transformRedirect(targetRes: Response, target: string): Response {
  const loc = targetRes.headers.get('Location');
  const headers = cleanResponseHeaders(targetRes, new URL(target).host);
  if (loc) {
    const abs = resolveToAbsolute(loc, {
      currentOrigin: new URL(target).origin,
      currentPath: new URL(target).pathname,
    });
    headers.set('Location', `/proxy/${abs ?? loc}`);
  }
  return new Response(null, { status: targetRes.status, headers });
}

/** JS 内容判定:含常见 application/javascript 变体 */
function isJsContentType(ct: string): boolean {
  return /javascript|ecmascript|application\/jsx?\b/i.test(ct);
}

/** 重写 JS 文本中的字符串字面量 URL(body 已由 readBounded 有界读出) */
async function transformJsBody(
  targetRes: Response,
  finalUrl: string,
  js: string,
  cache: Cache | null,
  cacheKey: Request | null,
  defer: (p: Promise<any>) => void,
): Promise<Response> {
  const targetUrl = new URL(finalUrl);
  const ctx: WebProxyContext = {
    currentOrigin: `${targetUrl.protocol}//${targetUrl.host}`,
    currentPath: targetUrl.pathname,
  };
  const rewritten = rewriteJsUrls(js, ctx);
  const headers = cleanResponseHeaders(targetRes, targetUrl.host);
  const resp = new Response(rewritten, { status: targetRes.status, headers });
  if (cache && cacheKey && targetRes.status === 200) {
    return cachePut(cache, cacheKey, resp, defer);
  }
  return resp;
}

/** 读取并重写 CSS 文本(相对路径以 CSS 文件自身为基准) */
async function rewriteCssResponse(targetRes: Response, finalUrl: string): Promise<string> {
  const targetUrl = new URL(finalUrl);
  const ctx: WebProxyContext = {
    currentOrigin: `${targetUrl.protocol}//${targetUrl.host}`,
    currentPath: targetUrl.pathname,
  };
  const css = await targetRes.text();
  return rewriteCssUrls(css, ctx);
}

function passThrough(targetRes: Response, targetHost: string): Response {
  // 透传 = body 原样(仍压缩):保 CE/CL。CL 保留使客户端可校验截断 +
  // CF Cache match 才能对 Range 出 206(视频 seek,审计 F7)
  const headers = cleanResponseHeaders(targetRes, targetHost, /* stripEncoding */ false);
  return new Response(targetRes.body, { status: targetRes.status, headers });
}

/**
 * 响应头清洗:CSP/XFO/嵌入限制剥离 + cookie 命名空间隔离 + 长度头修正。
 * stripEncoding=true(CSS/JS/HTML 重写路径):body 已被 Workers 解压+我们重写,
 * content-encoding/content-length 必须剥,否则浏览器按压缩流解码必炸。
 */
function cleanResponseHeaders(targetRes: Response, targetHost: string, stripEncoding = true): Headers {
  const newHeaders = new Headers(targetRes.headers);
  if (stripEncoding) {
    newHeaders.delete('Content-Encoding');
  }
  newHeaders.set('Access-Control-Allow-Origin', '*');
  // 去掉目标站点的 CSP/X-Frame-Options,否则代理页面被自身规则锁住
  newHeaders.delete('Content-Security-Policy');
  newHeaders.delete('Content-Security-Policy-Report-Only');
  newHeaders.delete('X-Frame-Options');
  // 跨域隔离头会让浏览器把代理页当跨源隔离文档处理,剥掉
  newHeaders.delete('Cross-Origin-Opener-Policy');
  newHeaders.delete('Cross-Origin-Embedder-Policy');
  newHeaders.delete('Cross-Origin-Resource-Policy');
  // HSTS/上报类策略头 pin 到 cfp 域=慢性污染+外呼泄漏,全部剥掉
  newHeaders.delete('Strict-Transport-Security');
  newHeaders.delete('Alt-Svc');
  newHeaders.delete('Alt-Used');
  newHeaders.delete('Report-To');
  newHeaders.delete('NEL');
  newHeaders.delete('Reporting-Endpoints');
  // 重写路径:内容长度必变,CL 必删。透传路径(stripEncoding=false,body 原样)
  // CL 有效 — 保留它:客户端可校验截断 + Cache Range 匹配出 206(视频 seek)
  if (stripEncoding) {
    newHeaders.delete('Content-Length');
  }
  isolateCookies(newHeaders, targetHost);
  return newHeaders;
}

/**
 * Cookie 隔离:多个目标站的 Set-Cookie 都打到 cfp 域名会互相覆盖,
 * 且 A 站的 cookie 会被 B 站请求带走(跨站泄漏)。
 * 命名 = __pw<hash(host)>_<name>:同名不同站不冲突;还原时只取匹配当前目标站的。
 */
const COOKIE_PREFIX = '__pw';
const COOKIE_HOSTLEN = 8;

/** 目标 host 的 cookie 命名空间 tag(WS 桥还原同源 cookie 复用此口径) */
export function hostTag(host: string): string {
  // 非加密哈希即可(只用于命名空间区分,不是安全边界)
  let h = 0;
  for (let i = 0; i < host.length; i++) {
    h = (h * 31 + host.charCodeAt(i)) | 0;
  }
  return (h >>> 0).toString(36).padStart(COOKIE_HOSTLEN, '0').slice(0, COOKIE_HOSTLEN);
}

/** 从代理域 Cookie 头还原当前目标站的 cookie(还原口径与 HTTP 代理一致:
 *  __Host- 前缀先判,其他站的 cookie 丢弃防跨站携带)。无匹配返回空串。 */
export function restoreTargetCookies(cookieHeader: string, targetHost: string): string {
  const tag = hostTag(targetHost);
  const wantPrefix = `${COOKIE_PREFIX}${tag}_`;
  const wantHostPrefix = `${COOKIE_PREFIX}h${tag}_`;
  const parts = cookieHeader.split(/;\s*/).filter(Boolean);
  const restored = parts
    .map((p) => {
      const eq = p.indexOf('=');
      const name = eq > 0 ? p.slice(0, eq).trim() : p;
      if (name.startsWith(wantHostPrefix)) {
        return `__Host-${name.slice(wantHostPrefix.length)}${p.slice(eq)}`;
      }
      if (name.startsWith(wantPrefix)) {
        return `${name.slice(wantPrefix.length)}${p.slice(eq)}`;
      }
      return null;
    })
    .filter((x): x is string => x !== null);
  return restored.join('; ');
}

function isolateCookies(headers: Headers, targetHost: string): void {
  // Workers Headers 支持 getSetCookie (多值 cookie);旧类型没标,走 any 取
  const h = headers as any;
  const setCookies: string[] = typeof h.getSetCookie === 'function' ? h.getSetCookie() : [];
  if (setCookies.length === 0) return;
  const tag = hostTag(targetHost);
  headers.delete('Set-Cookie');
  for (const sc of setCookies) {
    const eq = sc.indexOf('=');
    if (eq <= 0) continue;
    const name = sc.slice(0, eq).trim();
    const rest = sc.slice(eq + 1);
    // 剥 Domain(不匹配 cfp 域会被浏览器整条拒收)与 Path(cfp 域上不存在
    // 目标站路径,Path 限定会导致 cookie 永不回发);__Host- 前缀随原名剥除
    const attrs = rest.split(';').filter((a) => {
      const t = a.trim().toLowerCase();
      return !t.startsWith('domain=') && !t.startsWith('path=');
    });
    const isHostPrefix = /^__Host-/i.test(name);
    const body = isHostPrefix ? name.slice(7) : name;
    headers.append('Set-Cookie', `${COOKIE_PREFIX}${isHostPrefix ? 'h' : ''}${tag}_${body}=${attrs.join(';')}`);
  }
}

function unisolateCookies(headers: Headers, targetHost: string): Headers {
  const tag = hostTag(targetHost);
  const wantPrefix = `${COOKIE_PREFIX}${tag}_`;
  const out = new Headers();
  for (const [k, v] of headers.entries()) {
    const lower = k.toLowerCase();
    if (lower === 'cookie') {
      // 只还原当前目标站的 cookie;其他站的直接丢弃(防跨站携带)
      // __Host- 前缀先判(更长):tag 自身以 'h' 开头时 `__pw<tag>_` 是
      // `__pwh<tag>_` 的前缀,先判普通前缀会吞掉 host 类 cookie(还原成错名)
      const wantHostPrefix = `${COOKIE_PREFIX}h${tag}_`;
      const parts = v.split(/;\s*/).filter(Boolean);
      const restored = parts
        .map((p) => {
          const eq = p.indexOf('=');
          const name = eq > 0 ? p.slice(0, eq).trim() : p;
          if (name.startsWith(wantHostPrefix)) {
            return `__Host-${name.slice(wantHostPrefix.length)}${p.slice(eq)}`;
          }
          if (name.startsWith(wantPrefix)) {
            return `${name.slice(wantPrefix.length)}${p.slice(eq)}`;
          }
          return null;
        })
        .filter((x): x is string => x !== null);
      if (restored.length > 0) out.set(k, restored.join('; '));
      continue;
    }
    out.set(k, v);
  }
  return out;
}

function sanitizeOutgoingHeaders(headers: Headers, target: string, method = 'GET'): Headers {
  const targetHost = new URL(target).host;
  const out = unisolateCookies(headers, targetHost);
  for (const [k, v] of Array.from(out.entries())) {
    const lower = k.toLowerCase();
    // 去掉代理相关头,避免跳回原站
    // 注意: sec-fetch-* 不删(2026-10-31 纯净度修复)——Sec-Fetch 是浏览器
    // forbidden headers,页面脚本伪造不了,入站值可信;全删反而制造
    // "带 sec-ch-ua 无 Fetch 元数据"的自动化工具教科书指纹(httpbingo 实测+sicuranext 判定逻辑)
    if (
      lower === 'host' ||
      lower.startsWith('cf-') ||
      lower.startsWith('x-forwarded-') ||
      lower === 'cdn-loop' ||
      lower === 'content-length' ||
      lower === 'accept-encoding'
    ) {
      out.delete(k);
      continue;
    }
  }
  // Referer/Origin 指向 cfp 会让部分站 CSRF 拒绝;改写成目标站语境
  const referer = out.get('referer');
  if (referer) {
    try {
      const r = new URL(referer);
      // Referer 是目标站页面经浏览器写入的,主流形态是
      // "https://cfp域/proxy/<完整url>"(url-resolver/shim 拼 href 不编码,浏览器
      // 序列化保持原样);工具手拼可能用全编码形态 "/proxy/https%3A%2F%2F..."。
      // 两形态都要识别,否则 Referer 留在 cfp 域 = 目标站眼里"跨站来源"+指纹不一致
      const rawPath = r.pathname;
      const decodedPath = (() => { try { return decodeURIComponent(r.pathname); } catch { return rawPath; } })();
      const mRaw = rawPath.match(/^\/proxy\/(https?):\/\/([^/?]+)(.*)$/i);
      const m = mRaw || decodedPath.match(/^\/proxy\/(https?):\/\/([^/?]+)(.*)$/i);
      if (m) {
        // query 别丢:Referer 带目标站 query 时(站内跳转场景) stripping 会让
        // 部分站 referer 校验/统计断链。
        // 但 cfp 侧凭证必须剥(2026-10-31 edge-cases 确认项):?key= 通道是
        // auth.ts 明文支持的,页面 URL 的 query 混着 cfp key 与目标站参数,
        // 原样回送 = 用量闸凭证进目标站 access log,违反 :25 自订的"key 绝不转发"不变量
        let ref = `${m[1]}://${m[2]}${dropKeyFromQuery(m[3] || '')}${dropKeyFromQuery(r.search)}`;
        // decodedPath 命中(rawPath 不中)时 m 段已 percent-decode,非 ASCII
        // 直接 set 会被 workerd 裸 UTF-8 写线上 wire(真机 echo 实测,违反 RFC 9110
        // 头值 ASCII 约束)——落头前重新转义,保留合法 %XX 不双重编码
        if (!mRaw) ref = reescapeHeaderUrl(ref);
        out.set('referer', ref);
      }
    } catch { /* 保原值 */ }
  }
  // Origin 映射为目标站 origin(目标站的 CORS/CSRF 校验需要看到它自己的域)
  try {
    const tOrigin = new URL(target).origin;
    const origin = out.get('origin');
    if (origin && origin !== tOrigin) out.set('origin', tOrigin);
  } catch { /* 保原值 */ }

  // —— 指纹一致性(2026-10-31 纯净度修复,见 test/workers-runtime/header-fingerprint.test.ts) ——
  const ua = out.get('user-agent') || '';
  const isBrowserUA = /Mozilla\/5\.0/.test(ua) && /(Chrome|Firefox|Safari|Edg)\//.test(ua);
  if (isBrowserUA) {
    // Sec-Fetch-Site 恒按改写后的 Referer 与 target 关系重算(2026-10-31 二期):
    // 入站值是"浏览器↔cfp"视角(代理页所有子资源恒 same-origin),与改写后的
    // 目标站 Referer/Origin 拼在一起是真实浏览器不可能产生的组合
    // (deploy-regression 确认项)。Dest/Mode 由资源类型决定,cfp 页与真实页
    // 一致,继续可信透传。
    out.set('Sec-Fetch-Site', siteFromReferer(out.get('referer'), new URL(target)));

    // Dest/Mode 补齐按内核能力门控(2026-10-31 deploy-regression 确认项):
    // Sec-Fetch 元数据 WebKit 16.4+/Chromium 80+/Firefox 90+ 才发;给从不发它的
    // 旧内核强补三元组,反而把原生干净指纹(UA 声称 Version/15,确实无头)推成矛盾态。
    // 门控只管缺值补齐——入站有值是事实,不否定。
    if (uaSendsFetchMetadata(ua)) {
      const meta = inferFetchMetadata(target, out, method);
      if (!out.has('sec-fetch-dest')) out.set('Sec-Fetch-Dest', meta.dest);
      if (!out.has('sec-fetch-mode')) out.set('Sec-Fetch-Mode', meta.mode);
    }

    // UA 声称 Chrome 大版本而 sec-ch-ua 数字对不上 → 以 UA 为准重写(消除版本矛盾)
    // 品牌白名单:只改 Chromium/Google Chrome/Microsoft Edge 等真实引擎品牌,
    // GREASE 占位品牌(Not_A Brand/Not(A:Brand 等,版本必≠主版本且随机序排列)
    // 原样保留 —— g 全局替换会把 GREASE 抬成主版本,产出真实浏览器从不发的品牌列表
    const ch = out.get('sec-ch-ua');
    const uaMajor = ua.match(/Chrome\/(\d+)/)?.[1];
    if (ch && uaMajor) {
      const REAL_BRAND_RE = /((?:"(?:Chromium|Google Chrome|Microsoft Edge)")\s*;\s*v=")(\d+)(")/g;
      const chMajor = ch.match(REAL_BRAND_RE)?.[0]
        ? ch.replace(REAL_BRAND_RE, (_m, p1, p2, p3) => p1 + uaMajor + p3)
        : null;
      if (chMajor && chMajor !== ch) out.set('Sec-CH-UA', chMajor);
    }
  }
  return out;
}

/** 按请求语境推断浏览器必发的 Sec-Fetch 三元组(仅缺值时使用) */
function inferFetchMetadata(
  target: string,
  headers: Headers,
  method: string,
): { dest: string; mode: string; site: string } {
  const t = new URL(target);
  const accept = (headers.get('accept') || '').toLowerCase();
  const referer = headers.get('referer');
  const ext = t.pathname.match(/\.([a-z0-9]+)(?:$|[?#])/i)?.[1]?.toLowerCase() ?? '';
  const isNavAccept = accept.includes('text/html') || accept.includes('application/xhtml');

  // 方法感知(2026-10-31 workflow 红队修复):
  // OPTIONS 预检在浏览器固定 empty/cors 且从不带导航语义;
  // 非 GET/HEAD 无 text/html Accept 按 XHR/API 调用处理,不得产生 navigate
  if (method === 'OPTIONS') {
    return { dest: 'empty', mode: 'cors', site: siteFromReferer(referer, t) };
  }

  let dest = 'document';
  if (method !== 'GET' && method !== 'HEAD' && !isNavAccept) dest = 'empty';
  else if (ext === 'css' || accept.includes('text/css')) dest = 'style';
  else if (ext === 'js' || ext === 'mjs') dest = 'script';
  else if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'ico'].includes(ext)) dest = 'image';
  else if (['woff', 'woff2', 'ttf', 'otf', 'eot'].includes(ext)) dest = 'font';
  else if (['mp4', 'webm', 'vtt'].includes(ext)) dest = 'video';
  else if (['mp3', 'ogg', 'wav'].includes(ext)) dest = 'audio';
  else if (accept === '*/*' || accept.includes('application/json') || (!referer && !isNavAccept)) dest = 'empty';

  // 经典 <script> 与样式/图片/字体/媒体走 no-cors;document 是 navigate;其余(empty/api)是 cors
  const mode =
    dest === 'document' ? 'navigate'
    : ['style', 'script', 'image', 'font', 'video', 'audio'].includes(dest) ? 'no-cors'
    : 'cors';

  return { dest, mode, site: siteFromReferer(referer, t) };
}

/** 剥掉 URL path+query 串里的 cfp 侧凭证参数(key/__proxy_key),其余 query 原样保留 */
function dropKeyFromQuery(s: string): string {
  const qi = s.indexOf('?');
  if (qi === -1) return s;
  const head = s.slice(0, qi);
  const kept = s
    .slice(qi + 1)
    .split('&')
    .filter((kv) => {
      // 畸形 % 序列(%zz)会让 decodeURIComponent 抛 URIError,外层 catch
      // "保原值" 就把含 ?key= 凭证的 cfp Referer 原样发给目标站(泄漏)。
      // 解码失败退回原始参数名小写比较,凭证剥离不可被畸形输入绕过。
      const rawName = kv.split('=')[0] ?? '';
      let name: string;
      try { name = decodeURIComponent(rawName); } catch { name = rawName; }
      name = name.toLowerCase();
      return name !== 'key' && name !== '__proxy_key';
    });
  return kept.length ? `${head}?${kept.join('&')}` : head;
}

/** 重新转义 URL 至纯 ASCII(头值约束):保护已合法的 %XX 不被双重编码,
 *  其余非 ASCII/空白/控制字符按 encodeURI 落百分号 */
function reescapeHeaderUrl(u: string): string {
  return u
    .split(/(%[0-9A-Fa-f]{2})/g)
    .map((seg) => (/^%[0-9A-Fa-f]{2}$/.test(seg) ? seg.toUpperCase() : encodeURI(seg).replace(/#/g, '%23')))
    .join('');
}

/** 内核能力门控:该 UA 声明的浏览器是否实际发送 Sec-Fetch 元数据。
 *  Chromium 80+ / Firefox 90+ / WebKit 16.4+;iOS 第三方浏览器(CriOS/FxiOS/
 *  EdgiOS)内核恒为 WKWebView 且版本与 UA 数字脱钩,微信 XWEB 信号不可靠,
 *  一律按不发送处理(deploy-regression 确认项:给从不发的旧内核补三元组,
 *  把原生干净指纹推成 UA↔能力矛盾态,比不补更可疑) */
function uaSendsFetchMetadata(ua: string): boolean {
  if (/MicroMessenger|WXBrowser/i.test(ua)) return false;
  if (/CriOS|FxiOS|EdgiOS/.test(ua)) return false;
  const ios = ua.match(/CPU (?:iPhone|iPad|iPod) OS (\d+)(?:_(\d+))?/);
  if (ios) {
    const maj = Number(ios[1]);
    const min = Number(ios[2] ?? 0);
    return maj > 16 || (maj === 16 && min >= 4);
  }
  const ver = ua.match(/Version\/(\d+)(?:\.(\d+))?/);
  const isPureWebKit = /AppleWebKit\//.test(ua) && !/Chrome\//.test(ua) && /Safari\/[\d.]+$/.test(ua) && !!ver;
  if (isPureWebKit) {
    const maj = Number(ver![1]);
    const min = Number(ver![2] ?? 0);
    return maj > 16 || (maj === 16 && min >= 4); // macOS Safari 16.4+
  }
  const chrome = ua.match(/(?:Chrome|Edg)\/(\d+)/);
  if (chrome) return Number(chrome[1]) >= 80;
  const ff = ua.match(/Firefox\/(\d+)/);
  if (ff) return Number(ff[1]) >= 90;
  return false;
}

/** site 值按 fetch 规范四态计算(2026-10-31 二期重写,旧实现只看 host 相等):
 *  same-origin = scheme+host+port 三元组全等(port 归一,host 尾点归一);
 *  same-site = registrable domain(eTLD+1 启发式)相等,与 scheme/port 无关;
 *  其余 cross-site;无 Referer(顶级导航)→ none */
function siteFromReferer(referer: string | null, t: URL): string {
  if (!referer) return 'none';
  let r: URL;
  try {
    r = new URL(referer);
  } catch {
    return 'cross-site';
  }
  const nh = (h: string) => h.toLowerCase().replace(/\.$/, '');
  const port = (u: URL) => u.port || (u.protocol === 'https:' ? '443' : u.protocol === 'http:' ? '80' : '');
  if (r.protocol === t.protocol && nh(r.hostname) === nh(t.hostname) && port(r) === port(t)) {
    return 'same-origin';
  }
  const reg = (h: string) => {
    const p = nh(h).split('.');
    if (p.length <= 2) return p.join('.');
    // 粗启发式:co/com/net/org/gov/edu/ac 作倒数第二段时(如 foo.co.uk)取三段;
    // 完整 PSL 不现实(体积与更新),误判只会把 same-site 降为 cross-site,保守可接受
    const TWO_LEVEL = ['co', 'com', 'net', 'org', 'gov', 'edu', 'ac'];
    return TWO_LEVEL.includes(p[p.length - 2]!) ? p.slice(-3).join('.') : p.slice(-2).join('.');
  };
  return reg(r.hostname) === reg(t.hostname) ? 'same-site' : 'cross-site';
}
