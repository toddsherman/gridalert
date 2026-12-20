import dns, { type LookupAddress } from 'node:dns';
import net from 'node:net';
import { Agent } from 'undici';

const USER_AGENT = 'GridAlert/1.0 (public outage monitor; polite polling every 5 minutes)';
const TIMEOUT_MS = 15_000;
const DEFAULT_MAX_REDIRECTS = 3;
/** The largest real response is 0.6 MB, so this only ever stops a broken or hostile feed. */
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

export class FetchError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

/** The document came back but isn't what its parser knows, which would otherwise read as "nothing found". */
export class ShapeError extends Error {}

export function expectShape(ok: unknown, source: string): asserts ok {
  if (!ok) throw new ShapeError(`${source} has changed shape`);
}

/** Read a whole body, stopping at the limit. fetch has already unzipped it, so this counts the real size. */
export async function readBody(res: Response, limit = MAX_RESPONSE_BYTES): Promise<Buffer> {
  const reader = res.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new FetchError(`Response passed ${limit} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

async function request(url: string, init: { headers?: Record<string, string>; body?: string; timeoutMs?: number } = {}) {
  const res = await fetch(url, {
    method: init.body ? 'POST' : 'GET',
    body: init.body,
    headers: { 'user-agent': USER_AGENT, accept: 'application/json, text/plain, */*', ...init.headers },
    signal: AbortSignal.timeout(init.timeoutMs ?? TIMEOUT_MS),
    redirect: 'follow',
    cache: 'no-store',
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new FetchError(`HTTP ${res.status} from ${new URL(url).host}`, res.status);
  }
  return res;
}

// TextDecoder drops the BOM some feeds prepend.
const decoded = (body: Buffer) => new TextDecoder().decode(body);

export async function getJson<T = any>(url: string, init?: { headers?: Record<string, string>; body?: string }): Promise<T> {
  const text = decoded(await readBody(await request(url, init)));
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new FetchError(`Non-JSON response from ${new URL(url).host}: ${text.slice(0, 80)}`);
  }
}

export async function getText(url: string, init?: { headers?: Record<string, string>; timeoutMs?: number }): Promise<string> {
  return decoded(await readBody(await request(url, init)));
}

export async function getBytes(url: string, init?: { headers?: Record<string, string> }): Promise<Buffer> {
  return readBody(await request(url, init));
}

export async function getRange(url: string, start: number, end: number): Promise<{ status: number; body: Buffer }> {
  const res = await request(url, { headers: { range: `bytes=${start}-${end}` } });
  return { status: res.status, body: await readBody(res) };
}

export async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i]);
      }
    }),
  );
  return results;
}

/**
 * Coerce the many ways feeds publish a count: 12, "1,204", {val: 12}, "<5".
 * A masked "<5" counts as its bound so small outages aren't dropped to zero. Text with no
 * digits ("N/A") means nothing out. Anything else with digits in it ("2026-11-01", "12.5%",
 * "1.2K") isn't a count this can read, and guessing would invent a number.
 */
export function toCount(value: unknown): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new ShapeError(`Unreadable count: ${value}`);
    return Math.max(0, Math.round(value));
  }
  if (value == null) return 0;
  if (typeof value === 'object') return toCount((value as { val?: unknown }).val);
  const text = String(value).trim();
  if (!/\d/.test(text)) return 0;
  const match = text.match(/^<?\s*(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?$/);
  if (!match) throw new ShapeError(`Unreadable count: ${text.slice(0, 24)}`);
  return Math.round(Number(`${match[1].replaceAll(',', '')}${match[2] ?? ''}`));
}

/** A count that has to be there. A field that vanishes must not read as nobody out. */
export function requireCount(value: unknown, name: string): number {
  const inner = value !== null && typeof value === 'object' ? (value as { val?: unknown }).val : value;
  if (inner == null) throw new ShapeError(`${name} is missing`);
  return toCount(inner);
}

export function getPath(obj: unknown, path: string | undefined): any {
  if (!path) return obj;
  return path.split('.').reduce<any>((cur, key) => (cur == null ? undefined : cur[key]), obj);
}

const INTERNAL_NAME = /\.(?:local|localhost|internal|intranet|lan|home|corp)$/;

/**
 * The URL if it's safe to fetch or link to, for addresses that come from the outside world.
 * Only public web addresses pass: no other schemes, IP literals or internal names.
 */
export function safeUrl(text: string): string | null {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return null;
  // The URL parser has already turned hex and decimal forms into dotted ones.
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host.includes('.') || host.startsWith('[') || /^[\d.]+$/.test(host) || INTERNAL_NAME.test(host)) return null;
  return url.href;
}

function isPublicIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if (a < 0 || a > 255 || b < 0 || b > 255 || c < 0 || c > 255 || d < 0 || d > 255) return false;
  if (a === 0) return false; // 0.0.0.0/8
  if (a === 10) return false; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return false; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return false; // 169.254.0.0/16 (link-local / metadata)
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24 (IETF protocol)
  if (a === 192 && b === 168) return false; // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15 (benchmarking)
  if (a >= 224) return false; // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved/broadcast)
  return true;
}

function parseIpv6Groups(raw: string): number[] | null {
  if (raw.includes('%') || !net.isIPv6(raw)) return null;
  let ip = raw;
  if (ip.includes('.')) {
    const lastColon = ip.lastIndexOf(':');
    if (lastColon < 0) return null;
    const ipv4 = ip.slice(lastColon + 1);
    if (!net.isIPv4(ipv4)) return null;
    const [a, b, c, d] = ipv4.split('.').map(Number);
    ip = `${ip.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  let parts: string[];
  if (halves.length === 1) {
    parts = ip.split(':');
    if (parts.length !== 8) return null;
  } else {
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves[1] ? halves[1].split(':') : [];
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    parts = [...left, ...Array<string>(missing).fill('0'), ...right];
  }
  if (parts.length !== 8) return null;
  const groups: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/i.test(part)) return null;
    groups.push(parseInt(part, 16));
  }
  return groups;
}

