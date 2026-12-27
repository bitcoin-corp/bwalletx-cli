/**
 * Key names that hold a person's private records or messages, each pinned to the site it belongs to. Keys do not depend
 * on the site that asks, so without this any paired site could name another site's protocol and read or sign with the
 * same keys. A call naming one from anywhere else is refused, in every wallet mode.
 *
 * Copied from bWalletX src/services/pinnedProtocols.ts (PINNED_PROTOCOLS_VERSION 8, 26 Dec 2026): copy it again when
 * that list changes. The sign-on hub's own protocol is pinned in brc100.ts (hubProtocolRefusal).
 */
export const PINNED_LIST_VERSION = 8;

const site = (d: string) => [d, `www.${d}`];
const CHAT = [...site('bchatx.com'), 'chat.bwalletx.com', ...site('scammerscartel.com')];
export const PINNED_PROTOCOLS: readonly { protocolID: readonly [number, string]; hosts: readonly string[] }[] = [
  { protocolID: [2, 'bmintx archive'], hosts: site('bmintx.com') },
  { protocolID: [2, 'bvideox records'], hosts: site('bvideox.com') },
  { protocolID: [2, 'bjobsx records'], hosts: site('bjobsx.com') },
  { protocolID: [2, 'bdrivex records'], hosts: site('bdrivex.com') },
  { protocolID: [2, 'bcalx records'], hosts: site('bcalx.com') },
  { protocolID: [2, 'bchatx chat key'], hosts: CHAT },
  { protocolID: [2, 'bchatx room sig'], hosts: CHAT },
  { protocolID: [2, 'bchatx room owner'], hosts: CHAT },
  { protocolID: [2, 'scammers battle'], hosts: site('scammerscartel.com') },
  { protocolID: [1, 'scam city dm'], hosts: site('scammerscartel.com') },
];

/** Compared as the SDK derives keys: names trimmed and lower-cased. */
const key = (level: unknown, name: string) => `${String(level)}:${name.trim().toLowerCase()}`;
const BY_KEY = new Map(PINNED_PROTOCOLS.map((p) => [key(...p.protocolID), p]));

/** Why this call must be refused for the site at `origin`, or null. Only https (or this machine) reaches here at all. */
export const pinnedProtocolRefusal = (args: unknown, origin: string): string | null => {
  const p = (args as { protocolID?: unknown } | null)?.protocolID;
  if (!Array.isArray(p) || typeof p[1] !== 'string') return null; // no protocol, or a bad one: reservedProtocols.ts refuses those
  const pin = BY_KEY.get(key(p[0], p[1]));
  if (!pin) return null;
  let host = '';
  try {
    const u = new URL(origin.includes('://') ? origin : `https://${origin}`);
    if (u.protocol === 'https:') host = u.host;
  } catch {
    /* no readable origin: refused below */
  }
  return pin.hosts.includes(host) ? null : `protocol "${pin.protocolID[1]}" belongs to ${pin.hosts[0]} only`;
};
