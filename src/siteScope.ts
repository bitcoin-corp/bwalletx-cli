/**
 * What a site may name and see through `serve` when the CLI's own wallet answers (local or shared mode). In the
 * bWalletX app a person approves each basket and label; serve has no such prompts, so it follows one plain rule:
 *
 *   a site works with what it made itself through serve, and never with the wallet's own coins, tokens or history.
 *
 * What a site made is read from the account's activity log, which serve writes for every call that builds, signs or
 * adds something, with the site and the txid. The name lists follow the app's src/services/reservedBaskets.ts and
 * reservedLabels.ts (26 Dec 2026): keep them in step.
 */
import { createRequire } from 'node:module';
import type { AgentLogEntry } from './strategy.js';

const { Beef, Script } = createRequire(import.meta.url)('@bsv/sdk') as typeof import('@bsv/sdk');

const norm = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase() : '');
/** Not printable ASCII: a database that folds accents or width could read it as one of the names below. */
const isOdd = (v: unknown) => typeof v === 'string' && !/^[\x20-\x7e]*$/.test(v);
/** The toolbox reads some 64-hex names as commands (abort or re-queue held payments, change the coin settings). */
const isCommand = (n: string) => /^[0-9a-f]{64}$/.test(n);

// ---- labels and tags ----

/** First words of the labels only bWalletX itself writes. */
export const RESERVED_LABEL_PREFIXES: readonly string[] = [
  'bmail', 'bwx notice', 'paymail', 'recovered', 'bshares', 'bwx-partnership', 'btrust', 'bmintx', 'bchat reveal',
  'bsv21-index-fund', 'bwalletx-biz-agent', 'memepool', 'bmusic-stream',
];
const isReservedLabel = (label: unknown) => {
  const l = norm(label);
  return isCommand(l) || l.startsWith('admin') || RESERVED_LABEL_PREFIXES.some((p) => l === p || (l.startsWith(p) && /\s/.test(l.charAt(p.length))));
};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
type Out = { basket?: unknown; tags?: unknown; insertionRemittance?: { basket?: unknown; tags?: unknown } | null };
const outs = (args: Record<string, unknown>) => list(args.outputs).map((o) => (o ?? {}) as Out);

/** Why a call must be refused for a label or tag it names, or null. Any wallet mode. */
export function labelRefusal(call: string, args: Record<string, unknown>): string | null {
  const labels = ['createAction', 'internalizeAction', 'listActions'].includes(call) ? list(args.labels) : [];
  const tags = call === 'listOutputs' ? list(args.tags) : ['createAction', 'internalizeAction'].includes(call) ? outs(args).flatMap((o) => [...list(o.tags), ...list(o.insertionRemittance?.tags)]) : [];
  // "p …" labels belong to wallet modules. The exact form is the toolbox's to judge when writing; none may be listed.
  const module = (l: unknown) => norm(l).startsWith('p ') && (call === 'listActions' || !String(l).startsWith('p '));
  const bad = [...labels.filter((l) => isReservedLabel(l) || module(l)), ...tags.filter(isReservedLabel)][0];
  if (bad !== undefined) return `the label "${String(bad).trim().slice(0, 40)}" is reserved for bWalletX itself`;
  return [...labels, ...tags].some(isOdd) ? 'labels and tags must be plain ASCII text' : null;
}

// ---- baskets ----

/** The wallet's token and collectible baskets, old names included. `--allow-token-transfers` opens these to sites. */
const TOKEN_BASKETS = new Set(['1sat', 'bsv21', 'bsv20', 'opns', 'ordinals', 'p 1sat bsv21', 'p 1sat ordinals', 'p 1sat opns']);
/** The wallet's own money, locks and private records: never a site's, whatever the flags. */
const OWN_BASKETS = new Set(['default', 'lock', 'fund', 'funding', 'vesting', '1sat-deposit', 'bmintx private']);
/** Reserved baskets a site may still put something INTO (a mint delivered to the owner). */
const INSERTABLE = new Set(['1sat', '1sat-deposit']);

export const isTokenBasket = (basket: unknown) => TOKEN_BASKETS.has(norm(basket));
export const isWalletBasket = (basket: unknown): boolean => {
  const b = norm(basket);
  return isOdd(basket) || OWN_BASKETS.has(b) || TOKEN_BASKETS.has(b) || isCommand(b) || b.startsWith('admin') || b.startsWith('p ') || b.startsWith('bwalletx.');
};

/** Why a call must be refused for a basket it names, or null. Local and shared mode: the phone asks its owner. */
export function basketRefusal(call: string, args: Record<string, unknown>, o: { tokens: boolean }): string | null {
  const why = (b: unknown) => `"${String(b).trim().slice(0, 40)}" holds the wallet's own coins or records, not a site's`;
  if (call === 'listOutputs' || call === 'relinquishOutput') {
    if (!isWalletBasket(args.basket) || (o.tokens && isTokenBasket(args.basket))) return null;
    return why(args.basket);
  }
  if (call !== 'createAction' && call !== 'internalizeAction') return null;
  const bad = outs(args)
    .flatMap((x) => [x.basket, x.insertionRemittance?.basket])
    .find((b) => b !== undefined && b !== null && isWalletBasket(b) && !INSERTABLE.has(norm(b)) && !(o.tokens && isTokenBasket(b)));
  return bad === undefined ? null : why(bad);
}