/** Whether an IPv4 or IPv6 literal is globally routable (public). Fails closed on unparseable inputs. */
export function isPublicIp(raw: string): boolean {
  const ip = raw.trim().toLowerCase();
  if (net.isIPv4(ip)) {
    const [a, b, c, d] = ip.split('.').map(Number);
    return isPublicIpv4Octets(a, b, c, d);
  }
  if (net.isIPv6(ip)) {
    const w = parseIpv6Groups(ip);
    if (!w) return false;
    // ::, ::1, and deprecated IPv4-compatible ::/96
    if (w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0) return false;
    // IPv4-mapped IPv6 ::ffff:0:0/96
    if (w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0xffff) {
      return isPublicIpv4Octets(w[6] >> 8, w[6] & 0xff, w[7] >> 8, w[7] & 0xff);
    }
    // NAT64 well-known prefix 64:ff9b::/96
    if (w[0] === 0x0064 && w[1] === 0xff9b && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0) {
      return isPublicIpv4Octets(w[6] >> 8, w[6] & 0xff, w[7] >> 8, w[7] & 0xff);
    }
    if (w[0] === 0x0064 && w[1] === 0xff9b && w[2] === 0x0001) return false; // 64:ff9b:1::/48 local-use NAT64
    if (w[0] === 0x0100 && w[1] === 0 && w[2] === 0 && w[3] === 0) return false; // 100::/64 discard
    if ((w[0] & 0xfe00) === 0xfc00) return false; // fc00::/7 (unique local)
    if ((w[0] & 0xffc0) === 0xfe80) return false; // fe80::/10 (link-local)
    if ((w[0] & 0xffc0) === 0xfec0) return false; // fec0::/10 (deprecated site-local)
    if ((w[0] & 0xff00) === 0xff00) return false; // ff00::/8 (multicast)
    return true;
  }
  return false;
}

