/**
 * Requests to addresses someone else chose. A paymail names a host, and that host's answer names the URLs called next,
 * so without a check it could make this machine call other machines on the owner's own network. Only https to public
 * addresses is allowed. The check sits in the connection's own DNS lookup, so the address checked is the address used,
 * and each redirect is checked again (reads only; a POST is never redirected).
 */
import dns from 'node:dns';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';

const PRIVATE = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const)
  PRIVATE.addSubnet(net, bits, 'ipv4');
const PUBLIC6 = new BlockList();
PUBLIC6.addSubnet('2000::', 3, 'ipv6'); // everything handed out for public use; loopback, local and multicast are outside it
const SPECIAL6 = new BlockList();
for (const [net, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) SPECIAL6.addSubnet(net, bits, 'ipv6');

/** The eight 16-bit groups of a valid IPv6 address. */
const groups = (a: string): number[] => {
  const v4 = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(a);
  const s = v4 ? `${v4[1]}${((+v4[2]! << 8) | +v4[3]!).toString(16)}:${((+v4[4]! << 8) | +v4[5]!).toString(16)}` : a;
  const [head, tail] = s.split('::');
  const part = (x?: string) => (x ? x.split(':').map((h) => parseInt(h, 16)) : []);
  const h = part(head);
  const t = part(tail);
  return s.includes('::') ? [...h, ...Array<number>(8 - h.length - t.length).fill(0), ...t] : h;
};

export function isPublicAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) return !PRIVATE.check(address, 'ipv4');
  if (kind !== 6 || address.includes('%')) return false;
  const g = groups(address);
  const v4 = `${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`;
  // An IPv4 address written as IPv6 (::ffff:a.b.c.d), or reached through NAT64 (64:ff9b::/96): judge the IPv4 one.
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return isPublicAddress(v4);
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return isPublicAddress(v4);
  return PUBLIC6.check(address, 'ipv6') && !SPECIAL6.check(address, 'ipv6');
}

const refuse = (host: string) => new Error(`Refused: ${host} is not a public address`);

/** The URL if it may be called: https, no login in it, and a public host name (never a bare IP address). */
export function checkPublicUrl(url: string | URL): URL {
  const u = new URL(url);
  if (u.protocol !== 'https:') throw new Error(`Refused: ${u.host || u.protocol} must be https`);
  if (u.username || u.password) throw new Error('Refused: a URL with a login in it');
  const h = u.hostname.replace(/\.$/, '');
  if (isIP(h.replace(/^\[|\]$/g, '')) || !h.includes('.') || /\.(localhost|local|internal|lan|home|home\.arpa)$/.test(h)) throw refuse(u.hostname);
  return u;
}

export type Reply = { status: number; headers: Record<string, string | string[] | undefined>; text: string };
export type Init = { method?: string; body?: string; timeoutMs?: number };
export type Transport = (u: URL, init: Init) => Promise<Reply>;

const MAX_BYTES = 1024 * 1024;
type LookupDone = (e: Error | null, address?: string | dns.LookupAddress[], family?: number) => void;
/** DNS for the connection itself: refuses unless every address the name has is public. */
const publicLookup = (host: string, o: dns.LookupOptions, done: LookupDone) =>
  dns.lookup(host, { ...o, all: true }, (e, list) => {
    if (e) return done(e);
    if (!list.length || !list.every((a) => isPublicAddress(a.address))) return done(refuse(host));
    if (o.all) done(null, list);
    else done(null, list[0]!.address, list[0]!.family);
  });

const overHttps: Transport = (u, init) =>
  new Promise((resolve, reject) => {
    const req = request(
      u,
      {
        method: init.method ?? 'GET',
        agent: false, // a connection of its own, so the lookup above always runs
        headers: { accept: 'application/json', 'user-agent': 'bwalletx-cli/0.2', ...(init.body !== undefined && { 'content-type': 'application/json', 'content-length': Buffer.byteLength(init.body) }) },
        lookup: publicLookup as never,
        signal: AbortSignal.timeout(init.timeoutMs ?? 15_000),
      },
      (res) => {
        const parts: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > MAX_BYTES) req.destroy(new Error(`${u.host} sent too much`));
          else parts.push(c);
        });
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(parts).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.end(init.body);
  });

let transport: Transport = overHttps;
/** Tests: answer without a network. `null` restores the real one. */
export const setPublicTransport = (t: Transport | null) => void (transport = t ?? overHttps);

/** One request, following up to 3 redirects of a read. */
export async function publicFetch(url: string, init: Init = {}): Promise<Reply> {
  let u = checkPublicUrl(url);
  for (let hops = 0; ; hops++) {
    const r = await transport(u, init);
    if (![301, 302, 303, 307, 308].includes(r.status)) return r;
    if ((init.method ?? 'GET') !== 'GET' || hops >= 3) throw new Error(`${u.host} answered with a redirect`);
    u = checkPublicUrl(new URL(String(r.headers.location ?? ''), u));
  }
}

export async function publicJson<T = unknown>(url: string, init: Init = {}): Promise<T> {
  const r = await publicFetch(url, init);
  if (r.status < 200 || r.status > 299) throw new Error(`${new URL(url).host} ${r.status}`);
  return JSON.parse(r.text) as T;
}
