/**
 * Protocols bWalletX keeps for itself, refused to every site `serve` answers (b-Aware 612 and 931).
 *
 * BRC-42 keys do not depend on the calling site. In local or shared mode the CLI holds the account's own root key, so a
 * paired site that names one of the wallet's internal protocols gets the same key the wallet uses. One example is the
 * paymail ownership key, which lets it re-register the account's names. The phone and extension refuse these
 * before any prompt (bWalletX src/services/reservedProtocols.ts). Serve now refuses them too, in every mode.
 *
 * The hashes are copied from bWalletX src/services/reservedProtocols.ts RESERVED_HASHES (26 Dec 2026; FNV-1a of
 * "level:name", names trimmed and lower-cased). Copy them again when that list changes.
 */

type Protocol = readonly [number, string];

const RESERVED_HASHES = new Set<number>(
  [
    0x96f7845f, 0x5c1efc8e, 0xec8cb43a, 0x989014a2, 0x3a98170a, 0xa392b7f4, 0x06a1d43a, 0xcd609e3f, 0x8b22ea1d,
    0xf7be44e7, 0xd59296c1, 0x8ef2a248, 0x3f7de0fa, 0x9220f557, 0x5e9de672, 0xd057f30f, 0x82eb9c44, 0xbd16812f,
    0xed10a363, 0x7dcea8b8, 0x94347fb5, 0xeb45ebe9, 0xb9a0b206, 0xcb1fe820, 0x7ce83ef7, 0x37432cf7, 0x4bb19af2,
    0xae00f773, 0x86730eac, 0x13a25b95, 0xaf904c6c, 0x82c6d7ec, 0xa3b7765b, 0x79245a8c, 0x844bd408, 0x814485bf,
    0xae8bba8a, 0xb9ae2015, 0xbebe2a11, 0x548f9b2e, 0x747206cb, 0x4a540b64, 0xbc940b0c, 0x0ba8ec58, 0xb11bb752,
    0xf51786d7, 0xd6ed2e24, 0xbae5c1fa, 0xd6d05686,
  ].map((h) => h >>> 0),
);

/** BRC-29 payment keys receive the account's money: never sign a raw hash with them for a site. */
const BRC29 = '2:3241645161d8';

/**
 * 32 bytes of `data` counts as a raw hash, as it does in the phone and extension (bWalletX crossSiteSignGuard.ts).
 */
const HASH_LENGTH = 32;
/** Fails closed: a hole, a fraction or an object with number keys could read as one thing here and sign as another. */
const isByteArray = (d: unknown): d is number[] =>
  Array.isArray(d) && Array.from(d as unknown[]).every((b) => typeof b === 'number' && Number.isInteger(b) && b >= 0 && b <= 255);

const PROTOCOL_METHODS = new Set([
  'getPublicKey',
  'createSignature',
  'verifySignature',
  'encrypt',
  'decrypt',
  'createHmac',
  'verifyHmac',
  'revealSpecificKeyLinkage',
]);

const key = (p: Protocol) => `${p[0]}:${p[1].trim().toLowerCase()}`;

export const protocolHash = (p: Protocol): number => {
  let h = 0x811c9dc5;
  for (const b of new TextEncoder().encode(key(p))) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return h >>> 0;
};

const asProtocol = (p: unknown): Protocol | null =>
  Array.isArray(p) && p.length === 2 && typeof p[0] === 'number' && typeof p[1] === 'string' ? [p[0], p[1]] : null;

export const isReservedProtocol = (protocolID: unknown): boolean => {
  const p = asProtocol(protocolID);
  if (!p) return false;
  const name = p[1].trim().toLowerCase();
  // "admin…" is the toolbox's own; "p …" are wallet modules' keys (the CLI has no modules to hand them to).
  return name.startsWith('admin') || name.startsWith('p ') || RESERVED_HASHES.has(protocolHash(p));
};

/** Why a site's call must be refused because of the protocol it names, or null. Fails closed on a bad protocolID. */
export const reservedProtocolRefusal = (call: string, args: unknown): string | null => {
  if (!PROTOCOL_METHODS.has(call) || !args || typeof args !== 'object') return null;
  const a = args as { protocolID?: unknown; hashToDirectlySign?: unknown; data?: unknown };
  if (a.protocolID === undefined || a.protocolID === null) return null;
  const p = asProtocol(a.protocolID);
  if (!p) return 'invalid protocolID';
  if (isReservedProtocol(p)) return `protocol "${p[1]}" is reserved for bWalletX itself`;
  if (call === 'createSignature') {
    const level0 = p[0] === 0;
    if (level0 || key(p) === BRC29) {
      const refused = level0
        ? 'level-0 keys are shared by every app: a site may sign a message with them, never a raw hash'
        : 'payment (BRC-29) keys never sign a raw hash for a site';
      if (a.hashToDirectlySign !== undefined && a.hashToDirectlySign !== null) return refused;
      if (a.data !== undefined && !isByteArray(a.data)) return 'data to sign must be a plain byte array';
      if (Array.isArray(a.data) && a.data.length === HASH_LENGTH) return `${refused} (32 bytes of data counts as a hash)`;
    }
  }
  return null;
};
