// test/doh/json-api-types.test.ts
// /resolve 查询类型完备性:渲染层(rdataToText/RR_TYPE_NUM)已支持
// SOA/PTR/CAA/SVCB/HTTPS,但 SUPPORTED_TYPES 白名单没放行 — 事实标准
// (Cloudflare 1.1.1.1 / Google 8.8.8.8)对这些类型均正常应答,本服务
// 却回 400 unsupported,消费方(DNS 诊断/HTTPS RR 探测/CAA 审计)判废。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { encode } from 'dns-packet';
import { handleJsonApi } from '../../src/doh/json-api';

beforeEach(() => {
  vi.unstubAllGlobals();
});

function stubUpstream(packet: Uint8Array) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(packet, { status: 200 })));
}

function req(name: string, type: string): Request {
  return new Request(`https://w.test/resolve?name=${name}&type=${type}`);
}

describe('/resolve accepts the full presentation-supported type set', () => {
  it('SOA query answers with 7-field presentation text', async () => {
    stubUpstream(encode({
      id: 0, type: 'response', flags: 0x8180,
      questions: [{ type: 'SOA', name: 'example.com', class: 'IN' }],
      answers: [{
        type: 'SOA', name: 'example.com', class: 'IN', ttl: 300,
        data: { mname: 'ns1.example.com', rname: 'admin.example.com', serial: 2026121201, refresh: 7200, retry: 3600, expire: 1209600, minimum: 3600 },
      } as any],
    }));
    const res = await handleJsonApi(req('example.com', 'SOA'));
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.Answer[0].type).toBe(6);
    expect(body.Answer[0].data).toBe('ns1.example.com. admin.example.com. 2026121201 7200 3600 1209600 3600');
  });

  it('PTR query answers with dotted target name', async () => {
    stubUpstream(encode({
      id: 0, type: 'response', flags: 0x8180,
      questions: [{ type: 'PTR', name: '34.216.184.93.in-addr.arpa', class: 'IN' }],
      answers: [{
        type: 'PTR', name: '34.216.184.93.in-addr.arpa', class: 'IN', ttl: 300,
        data: 'one.one.one.one',
      } as any],
    }));
    const res = await handleJsonApi(req('34.216.184.93.in-addr.arpa', 'PTR'));
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.Answer[0].type).toBe(12);
    expect(body.Answer[0].data).toBe('one.one.one.one.');
  });

  it('CAA query answers with "flags tag \\"value\\"" presentation text', async () => {
    stubUpstream(encode({
      id: 0, type: 'response', flags: 0x8180,
      questions: [{ type: 'CAA', name: 'example.com', class: 'IN' }],
      answers: [{
        type: 'CAA', name: 'example.com', class: 'IN', ttl: 300,
        data: { flags: 0, tag: 'issue', value: 'letsencrypt.org' },
      } as any],
    }));
    const res = await handleJsonApi(req('example.com', 'CAA'));
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.Answer[0].type).toBe(257);
    expect(body.Answer[0].data).toBe('0 issue "letsencrypt.org"');
  });

  it('type name is case-insensitive (soa works like SOA)', async () => {
    stubUpstream(encode({
      id: 0, type: 'response', flags: 0x8180,
      questions: [{ type: 'SOA', name: 'example.com', class: 'IN' }],
      answers: [],
    }));
    const res = await handleJsonApi(req('example.com', 'soa'));
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.Status).toBe(0);
  });

  it('genuinely unknown type still rejected 400 (whitelist not removed)', async () => {
    const res = await handleJsonApi(req('example.com', 'BOGUS'));
    expect(res.status).toBe(400);
  });
});