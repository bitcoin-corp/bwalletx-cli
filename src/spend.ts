/**
 * Recording a payment before it is made (see spendLog.ts for the states). Every path that pays calls startSpend or
 * beginSpend right before the first step that hands anything to the network, a payee, the Store or the phone, and then
 * settles it: `sent`, `notSent` only when that is certain, `unknown` for everything else.
 */
import { randomUUID } from 'node:crypto';
import { preBroadcastCheck, StoppedBeforeSending } from './gate.js';
import type { SpendPatch, SpendState } from './spendLog.js';
import { appendLog, readLog } from './store.js';
import type { AgentLogEntry } from './strategy.js';

export type SpendEntry = Pick<AgentLogEntry, 'action' | 'detail' | 'usd' | 'txid' | 'rule' | 'site'>;
export type Spend = {
  sent: (p?: SpendPatch) => void;
  /** Only when it is certain that nothing left. */
  notSent: (p?: SpendPatch) => void;
  unknown: (p?: SpendPatch) => void;
};
type Io = { append: (name: string, e: AgentLogEntry) => void; read: (name: string) => AgentLogEntry[]; now?: () => number };
const real: Io = { append: appendLog, read: readLog };

/** Write how a recorded payment ended. Never throws: if it can't be written the payment just stays unconfirmed, and counts. */
export function settleSpend(name: string, id: string, state: SpendState, p: SpendPatch = {}, io: Io = real): void {
  try {
    // usd 0 on this line and the amount inside `settle`: an older bwalletx reading the file doesn't count it twice.
    io.append(name, { at: (io.now ?? Date.now)(), action: 'settle', detail: p.detail ?? '', usd: 0, spend: id, settle: { ...p, ...(state === 'not-sent' && { usd: 0 }), state } });
  } catch {
    /* still pending, still counted */
  }
}

/**
 * Record a payment that is about to go out. Throws when it can't be written: then nothing may be sent. The same
 * transaction again (a retry, or a restart that finds it) is the same payment: it is not counted twice, and a retry that
 * fails says nothing about whether the first try went out.
 */
export function beginSpend(name: string, e: SpendEntry, io: Io = real): Spend {
  const prior = e.txid ? [...io.read(name)].reverse().find((x) => x.txid === e.txid && x.state !== 'not-sent' && (!!x.spend || x.usd > 0)) : undefined;
  if (prior) {
    const settle = (s: SpendState) => (p?: SpendPatch) => void (prior.spend && settleSpend(name, prior.spend, s, p, io));
    return { sent: settle('sent'), unknown: settle('unknown'), notSent: () => undefined };
  }
  const id = randomUUID().slice(0, 13);
  io.append(name, { at: (io.now ?? Date.now)(), ...e, spend: id, state: 'pending' });
  const settle = (s: SpendState) => (p?: SpendPatch) => settleSpend(name, id, s, p, io);
  return { sent: settle('sent'), notSent: settle('not-sent'), unknown: settle('unknown') };
}

/** The last check (STOP, caps) and the record, as one step: nothing may come between this and the send. */
export function startSpend(name: string, what: string, e: SpendEntry): Spend {
  preBroadcastCheck(name, e.usd, what, Date.now(), e.txid);
  return beginSpend(name, e);
}

export const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A wallet error that proves nothing was sent: our own stop, or too little money to build the payment at all. */
export const provesNotSent = (e: unknown) => e instanceof StoppedBeforeSending || (e as { name?: unknown } | null)?.name === 'WERR_INSUFFICIENT_FUNDS';

/**
 * An error from the phone that proves it paid nothing: it was never asked, or it answered with one of the refusals it
 * makes before signing. Its plain REFUSED also covers a send that failed part way, so that one is read by its text.
 */
const PHONE_REFUSALS = new Set([
  'EXPIRED', 'UNKNOWN', 'SCOPE', 'NOT_AGENT', 'NOT_OPEN', 'UNPAIRED', 'STOPPED', 'PAUSED', 'INVALID', 'NOT_OFFERED', 'RATE_LIMITED', 'TYPE', 'TOO_BIG', 'BUSY', 'NO_UPLOAD', 'INCOMPLETE', 'LOCKED', 'REJECTED',
  'REPAIR_NEEDED', 'ERR_PERMISSION_DENIED',
]);
export const phoneProvesNotSent = (e: unknown) => {
  const x = (e ?? {}) as { code?: unknown; notAsked?: unknown };
  return provesNotSent(e) || x.notAsked === true || PHONE_REFUSALS.has(String(x.code)) || (x.code === 'REFUSED' && !/fail/i.test(messageOf(e)));
};
