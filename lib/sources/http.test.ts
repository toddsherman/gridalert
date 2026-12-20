import assert from 'node:assert/strict';
import dns from 'node:dns';
import http from 'node:http';
import zlib from 'node:zlib';
import { afterEach, describe, it } from 'node:test';
import { parseCoopReport, parsePmtilesMetadata } from './coop.ts';
import { FetchError, getJson, getText, isPublicIp, isPublicUrl, publicFetch, readBody, requireCount, resolvePublicIps, safeUrl, ShapeError, toCount } from './http.ts';

describe('toCount', () => {
  it('reads every way feeds publish a count', () => {
    for (const [value, count] of [[12, 12], ['1,204', 1204], [{ val: 12 }, 12], ['<5', 5], ['< 5', 5], ['0', 0], [12.6, 13], ['12.6', 13], [-3, 0]] as const) assert.equal(toCount(value), count);
  });

  it('treats text with no digits, and nothing at all, as nobody out', () => {
    for (const value of ['N/A', '-', '', null, undefined, {}]) assert.equal(toCount(value), 0);
  });

  it('refuses to guess at anything else, which used to read as a wrong number', () => {
    for (const value of ['2026-11-01', '12.5%', '10-50', '1.2K', '1 204', 'about 40']) assert.throws(() => toCount(value), ShapeError, String(value));
  });
});

describe('requireCount', () => {
  it('passes a real zero', () => {
    assert.equal(requireCount(0, 'x'), 0);
    assert.equal(requireCount({ val: 0 }, 'x'), 0);
  });

  it('throws when the field has gone, which must not read as nobody out', () => {
    for (const value of [undefined, null, {}]) assert.throws(() => requireCount(value, 'total'), /total is missing/);
  });
});

describe('readBody', () => {
  it('stops at the limit without reading the rest', async () => {
    let pulled = 0;
    const endless = new ReadableStream({ pull(c) { pulled++; c.enqueue(new Uint8Array(1024)); } });
    await assert.rejects(readBody(new Response(endless), 4096), FetchError);
    assert.ok(pulled < 10);
  });

  it('counts what a gzip bomb opens up to, not what it weighs', async () => {
    const realFetch = globalThis.fetch;
    const bomb = zlib.gzipSync(Buffer.alloc(40 * 1024 * 1024));
    assert.ok(bomb.length < 100_000);
    const server = (await import('node:http')).createServer((_, res) => {
      res.writeHead(200, { 'content-encoding': 'gzip' });
      res.end(bomb);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    await assert.rejects(getText(`http://127.0.0.1:${port}/`), /Response passed/);
    await new Promise((resolve) => server.close(resolve));
    globalThis.fetch = realFetch;
  });
});

describe('reading a body', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('copes with a BOM', async () => {
    globalThis.fetch = (async () => new Response('﻿{"a":1}')) as unknown as typeof fetch;
    assert.deepEqual(await getJson('https://x.test/'), { a: 1 });
  });
});

describe('safeUrl', () => {
  it('passes public web addresses', () => {
    for (const url of ['https://apnews.com/article/x', 'http://www.wwltv.com/a?b=c']) assert.ok(safeUrl(url));
  });

  it('refuses anything else, however it is written', () => {
    for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', 'http://localhost/', 'http://localhost./', 'http://127.0.0.1/', 'http://0x7f.1/', 'http://2130706433/', 'http://169.254.169.254/latest', 'http://169.254.169.254./', 'http://[::1]/', 'http://metadata.google.internal/', 'http://metadata.google.internal./', 'http://router.local/', 'http://router.local./', 'http://intranet/', 'http://intranet./', 'https://user:pw@example.com/', 'not a url', '']) assert.equal(safeUrl(url), null, url);
  });
});

describe('co-op pages built to stall the parser', () => {
  it('stays fast on a page of unclosed tags', () => {
    const started = Date.now();
    parseCoopReport(`<dl>${'<dt>'.repeat(300_000)}${'<li>'.repeat(300_000)}${'<'.repeat(1_000_000)}`);
    assert.ok(Date.now() - started < 2_000);
  });

  it('still reads a normal one', () => {
    const { customersOut, areas } = parseCoopReport('<dl><dt>Blue Ridge</dt><dd><ul><li>Yancey (NC): 2</li><li>Mitchell (NC): 1,204</li></ul></dd></dl>');
    assert.equal(customersOut, 1206);
    assert.equal(areas?.[1].name, 'Mitchell');
  });

  it('refuses a map archive that opens up past the limit', () => {
    const header = Buffer.alloc(127);
    header.write('PMTiles', 0, 'ascii');
    const bomb = zlib.gzipSync(Buffer.alloc(40 * 1024 * 1024));
    header.writeBigUInt64LE(127n, 24);
    header.writeBigUInt64LE(BigInt(bomb.length), 32);
    header[97] = 2;
    assert.throws(() => parsePmtilesMetadata(Buffer.concat([header, bomb])));
  });
});

describe('isPublicIp', () => {
  it('accepts globally routable IPv4 and IPv6 addresses', () => {
    for (const ip of ['1.1.1.1', '8.8.8.8', '93.184.216.34', '100.63.255.255', '100.128.0.0', '172.15.255.255', '172.32.0.1', '192.167.1.1', '2606:2800:220:1:248:1893:25c8:1946', '2001:4860:4860::8888', '::ffff:93.184.216.34', '::ffff:5db8:d822']) {
      assert.equal(isPublicIp(ip), true, ip);
    }
  });

  it('rejects non-public IPv4, IPv6, IPv4-mapped IPv6, and unparseable values', () => {
    for (const ip of [
      '0.0.0.0',
      '0.1.2.3',
      '10.0.0.1',
      '100.64.0.1',
      '100.127.255.254',
      '127.0.0.1',
      '127.255.255.254',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.254',
      '192.0.0.1',
      '192.168.1.1',
      '198.18.0.1',
      '224.0.0.1',
      '240.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      'fc00::1',
      'fd12:3456:789a::1',
      'fe80::1',
      'fe80::1%lo0',
      'ff02::1',
      '::127.0.0.1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '0:0:0:0:0:ffff:7f00:0001',
      '::ffff:10.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:192.168.1.1',
      '',
      'not-an-ip',
      '999.0.0.1',
      'example.com',
    ]) {
      assert.equal(isPublicIp(ip), false, ip);
    }
  });
});

describe('resolvePublicIps and isPublicUrl', () => {
  const realLookup = dns.promises.lookup;
  afterEach(() => {
    dns.promises.lookup = realLookup;
  });

  it('rejects multi-record DNS responses if any address is non-public', async () => {
    dns.promises.lookup = (async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.1', family: 4 },
    ]) as unknown as typeof dns.promises.lookup;
    await assert.rejects(resolvePublicIps('mixed.example.test'), FetchError);
    assert.equal(await isPublicUrl('https://mixed.example.test/hook'), null);
  });

  it('fails closed on empty DNS results and DNS errors', async () => {
    dns.promises.lookup = (async () => []) as unknown as typeof dns.promises.lookup;
    await assert.rejects(resolvePublicIps('empty.example.test'), FetchError);
    assert.equal(await isPublicUrl('https://empty.example.test/hook'), null);

    dns.promises.lookup = (async () => {
      throw new Error('ENOTFOUND');
    }) as unknown as typeof dns.promises.lookup;
    await assert.rejects(resolvePublicIps('missing.example.test'), /ENOTFOUND/);
    assert.equal(await isPublicUrl('https://missing.example.test/hook'), null);
  });

  it('accepts hostnames whose DNS records are all public', async () => {
    dns.promises.lookup = (async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ]) as unknown as typeof dns.promises.lookup;
    const ips = await resolvePublicIps('public.example.test');
    assert.equal(ips.length, 2);
    assert.equal(await isPublicUrl('https://public.example.test/hook'), 'https://public.example.test/hook');
  });
});

