// test/subscription/base64-padding.test.ts
// 订阅解析边界回归:base64 vless 列表长度非 4 倍数(无 padding)是常态
// (vendor 输出常去 padding)。normalizePayload 必须解码成功,否则整包
// 被当 Clash YAML 吞掉 → /sub/all 输出 0 节点(历史 39B 空壳同源缺陷)
import { describe, it, expect } from 'vitest';
import * as yaml from 'js-yaml';
import { mergeSubscriptionPayloads } from '../../src/subscription/merge';

// 构造单行列表,调 name 长度使 base64 输出带 padding / 无 padding 两种形态
function listOf(n: number, pad: boolean): string {
  const links = Array.from({ length: n }, (_, i) =>
    `vless://u@h${i}.example:443?encryption=none#n${i}`
  ).join('\n');
  const b64 = Buffer.from(links).toString('base64');
  return pad ? b64 : b64.replace(/=+$/, '');
}

function countProxies(out: string): number {
  const parsed = yaml.load(out) as { proxies?: unknown[] };
  return parsed.proxies?.length ?? 0;
}

describe('normalizePayload base64 padding boundary', () => {
  it('unpadded base64 whose decoded length % 4 == 1... (input len % 4 == 2) still parses', () => {
    // 找到使 b64 无 padding 且 len%4==2 的输入(解码需补 == )
    for (let n = 1; n <= 6; n++) {
      const raw = listOf(n, false);
      if (raw.length % 4 === 2) {
        expect(countProxies(mergeSubscriptionPayloads([raw]))).toBe(n);
        return;
      }
    }
    throw new Error('fixture did not produce len%4==2 case');
  });

  it('unpadded base64 with len % 4 == 3 (needs single =) still parses', () => {
    for (let n = 1; n <= 6; n++) {
      const raw = listOf(n, false);
      if (raw.length % 4 === 3) {
        expect(countProxies(mergeSubscriptionPayloads([raw]))).toBe(n);
        return;
      }
    }
    throw new Error('fixture did not produce len%4==3 case');
  });

  it('padded base64 keeps working (legacy behavior)', () => {
    for (let n = 1; n <= 4; n++) {
      const raw = listOf(n, true);
      expect(countProxies(mergeSubscriptionPayloads([raw]))).toBe(n);
    }
  });

  it('base64url alphabet (- and _) variant parses too', () => {
    // 构造解码后含 + / 对应字节的输入不现实(节点链接是 ASCII),
    // 直接验证 base64url 编码形态(把 +/ 换成 -_)可被接受
    const links = 'vless://u@h.example:443?encryption=none#n0';
    const b64url = Buffer.from(links).toString('base64url');
    expect(countProxies(mergeSubscriptionPayloads([b64url]))).toBe(1);
  });
});