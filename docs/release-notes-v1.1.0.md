# Tunnel-CFP v1.1.0

> First tagged release: DoH correctness, faithful subscription export, credential hygiene in the proxy paths, and an upstream timeout gate.

## What's in this line

- Cloudflare Worker gateway combining DNS-over-HTTPS, subscription conversion, a WebSocket bridge, and a web proxy with usage gating.
- Outbound header fingerprint hardening (Sec-Fetch recompute, capability gating, Referer hygiene) and a global error shell landed earlier in this line.

## Fixes in this release

- DoH: error pages are no longer cached; requests can no longer hang without a timeout; DNS ID=0 no longer breaks the cache key; MX/SRV/TXT records render presentation text; SOA/PTR/CAA are whitelisted; `/resolve` results are cached.
- Subscription export rebuilds share links from the node's real tls/reality/network parameters (plaintext nodes previously exported `security=tls` and failed the handshake); base64url payloads normalize; a failing vendor no longer takes down the batch.
- WS bridge: query strings survive, cookies are restored, and the usage-gate key never leaks to the origin.
- Web proxy: Referer credentials no longer leak; requests carrying `Authorization` never enter the shared cache (no cross-user bleed); oversized responses are marked pass-through; rescue keys no longer duplicate.
- Gateway: a 30 s response-header timeout gate bounds dead upstreams; long SSE streams are exempt.

## Verification

- Tests: vitest 245 pass + workers pool 110 pass; `tsc` 0 errors; `wrangler --dry-run` bundles cleanly. Every fix verified red-first.

---

# Tunnel-CFP v1.1.0

> 首个正式版本:DoH 正确性、订阅忠实还原、代理路径凭据卫生与上游超时闸。

## 本线能力

- Cloudflare Worker 网关,集成 DNS-over-HTTPS、订阅转换、WebSocket 桥与带用量闸的网页代理。
- 出站头指纹加固(Sec-Fetch 透传重算、能力门控、Referer 卫生)与全局错误兜底壳在本线早前落地。

## 本版修复

- DoH:错误页不再入缓存;请求不再无超时悬死;DNS ID=0 不再破坏缓存键;MX/SRV/TXT 呈现文本正确;SOA/PTR/CAA 进白名单;`/resolve` 结果入缓存。
- 订阅导出按节点真实 tls/reality/network 参数重建分享链接(明文节点此前导出 `security=tls` 握手必败);base64url 归一;单 vendor 故障不再拖垮整批。
- WS 桥:query 保留、cookie 还原、用量闸 key 不外泄到源站。
- 网页代理:Referer 凭证不再泄漏;带 `Authorization` 的请求绝不进共享缓存(杜绝跨用户串号);超限响应标记透传;救援 key 不再重复。
- 网关:30 秒响应头超时闸约束死上游;长 SSE 流不受限。

## 验证

- 测试:vitest 245 通过 + workers 池 110 通过;`tsc` 0 错误;`wrangler --dry-run` 打包正常。每项修复先红后绿。