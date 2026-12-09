import { gunzipSync } from 'node:zlib';
import { FetchError, getBytes, getJson, getPath, getRange, MAX_RESPONSE_BYTES, toCount } from './http.ts';
import type { AreaReading, CoopReportConfig, PmtilesConfig, Reading } from './types.ts';

const strip = (html: string) => html.replace(/<[^<>]*>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

/** The first <dt>'s text. Plain searches, since a page full of unclosed tags would stall a lazy pattern. */
function heading(block: string): string {
  const open = block.search(/<dt>/i);
  const close = block.search(/<\/dt>/i);
  return open >= 0 && close > open ? block.slice(open + 4, close) : '';
}

/**
 * Parse a statewide co-op association's report: one <dl> per co-op, listing
 * affected counties as <li>Yancey (NC): 2</li>. Co-ops with their own direct feed
 * are excluded so they aren't counted twice.
 */
export function parseCoopReport(html: string, exclude: string[] = []): Reading {
  const skip = exclude.map((name) => name.toLowerCase());
  const areas: AreaReading[] = [];
  let customersOut = 0;
  for (const block of html.split(/<dl\b/i).slice(1)) {
    const name = strip(heading(block)).toLowerCase();
    if (skip.some((s) => name.includes(s))) continue;
    for (const part of block.split(/<\/li>/i).slice(0, -1)) {
      const open = part.search(/<li>/i);
      const row = open < 0 ? null : strip(part.slice(open + 4)).match(/^(.+?)\s*\(([A-Z]{2})\)\s*:\s*([\d,]+)/);
      if (!row) continue;
      const out = toCount(row[3]);
      customersOut += out;
      areas.push({ state: row[2], name: row[1], kind: 'county', customersOut: out });
    }
  }
  return { customersOut, areas };
}

export async function readCoopReport(cfg: CoopReportConfig): Promise<Reading> {
  const doc = await getJson<{ DetailsByCoopAlpha?: string }>(cfg.url, {
    body: 'view=details',
    headers: { 'x-requested-with': 'XMLHttpRequest', 'content-type': 'application/x-www-form-urlencoded' },
  });
  if (typeof doc?.DetailsByCoopAlpha !== 'string') throw new Error('co-op report has no DetailsByCoopAlpha');
  return parseCoopReport(doc.DetailsByCoopAlpha, cfg.exclude);
}

const PMTILES_HEADER_BYTES = 127;
/** Covers the 127-byte header plus metadata at the front of typical archives without downloading tiles. */
const PMTILES_INITIAL_BYTES = 16_384;

function parsePmtilesHeader(buf: Buffer): { offset: number; length: number; compression: number } {
  if (buf.length < 7 || buf.subarray(0, 7).toString('ascii') !== 'PMTiles') throw new Error('not a PMTiles archive');
  if (buf.length < PMTILES_HEADER_BYTES) throw new Error('PMTiles archive is shorter than a 127-byte header');
  const offset = Number(buf.readBigUInt64LE(24));
  const length = Number(buf.readBigUInt64LE(32));
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < PMTILES_HEADER_BYTES) {
    throw new Error('PMTiles archive has an invalid metadata range');
  }
  return { offset, length, compression: buf[97] };
}

function decodePmtilesMetadata(slice: Buffer, compression: number): unknown {
  return JSON.parse((compression === 2 ? gunzipSync(slice, { maxOutputLength: MAX_RESPONSE_BYTES }) : slice).toString('utf8'));
}

/** Read JSON metadata from a PMTiles v3 archive's header. Tile data isn't decoded. */
export function parsePmtilesMetadata(archive: Buffer): unknown {
  const { offset, length, compression } = parsePmtilesHeader(archive);
  if (offset + length > archive.length) throw new Error('PMTiles metadata extends past end of archive');
  return decodePmtilesMetadata(archive.subarray(offset, offset + length), compression);
}

const isRangeFallback = (err: unknown) => err instanceof FetchError && (err.status === 400 || err.status === 416 || err.status === 501);

async function fetchPmtilesMetadata(url: string): Promise<unknown> {
  let first: { status: number; body: Buffer };
  try {
    first = await getRange(url, 0, PMTILES_INITIAL_BYTES - 1);
  } catch (err) {
    if (isRangeFallback(err)) return parsePmtilesMetadata(await getBytes(url));
    throw err;
  }
  const { offset, length, compression } = parsePmtilesHeader(first.body);
  if (length === 0) throw new Error('PMTiles archive has no metadata');
  if (length > MAX_RESPONSE_BYTES) throw new FetchError(`Response passed ${MAX_RESPONSE_BYTES} bytes`);
  if (offset + length <= first.body.length) {
    return decodePmtilesMetadata(first.body.subarray(offset, offset + length), compression);
  }
  if (first.status !== 206) throw new Error('PMTiles metadata extends past end of archive');
  try {
    const slice = await getRange(url, offset, offset + length - 1);
    if (slice.status === 206 && slice.body.length === length) return decodePmtilesMetadata(slice.body, compression);
    if (slice.status === 200) return parsePmtilesMetadata(slice.body);
  } catch (err) {
    if (!isRangeFallback(err)) throw err;
  }
  return parsePmtilesMetadata(await getBytes(url));
}

export async function readPmtiles(cfg: PmtilesConfig): Promise<Reading> {
  const meta = await fetchPmtilesMetadata(cfg.url);
  const total = getPath(meta, cfg.totalPath);
  if (total === undefined) throw new Error(`totalPath "${cfg.totalPath}" missing`);
  return { customersOut: toCount(total), incidents: cfg.incidentsPath ? toCount(getPath(meta, cfg.incidentsPath)) : undefined };
}
