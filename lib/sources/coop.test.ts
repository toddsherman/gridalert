import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import { parseCoopReport, parsePmtilesMetadata, readPmtiles } from './coop.ts';

const block = (name: string, rows: string) => `<dl class="outage_report"><dt><a href="http://x">${name}</a></dt><dd><span>Updated</span><p>2 member(s) affected.</p><ul>${rows}</ul></dd></dl>`;

it('reads co-ops and counties from the association report', () => {
  const html = block('French Broad EMC', '<li>Yancey (NC): 2</li><li>Mitchell (NC): 1</li>') + block('Big Co-op', '<li>Wake (NC): 1,204</li>');
  const r = parseCoopReport(html);
  assert.equal(r.customersOut, 1207);
  assert.deepEqual(r.areas?.[0], { state: 'NC', name: 'Yancey', kind: 'county', customersOut: 2 });
  assert.equal(r.areas?.[2].customersOut, 1204);
});

it('skips co-ops with their own feed so they are not counted twice', () => {
  const html = block('EnergyUnited', '<li>Alexander (NC): 50</li>') + block('Union Power Cooperative', '<li>Union (NC): 9</li>') + block('Roanoke Electric', '<li>Hertford (NC): 3</li>');
  const r = parseCoopReport(html, ['EnergyUnited', 'union power']);
  assert.equal(r.customersOut, 3);
  assert.equal(r.areas?.length, 1);
});

it('reads an empty report as zero', () => {
  assert.deepEqual(parseCoopReport(''), { customersOut: 0, areas: [] });
});

function archive(meta: object, compression: number, offset = 127) {
  const body = compression === 2 ? gzipSync(JSON.stringify(meta)) : Buffer.from(JSON.stringify(meta));
  const header = Buffer.alloc(127);
  header.write('PMTiles', 0, 'ascii');
  header.writeUInt8(3, 7);
  header.writeBigUInt64LE(BigInt(offset), 24);
  header.writeBigUInt64LE(BigInt(body.length), 32);
  header.writeUInt8(compression, 97);
  const pad = Buffer.alloc(Math.max(0, offset - 127));
  return Buffer.concat([header, pad, body]);
}

it('reads metadata from a PMTiles header, compressed or not', () => {
  const meta = { OverallData: { TotalCustomersImpacted: 412 } };
  assert.deepEqual(parsePmtilesMetadata(archive(meta, 2)), meta);
  assert.deepEqual(parsePmtilesMetadata(archive(meta, 1)), meta);
  assert.throws(() => parsePmtilesMetadata(Buffer.from('not an archive, certainly not one')), /not a PMTiles/);
  assert.throws(() => parsePmtilesMetadata(Buffer.from('PMTiles\x03short')), /127-byte header/);
});

describe('readPmtiles range reads', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const cfg = { url: 'https://x.test/outages.pmtiles', totalPath: 'OverallData.TotalCustomersImpacted', incidentsPath: 'OverallData.TotalOutages' };
  const meta = { OverallData: { TotalCustomersImpacted: 412, TotalOutages: 19 } };

  it('reads metadata from the initial 16 KB range without fetching the rest of the archive', async () => {
    const full = Buffer.concat([archive(meta, 2), Buffer.alloc(100_000)]);
    const ranges: Array<string | null> = [];
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const range = new Headers(init?.headers).get('range');
      ranges.push(range);
      const m = range?.match(/^bytes=(\d+)-(\d+)$/);
      if (m) return new Response(full.subarray(Number(m[1]), Number(m[2]) + 1), { status: 206 });
      return new Response(full, { status: 200 });
    }) as unknown as typeof fetch;

    const reading = await readPmtiles(cfg);
    assert.deepEqual(reading, { customersOut: 412, incidents: 19 });
    assert.deepEqual(ranges, ['bytes=0-16383']);
  });

  it('fetches the exact metadata slice when metadata sits past 16 KB', async () => {
    const full = archive(meta, 2, 20_000);
    const metaLength = full.length - 20_000;
    const ranges: Array<string | null> = [];
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const range = new Headers(init?.headers).get('range');
      ranges.push(range);
      const m = range?.match(/^bytes=(\d+)-(\d+)$/);
      if (m) return new Response(full.subarray(Number(m[1]), Number(m[2]) + 1), { status: 206 });
      return new Response(full, { status: 200 });
    }) as unknown as typeof fetch;

    const reading = await readPmtiles(cfg);
    assert.deepEqual(reading, { customersOut: 412, incidents: 19 });
    assert.deepEqual(ranges, ['bytes=0-16383', `bytes=20000-${20_000 + metaLength - 1}`]);
  });

  it('works when the server ignores Range and returns 200 with the full archive', async () => {
    const full = archive(meta, 1, 20_000);
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(full, { status: 200 });
    }) as unknown as typeof fetch;

    const reading = await readPmtiles(cfg);
    assert.deepEqual(reading, { customersOut: 412, incidents: 19 });
    assert.equal(calls, 1);
  });

  it('falls back to a full download if the server rejects Range requests', async () => {
    const full = archive(meta, 2);
    const ranges: Array<string | null> = [];
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const range = new Headers(init?.headers).get('range');
      ranges.push(range);
      if (range) return new Response('', { status: 416 });
      return new Response(full, { status: 200 });
    }) as unknown as typeof fetch;

    const reading = await readPmtiles(cfg);
    assert.deepEqual(reading, { customersOut: 412, incidents: 19 });
    assert.deepEqual(ranges, ['bytes=0-16383', null]);
  });
});
