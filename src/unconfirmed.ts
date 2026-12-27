/**
 * `bwalletx unconfirmed`: payments bwalletx can't say went out or not (spendLog.ts). They count toward the caps until
 * that is known. Looking one up on the chain settles it as sent when the network has it. The other way round nothing is
 * assumed: a payment the network doesn't show may still be queued or with the payee, so only the owner (PIN) can say it
 * was never sent.
 * It also lists coins held for a payment that was built and never sent (held.ts); the owner can release those.
 */
import { heldCoins, storedStatus, type Held } from './held.js';
import { OwnerRefused, type OwnerSession } from './ownerGate.js';
import { settleSpend } from './spend.js';
import { isUnconfirmed } from './spendLog.js';
import { appendLog, readLog, resolveAccount, withSpendLock } from './store.js';
import { takeBack } from './walletSend.js';
import type { AgentWallet } from './brc100.js';

export type Unconfirmed = { id: string; at: number; usd: number; detail: string; txid?: string; status: 'confirmed-sent' | 'not-seen' | 'no-txid' | 'could-not-check' | 'held'; text: string };
/** Does the network have this transaction? null when that can't be told now. */
export type OnChain = (txid: string) => Promise<boolean | null>;

const wocHas: OnChain = async (txid) => {
  const r = await fetch(`https://api.whatsonchain.com/v1/bsv/main/tx/hash/${txid}`, { signal: AbortSignal.timeout(15_000) });
  return r.ok ? true : r.status === 404 ? false : null;
};
const TEXT: Record<Exclude<Unconfirmed['status'], 'held'>, string> = {
  'confirmed-sent': 'It was sent: the network has it. Settled, nothing to do.',
  'not-seen': 'The network has not seen it. It may still be on its way, so it keeps counting. If you are sure it was never sent, take it off with: bwalletx unconfirmed --not-sent <id>',
  'no-txid': 'There is no transaction number to look up. Check your balance, or your phone. If it was never sent, take it off with: bwalletx unconfirmed --not-sent <id>',
  'could-not-check': 'The network could not be asked just now. It keeps counting; try again later.',
};

const heldText = (h: Held) =>
  `Built and never sent; its ${h.coins} coin${h.coins === 1 ? '' : 's'} (${h.sats.toLocaleString('en-US')} sats) can't be spent meanwhile. ${h.until ? `They come back by themselves the next time the wallet is used after ${new Date(h.until).toISOString()}. Sooner` : 'To get them back'}: bwalletx unconfirmed --release <id>. Not while \`bwalletx serve\` is running or a site still has to send it.`;

/** List them, looking each one up. Waits for a payment being made right now to finish first. */
export function checkUnconfirmed(account?: string, has: OnChain = wocHas): Promise<Unconfirmed[]> {
  const name = resolveAccount(account).name;
  return withSpendLock(name, async () => {
    const out: Unconfirmed[] = [];
    const held = new Map(resolveAccount(name).kind === 'paired' ? [] : heldCoins(name).map((h) => [h.id, h]));
    for (const e of readLog(name)) {
      if (!e.spend || !isUnconfirmed(e)) continue;
      const seen = e.txid ? await has(e.txid).catch(() => null) : null;
      const status = !e.txid ? 'no-txid' : seen === true ? 'confirmed-sent' : seen === false ? 'not-seen' : 'could-not-check';
      if (status === 'confirmed-sent') settleSpend(name, e.spend, 'sent', { detail: `${e.detail} (found on the network later)` });
      const h = status === 'not-seen' ? held.get(e.txid!) : undefined;
      if (e.txid && status !== 'could-not-check') held.delete(e.txid);
      if (h) {
        out.push({ id: h.id, at: e.at, usd: e.usd, detail: e.detail, txid: h.id, status: 'held', text: `${heldText(h)} Releasing it also stops it counting.` });
        continue;
      }
      out.push({ id: e.spend, at: e.at, usd: e.usd, detail: e.detail, ...(e.txid && { txid: e.txid }), status, text: TEXT[status] });
    }
    for (const h of held.values()) out.push({ id: h.id, at: h.at, usd: 0, detail: h.detail ? `Held payment: ${h.detail}` : 'Held payment', ...(h.txid && { txid: h.txid }), status: 'held', text: heldText(h) });
    return out;
  });
}

type Opened = { w: Pick<AgentWallet, 'wallet' | 'close'> };
const openOwn = async (name: string): Promise<Opened> => (await import('./brc100Actions.js')).brc100Account(name);

/** The owner frees the coins of a payment that was built and never sent. Refused once the network has it. */
export function releaseHeld(account: string | undefined, id: string, owner: OwnerSession | undefined, o: { has?: OnChain; open?: (name: string) => Promise<Opened> } = {}): Promise<string> {
  if (!owner) throw new OwnerRefused('Refused: releasing a held payment needs the owner PIN. Run it yourself in your own terminal.');
  const name = resolveAccount(account).name;
  return withSpendLock(name, async () => {
    const h = heldCoins(name).find((x) => x.id === id);
    if (!h) throw new Error(`Nothing is held under ${id} on ${name} (any more)`);
    if (h.txid) {
      const seen = await (o.has ?? wocHas)(h.txid).catch(() => null);
      if (seen === null) throw new Error('The network could not be asked just now, so nothing was changed. Try again later.');
      if (seen) throw new Error('Not released: the network has this payment. Run `bwalletx sync` so the wallet sees it too.');
    }
    const { w } = await (o.open ?? openOwn)(name);
    try {
      const freed = h.txid ? await takeBack(w.wallet, h.txid) : (await w.wallet.storage.abortActionBatch(h.id)).aborted;
      if (!freed) throw new Error('Not released: the wallet has moved on with this payment. Run `bwalletx unconfirmed` again.');
    } finally {
      await w.close();
    }
    appendLog(name, { at: Date.now(), action: 'brc100-abort', detail: `Released ${h.coins} held coins (${h.sats} sats) of ${h.txid ?? 'a payment that was never sent'} (owner PIN)`, usd: 0 });
    if (h.txid) settleAborted(name, h.txid);
    return `Released: ${h.sats.toLocaleString('en-US')} sats are back in the wallet. Nothing was sent.`;
  });
}

const QUEUED = new Set(['unsent', 'sending', 'unprocessed']);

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
      // Still in our own wallet's queue: it would go out later, and no longer count.
      const st = storedStatus(name, e.txid);
      if (st === 'nosend') throw new Error(`Nothing was changed: the wallet still holds this payment. Release it, and it stops counting: bwalletx unconfirmed --release ${e.txid}`);
      if (st !== null && QUEUED.has(st)) throw new Error(`Nothing was changed: the wallet still has this payment queued and will send it. Send it now with: bwalletx repair -a ${name}`);
    }
    settleSpend(name, id, 'not-sent', { detail: `${e.detail} (the owner says it was never sent)` });
    return 'Taken off. It no longer counts toward your limits.';
  });
}

/** A held payment was aborted for good: if it is on record as unconfirmed, it was never sent. */
export function settleAborted(name: string, txid: string): void {
  for (const e of readLog(name)) if (e.spend && e.txid === txid && isUnconfirmed(e)) settleSpend(name, e.spend, 'not-sent', { detail: `${e.detail} (aborted, never sent)` });
}
