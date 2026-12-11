// test/doh/json-api-records.test.ts
// /resolve JSON 契约回归:MX/SRV/TXT 的 data 字段必须是 Google/Cloudflare
// 事实标准的 presentation 文本。旧实现 String(a.data) 对 dns-packet 的
// 对象型 rdata(MX {preference,exchange} / SRV {priority,weight,port,target})
// 输出 "[object Object]",消费方(DoH 客户端/广告过滤/邮件诊断)全部判废。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { encode } from 'dns-packet';
import { handleJsonApi } from '../../src/doh/json-api';

function stubUpstream(packet: Uint8Array) {
  globalThis.fetch = vi.fn(async () => new Response(packet, { status: 200 })) as any;
}

beforeEach(() => {
  vi.unstubAllGlobals();
});

describe('/resolve MX/SRV/TXT presentation-format data', () => {
  it('MX data is "preference exchange." presentation text', async () => {
    stubUpstream(encode({
      id: 0, type: 'response', flags: 0x8180,
      questions: [{ type: 'MX', name: 'example.com', class: 'IN' }],
      answers: [{
        type: 'MX', name: 'example.com', class: 'IN', ttl: 300,
        data: { preference: 10, exchange: 'mail.example.com' },
      } as any],
    }));
    const res = await handleJsonApi(new Request('https://w.test/resolve?name=example.com&type=MX'));
    const body: any = await res.json();
    expect(body.Status).toBe(0);
    expect(body.Answer[0].type).toBe(15);
    expect(body.Answer[0].data).toBe('10 mail.example.com.');
  });

  it('SRV data is "priority weight port target." presentation text', async () => {
    stubUpstream(encode({
      id: 0, type: 'response', flags: 0x8180,
      questions: [{ type: 'SRV', name: '_sip._tcp.example.com', class: 'IN' }],
      answers: [{
        type: 'SRV', name: '_sip._tcp.example.com', class: 'IN', ttl: 300,
        data: { priority: 0, weight: 5, port: 5060, target: 'sip.example.com' },
      } as any],
    }));
    const res = await handleJsonApi(new Request('https://w.test/resolve?name=_sip._tcp.example.com&type=SRV'));
    const body: any = await res.json();
    expect(body.Answer[0].type).toBe(33);
    expect(body.Answer[0].data).toBe('0 5 5060 sip.example.com.');
  });

  it('TXT data is quoted string(s), escaped per presentation format', async () => {
    stubUpstream(encode({
      id: 0, type: 'response', flags: 0x8180,
      questions: [{ type: 'TXT', name: 'example.com', class: 'IN' }],
      answers: [{
        type: 'TXT', name: 'example.com', class: 'IN', ttl: 300,
        data: [Buffer.from('v=spf1 -all')],
      } as any],
    }));
    const res = await handleJsonApi(new Request('https://w.test/resolve?name=example.com&type=TXT'));
    const body: any = await res.json();
    expect(body.Answer[0].type).toBe(16);
    expect(body.Answer[0].data).toBe('"v=spf1 -all"');
  });

  it('multi-string TXT joins quoted segments with space', async () => {
    stubUpstream(encode({
      id: 0, type: 'response', flags: 0x8180,
      questions: [{ type: 'TXT', name: 'example.com', class: 'IN' }],
      answers: [{
        type: 'TXT', name: 'example.com', class: 'IN', ttl: 300,
        data: [Buffer.from('part one'), Buffer.from('part "two"')],
      } as any],
    }));
    const res = await handleJsonApi(new Request('https://w.test/resolve?name=example.com&type=TXT'));
    const body: any = await res.json();
    expect(body.Answer[0].data).toBe('"part one" "part \\"two\\""');
  });

  it('NS/CNAME data keeps trailing-dot domain text (regression guard)', async () => {
    stubUpstream(encode({
      id: 0, type: 'response', flags: 0x8180,
      questions: [{ type: 'CNAME', name: 'alias.example.com', class: 'IN' }],
      answers: [{
        type: 'CNAME', name: 'alias.example.com', class: 'IN', ttl: 300,
        data: 'real.example.com.',
      } as any],
    }));
    const res = await handleJsonApi(new Request('https://w.test/resolve?name=alias.example.com&type=CNAME'));
    const body: any = await res.json();
    expect(body.Answer[0].data).toBe('real.example.com.');
  });

  it('SOA in Authority section renders presentation text, not JSON blob', async () => {
    stubUpstream(encode({
      id: 0, type: 'response', flags: 0x8183,
      questions: [{ type: 'A', name: 'nx.example.com', class: 'IN' }],
      authorities: [{
        type: 'SOA', name: 'example.com', class: 'IN', ttl: 900,
        data: { mname: 'ns1.example.com', rname: 'admin.example.com', serial: 2024010101, refresh: 7200, retry: 3600, expire: 1209600, minimum: 3600 },
      } as any],
    }));
    const res = await handleJsonApi(new Request('https://w.test/resolve?name=nx.example.com&type=A'));
    const body: any = await res.json();
    expect(body.Status).toBe(3);
    expect(body.Authority[0].type).toBe(6);
    expect(body.Authority[0].data).toBe('ns1.example.com. admin.example.com. 2024010101 7200 3600 1209600 3600');
  });
});