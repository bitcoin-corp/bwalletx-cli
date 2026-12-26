/**
 * How a payment is written in the activity log. The line goes in BEFORE anything leaves the machine, as `pending`, and
 * counts toward the caps from then on; a second line settles it. If the process dies in between, the first line is still
 * there and still counts. No imports, so the log reader (store.ts) can use it.
 */
import type { AgentLogEntry } from './strategy.js';

/**
 * pending   written, not settled: being sent now, or the process stopped before it could say how it went
 * unknown   it may have been sent and nothing proves either way: counts
 * sent      it went out: counts, for good
 * not-sent  certain that nothing went out: doesn't count
 */
export type SpendState = 'pending' | 'unknown' | 'sent' | 'not-sent';
export type SpendPatch = { action?: string; detail?: string; usd?: number; txid?: string };

export const isUnconfirmed = (e: AgentLogEntry) => e.state === 'pending' || e.state === 'unknown';

/** One entry per payment: each settling line is folded into the line it settles, at the time that one was written. */
export function foldSpends(raw: AgentLogEntry[]): AgentLogEntry[] {
  const out: AgentLogEntry[] = [];
  const where = new Map<string, number>();
  const asked = new Map<string, number>();
  for (const e of raw) {
    if (e.settle) {
      const i = where.get(e.spend ?? '');
      // What went out stays out: a later line never takes it back.
      if (i === undefined || out[i]!.state === 'sent') continue;
      // Taken off as not sent, and then it turns out it was: it counts for what it was written down for.
      const usd = e.settle.usd ?? (out[i]!.state === 'not-sent' ? asked.get(e.spend!)! : out[i]!.usd);
      out[i] = { ...out[i]!, ...e.settle, usd };
      continue;
    }
    if (e.spend) where.set(e.spend, out.length), asked.set(e.spend, e.usd);
    out.push(e);
  }
  return out;
}

/** What an unconfirmed payment means, for the person reading the log. */
export const unconfirmedNote = (e: AgentLogEntry) =>
  `Not confirmed: ${e.state === 'pending' ? 'bwalletx stopped (or is still working) before it knew how this ended' : 'the sending step failed part way'}, so the money may have gone. It counts toward your limits until you know. Check it with: bwalletx unconfirmed`;