/** The data pushes of a script that looks like an inscription, as text; the whole script as text if it can't be parsed. */
const texts = (hex: string): string[] => {
  const text = (b: number[] | Buffer) => Buffer.from(b).toString('utf8');
  try {
    return Script.fromHex(hex).chunks.flatMap((c) => (c.data?.length ? [text(c.data)] : []));
  } catch {
    return [text(Buffer.from(hex, 'hex'))];
  }
};
const TOKEN_NAME = /^bsv-?2\d$/i;
/**
 * Does this locking script carry a BSV-20/21 token? Read as an indexer reads it: the inscription's content type, or its
 * JSON "p" however it is spaced, cased or escaped, not one exact spelling of it.
 */
export function isTokenScript(hex: unknown): boolean {
  if (typeof hex !== 'string') return false;
  return texts(hex).some((t) => {
    if (/application\/bsv-?2\d/i.test(t) || /"p"\s*:\s*"bsv-?2\d"/i.test(t)) return true;
    const at = t.indexOf('{');
    if (at < 0) return false;
    try {
      const p = (JSON.parse(t.slice(at, t.lastIndexOf('}') + 1)) as { p?: unknown } | null)?.p;
      return typeof p === 'string' && TOKEN_NAME.test(p.trim());
    } catch {
      return false;
    }
  });
}

/** An output the wallet has on record in one of its baskets. */
export type Held = { outpoint: string; basket: string; script?: string };
/** Of the coins a site named as inputs, those that are the wallet's: all it holds, except the site's own plain records. */
export const walletCoins = (held: Held[], made: ReadonlySet<string>): string[] =>
  held.filter((h) => !made.has(h.outpoint.split('.')[0]!) || isWalletBasket(h.basket) || isTokenScript(h.script)).map((h) => h.outpoint);
/** The one spelling of an outpoint serve compares: another spelling of the same coin must not read as a different one. */
export const isPlainOutpoint = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}\.(0|[1-9]\d{0,9})$/.test(v);

// ---- what a site made ----

/**
 * A serve log line from before entries carried `site`: `<host>: <call>[ "<description>"] <txid>[ (…)…]`, or a failed
 * send's `<host>: <call> <txid>: send failed`. Matched to the end, so text inside a description can't pass for a txid.
 */
const OLD_LINE = /^(\S+): (?:createAction|signAction)(?:(?: ".*")? ([0-9a-f]{64})(?: \(\d+ sats\))?(?: \(fee \d+ sats\))?(?: \(noSend: built, not sent\))?| ([0-9a-f]{64}): send failed \(.*)$/;

/** Txids this site built, signed or added through serve on this account. */
export function madeBy(log: AgentLogEntry[], host: string): Set<string> {
  const out = new Set<string>();
  for (const e of log) {
    if (e.site !== undefined) {
      if (e.site === host && e.txid) out.add(e.txid);
      continue;
    }
    const m = OLD_LINE.exec(e.detail);
    if (m && m[1] === host) out.add((m[2] ?? m[3])!);
  }
  return out;
}

type Listed = { outputs: { outpoint: string }[]; BEEF?: number[]; totalOutputs: number };
type Acts = { actions: { txid?: string }[]; totalActions: number };
const PAGE = 10_000;

/** The site's `limit` / `offset` over rows we filtered. A negative offset counts back from the newest (BRC-100). */
const slice = <T>(rows: T[], args: Record<string, unknown>): T[] => {
  const n = (v: unknown, d: number) => (v === undefined || v === null ? d : Number.isInteger(v) ? (v as number) : NaN);
  const limit = n(args.limit, 10);
  const offset = n(args.offset, 0);
  if (!(limit >= 1 && limit <= PAGE) || Number.isNaN(offset)) throw new Error('limit must be 1 to 10000 and offset a whole number');
  return offset < 0 ? [...rows].reverse().slice(-offset - 1, -offset - 1 + limit) : rows.slice(offset, offset + limit);
};

/** A BEEF cut down to these transactions and what they are built on. */
const beefOf = (bytes: number[], txids: Iterable<string>): number[] => {
  const b = Beef.fromBinary(bytes);
  const keep = new Set<string>();
  const todo = [...txids];
  while (todo.length) {
    const t = todo.pop()!;
    const e = keep.has(t) ? undefined : b.findTxid(t);
    if (!e) continue;
    keep.add(t);
    if (!e.isTxidOnly) todo.push(...e.inputTxids);
  }
  for (const e of [...b.txs]) if (!keep.has(e.txid)) b.removeExistingTxid(e.txid);
  return b.toBinary();
};

/** listOutputs / listActions for a site: only the rows it made itself, paged after filtering. */
export async function listForSite(
  call: 'listOutputs' | 'listActions',
  args: Record<string, unknown>,
  made: ReadonlySet<string>,
  ask: (args: Record<string, unknown>) => Promise<unknown>,
): Promise<Record<string, unknown>> {
  if (call === 'listActions') {
    const rows: Acts['actions'] = [];
    for (let offset = 0; ; offset += PAGE) {
      const r = (await ask({ ...args, limit: PAGE, offset })) as Acts;
      rows.push(...r.actions.filter((a) => !!a.txid && made.has(a.txid)));
      if (r.actions.length < PAGE) break;
    }
    return { totalActions: rows.length, actions: slice(rows, args) };
  }
  const rows: Listed['outputs'] = [];
  const beef = new Beef();
  let beefs = false;
  for (let offset = 0; ; offset += PAGE) {
    const r = (await ask({ ...args, limit: PAGE, offset })) as Listed;
    rows.push(...r.outputs.filter((x) => made.has(x.outpoint.split('.')[0]!)));
    if (r.BEEF?.length) {
      beefs = true;
      beef.mergeBeef(r.BEEF);
    }
    if (r.outputs.length < PAGE) break;
  }
  const outputs = slice(rows, args);
  return { totalOutputs: rows.length, outputs, ...(beefs && { BEEF: beefOf(beef.toBinary(), outputs.map((x) => x.outpoint.split('.')[0]!)) }) };
}