/** Resolve all DNS records for a hostname and fail closed unless every returned address is public. */
export async function resolvePublicIps(hostname: string): Promise<LookupAddress[]> {
  const literalFamily = net.isIP(hostname);
  if (literalFamily) {
    if (!isPublicIp(hostname)) throw new FetchError(`Blocked non-public address for ${hostname}`);
    return [{ address: hostname, family: literalFamily as 4 | 6 }];
  }
  const raw = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  const entries = Array.isArray(raw) ? raw : raw ? [raw] : [];
  if (entries.length === 0) throw new FetchError(`No DNS records for ${hostname}`);
  const verified: LookupAddress[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry.address !== 'string' || !isPublicIp(entry.address)) {
      throw new FetchError(`Blocked non-public address for ${hostname}`);
    }
    const family = entry.family === 4 || entry.family === 6 ? entry.family : net.isIP(entry.address);
    if (family !== 4 && family !== 6) {
      throw new FetchError(`Blocked invalid address family for ${hostname}`);
    }
    verified.push({ address: entry.address, family });
  }
  return verified;
}

/** Async version of safeUrl that also verifies DNS resolves exclusively to public IP addresses. */
export async function isPublicUrl(text: string): Promise<string | null> {
  const valid = safeUrl(text);
  if (!valid) return null;
  try {
    await resolvePublicIps(new URL(valid).hostname);
    return valid;
  } catch {
    return null;
  }
}

const publicDispatcher = new Agent({
  connect: {
    lookup(hostname, options, callback) {
      resolvePublicIps(hostname).then(
        (addresses) => {
          const family = typeof options === 'object' && options !== null ? options.family : typeof options === 'number' ? options : undefined;
          const all = typeof options === 'object' && options !== null && Boolean(options.all);
          const filtered = family === 4 || family === 6 ? addresses.filter((a) => a.family === family) : addresses;
          if (filtered.length === 0) {
            callback(new FetchError(`No matching public address for ${hostname}`), '', 0);
            return;
          }
          if (all) {
            (callback as (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void)(null, filtered);
          } else {
            callback(null, filtered[0].address, filtered[0].family);
          }
        },
        (err) => {
          callback(err instanceof Error ? err : new FetchError(String(err)), '', 0);
        },
      );
    },
  },
});

function stripSensitiveHeaders(headers: HeadersInit | undefined): HeadersInit | undefined {
  if (!headers) return headers;
  const next = new Headers(headers);
  next.delete('authorization');
  next.delete('cookie');
  return next;
}

export interface PublicFetchInit extends Omit<RequestInit, 'redirect'> {
  /** Maximum number of 3xx redirects to follow (0 rejects redirects). Defaults to 3. */
  maxRedirects?: number;
  /** Request timeout in milliseconds if no explicit signal is supplied. */
  timeoutMs?: number;
}

/**
 * Fetch an untrusted external URL while pinning the socket connection to DNS-validated public IPs
 * and validating every redirect hop against the same policy.
 */
export async function publicFetch(url: string, init: PublicFetchInit = {}): Promise<Response> {
  const { maxRedirects = DEFAULT_MAX_REDIRECTS, timeoutMs, headers: initialHeaders, ...rest } = init;
  let next = safeUrl(url);
  if (!next) throw new FetchError('Blocked non-public URL');
  const signal = rest.signal ?? (timeoutMs !== undefined ? AbortSignal.timeout(timeoutMs) : undefined);
  let headers = initialHeaders;

  for (let hop = 0; ; hop++) {
    const fetchInit: RequestInit & { dispatcher: Agent } = {
      ...rest,
      ...(headers !== undefined && { headers }),
      ...(signal !== undefined && { signal }),
      redirect: 'manual',
      dispatcher: publicDispatcher,
    };
    const res = await fetch(next, fetchInit);
    const location = res.headers.get('location');
    if (res.status < 300 || res.status >= 400 || !location) return res;
    await res.body?.cancel().catch(() => {});
    if (hop >= maxRedirects) {
      throw new FetchError(maxRedirects === 0 ? 'Redirects are not allowed' : `Too many redirects from ${new URL(next).host}`);
    }
    let resolvedHref: string;
    try {
      resolvedHref = new URL(location, next).href;
    } catch {
      throw new FetchError('Invalid redirect location');
    }
    const validated = safeUrl(resolvedHref);
    if (!validated) throw new FetchError('Blocked redirect to non-public URL');
    if (new URL(validated).origin !== new URL(next).origin) {
      headers = stripSensitiveHeaders(headers);
    }
    next = validated;
  }
}
