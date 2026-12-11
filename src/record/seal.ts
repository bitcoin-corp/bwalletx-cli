/**
 * bRecordX records (brecordx.com): one AI exchange, sealed so only the owner's bWalletX can open it.
 *
 * The recorder never holds the owner's private key. Each record gets a fresh one-time key (the "sender"); BRC-2
 * encryption from that key to the owner's identity key, protocol [2, 'brecordx'], a fresh keyID. The one-time key
 * is thrown away, so afterwards only the owner's wallet can open it: wallet.decrypt({ protocolID, keyID,
 * counterparty: sender }). Records sealed in the browser on brecordx.com have no sender and use counterparty 'self'.
 */
import { PrivateKey, ProtoWallet, Random } from '@bsv/sdk';

export const PROTOCOL: [2, string] = [2, 'brecordx'];
/** Most plaintext one record holds; longer text is cut with a note (the same limit brecordx.com uses). */
export const MAX_BYTES = 200 * 1024;

export type RecordBody = {
  v: 1;
  /** Which AI tool, as people say it: "Claude Code". */
  tool: string;
  asked: string;
  answered: string;
  /** When the answer finished (ISO). */
  at: string;
  /** Optional context, all inside the seal. */
  model?: string;
  project?: string;
  session?: string;
  /** What was taken out before sealing (kinds and counts only, never the values). */
  redacted?: Record<string, number>;
};

export type Envelope = {
  brecordx: 1;
  protocolID: [2, string];
  keyID: string;
  owner: string;
  /** The one-time sender key; absent for records sealed by the owner's own wallet. */
  sender?: string;
  sealedAt: string;
  ciphertext: string;
};

export const isIdentityKey = (k: unknown): k is string => typeof k === 'string' && /^0[23][0-9a-f]{64}$/.test(k);

const hex = (b: number[]) => b.map((x) => x.toString(16).padStart(2, '0')).join('');
export const newKeyID = (now = Date.now()) => 'r' + now.toString(36) + '-' + hex(Random(8));

const enc = new TextEncoder();

/** Cut a body's text so its JSON fits MAX_BYTES, keeping the start of each side. */
export function fitBody(body: RecordBody, max = MAX_BYTES): RecordBody {
  const size = (b: RecordBody) => enc.encode(JSON.stringify(b)).length;
  if (size(body) <= max) return body;
  const note = '\n\n[bRecordX: cut here, the rest was over the 200 KB a record holds]';
  const out = { ...body };
  // Shrink the longer side first, then the other, by a tenth at a time (JSON escaping makes exact sums unreliable).
  const sides: ('asked' | 'answered')[] = out.answered.length >= out.asked.length ? ['answered', 'asked'] : ['asked', 'answered'];
  for (const side of sides) {
    const full = out[side];
    let keep = full.length;
    while (size(out) > max && keep > 0) {
      keep = Math.floor(keep * 0.9);
      out[side] = full.slice(0, keep) + note;
    }
    if (size(out) <= max) break;
  }
  return out;
}

/** Seal `body` to `owner` (a compressed identity key, hex). Returns the envelope to keep. */
export async function seal(owner: string, body: RecordBody, now = new Date()): Promise<Envelope> {
  if (!isIdentityKey(owner)) throw new Error('The owner must be a bWalletX identity key (66 hex characters, 02… or 03…).');
  const fitted = fitBody(body);
  const sender = PrivateKey.fromRandom();
  const keyID = newKeyID(now.getTime());
  const { ciphertext } = await new ProtoWallet(sender).encrypt({
    plaintext: Array.from(enc.encode(JSON.stringify(fitted))),
    protocolID: PROTOCOL,
    keyID,
    counterparty: owner,
  });
  return {
    brecordx: 1,
    protocolID: PROTOCOL,
    keyID,
    owner,
    sender: sender.toPublicKey().toString(),
    sealedAt: now.toISOString(),
    ciphertext: Buffer.from(ciphertext).toString('base64'),
  };
}

/** Open an envelope with the owner's key (tests; the CLI never has it, the owner's wallet does this). */
export async function openWithKey(ownerKey: PrivateKey, x: Envelope): Promise<RecordBody> {
  const { plaintext } = await new ProtoWallet(ownerKey).decrypt({
    ciphertext: Array.from(Buffer.from(x.ciphertext, 'base64')),
    protocolID: PROTOCOL,
    keyID: x.keyID,
    counterparty: x.sender ?? 'self',
  });
  return JSON.parse(Buffer.from(plaintext).toString('utf8')) as RecordBody;
}
