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

const { Beef } = createRequire(import.meta.url)('@bsv/sdk') as typeof import('@bsv/sdk');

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