describe('publicFetch', () => {
  const realLookup = dns.promises.lookup;
  const realFetch = globalThis.fetch;
  afterEach(() => {
    dns.promises.lookup = realLookup;
    globalThis.fetch = realFetch;
  });

  it('blocks DNS resolving to loopback or private IPs before opening any TCP connection', async () => {
    let hits = 0;
    const server = http.createServer((_, res) => {
      hits++;
      res.writeHead(200);
      res.end('internal-secret');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    try {
      for (const [address, family] of [
        ['127.0.0.1', 4],
        ['::1', 6],
        ['169.254.169.254', 4],
        ['10.0.0.1', 4],
        ['::ffff:127.0.0.1', 6],
      ] as const) {
        dns.promises.lookup = (async () => [{ address, family }]) as unknown as typeof dns.promises.lookup;
        await assert.rejects(publicFetch(`http://ssrf-test.example.test:${port}/secret`));
      }
      assert.equal(hits, 0);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('blocks redirect hops that resolve to loopback or private IPs', async () => {
    let internalHits = 0;
    const internal = http.createServer((_, res) => {
      internalHits++;
      res.writeHead(200);
      res.end('internal');
    });
    await new Promise<void>((resolve) => internal.listen(0, '127.0.0.1', resolve));
    const { port } = internal.address() as { port: number };
    try {
      dns.promises.lookup = (async (hostname: string) => {
        if (hostname === 'internal-hop.example.test') return [{ address: '127.0.0.1', family: 4 }];
        return [{ address: '93.184.216.34', family: 4 }];
      }) as unknown as typeof dns.promises.lookup;

      let firstCall = true;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        if (firstCall) {
          firstCall = false;
          return new Response(null, { status: 302, headers: { location: `http://internal-hop.example.test:${port}/admin` } });
        }
        return realFetch(url, init);
      }) as unknown as typeof fetch;

      await assert.rejects(publicFetch('https://public.example.test/start'));
      assert.equal(internalHits, 0);
    } finally {
      await new Promise((resolve) => internal.close(resolve));
    }
  });

  it('enforces maxRedirects and rejects redirects when maxRedirects is 0', async () => {
    const asked: string[] = [];
    globalThis.fetch = (async (url: string) => {
      asked.push(url);
      const n = Number(new URL(url).pathname.slice(1) || '0');
      return new Response(null, { status: 302, headers: { location: `https://public.example.test/${n + 1}` } });
    }) as unknown as typeof fetch;

    await assert.rejects(publicFetch('https://public.example.test/0', { maxRedirects: 0 }), /Redirects are not allowed/);
    assert.deepEqual(asked, ['https://public.example.test/0']);

    asked.length = 0;
    await assert.rejects(publicFetch('https://public.example.test/0', { maxRedirects: 2 }), /Too many redirects/);
    assert.equal(asked.length, 3);
  });

  it('strips authorization headers when following a cross-origin redirect', async () => {
    const seenAuth: Array<string | null> = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      seenAuth.push(h.get('authorization'));
      if (url.startsWith('https://a.example.test/')) {
        return new Response(null, { status: 302, headers: { location: 'https://b.example.test/final' } });
      }
      return new Response('ok');
    }) as unknown as typeof fetch;

    const res = await publicFetch('https://a.example.test/start', { headers: { authorization: 'Bearer secret' } });
    assert.equal(res.status, 200);
    assert.deepEqual(seenAuth, ['Bearer secret', null]);
  });
});
