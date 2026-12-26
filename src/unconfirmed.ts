/**
 * `bwalletx unconfirmed`: payments bwalletx can't say went out or not (spendLog.ts). They count toward the caps until
 * that is known. Looking one up on the chain settles it as sent when the network has it. The other way round nothing is
 * assumed: a payment the network doesn't show may still be queued or with the payee, so only the owner (PIN) can say it
 * was never sent.
 */
import { OwnerRefused, type OwnerSession } from './ownerGate.js';
import { settleSpend } from './spend.js';
import { isUnconfirmed } from './spendLog.js';
import { readLog, resolveAccount, withSpendLock } from './store.js';

export type Unconfirmed = { id: string; at: number; usd: number; detail: string; txid?: string; status: 'confirmed-sent' | 'not-seen' | 'no-txid' | 'could-not-check'; text: string };
/** Does the network have this transaction? null when that can't be told now. */
export type OnChain = (txid: string) => Promise<boolean | null>;

const wocHas: OnChain = async (txid) => {
  const r = await fetch(`https://api.whatsonchain.com/v1/bsv/main/tx/hash/${txid}`, { signal: AbortSignal.timeout(15_000) });
  return r.ok ? true : r.status === 404 ? false : null;
};
const TEXT: Record<Unconfirmed['status'], string> = {
  'confirmed-sent': 'It was sent: the network has it. Settled, nothing to do.',
  'not-seen': 'The network has not seen it. It may still be on its way, so it keeps counting. If you are sure it was never sent, take it off with: bwalletx unconfirmed --not-sent <id>',
  'no-txid': 'There is no transaction number to look up. Check your balance, or your phone. If it was never sent, take it off with: bwalletx unconfirmed --not-sent <id>',
  'could-not-check': 'The network could not be asked just now. It keeps counting; try again later.',
};

/** List them, looking each one up. Waits for a payment being made right now to finish first. */
export function checkUnconfirmed(account?: string, has: OnChain = wocHas): Promise<Unconfirmed[]> {
  const name = resolveAccount(account).name;
  return withSpendLock(name, async () => {
    const out: Unconfirmed[] = [];
    for (const e of readLog(name)) {
      if (!e.spend || !isUnconfirmed(e)) continue;
      const seen = e.txid ? await has(e.txid).catch(() => null) : null;
      const status = !e.txid ? 'no-txid' : seen === true ? 'confirmed-sent' : seen === false ? 'not-seen' : 'could-not-check';
      if (status === 'confirmed-sent') settleSpend(name, e.spend, 'sent', { detail: `${e.detail} (found on the network later)` });
      out.push({ id: e.spend, at: e.at, usd: e.usd, detail: e.detail, ...(e.txid && { txid: e.txid }), status, text: TEXT[status] });
    }
    return out;
  });
}

/** The owner says it was never sent: it stops counting. Refused for one the network has. */
export function markNotSent(account: string | undefined, id: string, owner: OwnerSession | undefined, has: OnChain = wocHas): Promise<string> {
  if (!owner) throw new OwnerRefused('Refused: taking a payment off the limits needs the owner PIN. Run it yourself in your own terminal.');
  const name = resolveAccount(account).name;
  return withSpendLock(name, async () => {
    const e = readLog(name).find((x) => x.spend === id && isUnconfirmed(x));
    if (!e) throw new Error(`No unconfirmed payment ${id} on ${name}`);
    if (e.txid) {
      const seen = await has(e.txid).catch(() => null);
      if (seen === null) throw new Error('The network could not be asked just now, so nothing was changed. Try again later.');
      if (seen) {
        settleSpend(name, id, 'sent', { detail: `${e.detail} (found on the network later)` });
        return 'It was sent after all: the network has it. It keeps counting.';
      }
    }
    settleSpend(name, id, 'not-sent', { detail: `${e.detail} (the owner says it was never sent)` });
    return 'Taken off. It no longer counts toward your limits.';
  });
}

/** A held payment was aborted for good: if it is on record as unconfirmed, it was never sent. */
export function settleAborted(name: string, txid: string): void {
  for (const e of readLog(name)) if (e.spend && e.txid === txid && isUnconfirmed(e)) settleSpend(name, e.spend, 'not-sent', { detail: `${e.detail} (aborted, never sent)` });
}
