/** Sending from the CLI's BRC-100 wallet so that the payment is on record, with its txid, before it goes out. */
import type { CreateActionArgs, CreateActionResult, WalletInterface } from '@bsv/sdk';
import type { Wallet } from '@bsv/wallet-toolbox';
import type { AgentWallet } from './brc100.js';
import { messageOf, provesNotSent, startSpend } from './spend.js';

const REFUSED = new Set(['failed', 'invalidTx', 'doubleSpend']);
/** What the wallet's answer (or its error) says about this txid: `refused` only when the network answered no for it. */
export const verdictFor = (txid: string, r: unknown): 'refused' | 'taken' | undefined => {
  const x = (r ?? {}) as { sendWithResults?: unknown; reviewActionResults?: unknown };
  const st = [x.sendWithResults, x.reviewActionResults].flatMap((rows) => (Array.isArray(rows) ? (rows as { txid?: string; status?: string }[]) : [])).find((y) => y?.txid === txid)?.status;
  return st === undefined ? undefined : REFUSED.has(st) ? 'refused' : 'taken';
};

/**
 * Take back a payment whose send failed. True only when it is proven unsent: the wallet aborted it AND its storage has no
 * record of it, or has it as invalid (an abort alone can say yes for a payment storage already took).
 */
export async function takeBack(wallet: Wallet, txid: string): Promise<boolean> {
  try {
    if ((await wallet.abortAction({ reference: txid }, 'bwalletx-cli')).aborted !== true) return false;
    const reqs = (await wallet.storage.findProvenTxReqs({ partial: { txid } })) as { status?: string }[];
    return !reqs.length || reqs.every((x) => x.status === 'invalid');
  } catch {
    return false;
  }
}

/** Build (unsent) → last check and record → send → settle. Resolves with the built payment; throws in plain words. */
export async function payFromWallet(
  name: string,
  w: Pick<AgentWallet, 'wallet'>,
  args: CreateActionArgs,
  o: { usd: number; what: string; detail: (txid: string) => string },
): Promise<CreateActionResult & { txid: string }> {
  // Until this returns nothing has left: a failure here needs no record.
  const built = await w.wallet.createAction({ ...args, options: { ...args.options, noSend: true, acceptDelayedBroadcast: false } }, 'bwalletx-cli');
  const txid = built.txid;
  if (!txid) throw new Error('The wallet returned no txid');
  let spend: ReturnType<typeof startSpend>;
  try {
    spend = startSpend(name, o.what, { action: 'send', detail: `Sending: ${o.detail(txid)}`, usd: o.usd, txid });
  } catch (e) {
    await takeBack(w.wallet, txid);
    throw e;
  }
  const notSent = (why: string) => {
    spend.notSent({ action: 'failed', detail: `${o.detail(txid)} was not sent: ${why}` });
    return new Error(`Not sent: ${why}`);
  };
  let answer: unknown;
  try {
    answer = await w.wallet.createAction({ description: args.description, options: { sendWith: [txid], acceptDelayedBroadcast: false } }, 'bwalletx-cli');
  } catch (e) {
    if (verdictFor(txid, e) === 'refused') throw notSent('the network refused it');
    const back = await takeBack(w.wallet, txid);
    if (back || provesNotSent(e)) throw notSent(messageOf(e));
    spend.unknown({ action: 'failed', detail: `${o.detail(txid)}: sending failed (${messageOf(e)}); it may have gone out` });
    throw new Error(`Sending failed (${messageOf(e)}), but the payment may have gone out, so it counts toward your limits. Don't pay again until you have checked it: bwalletx unconfirmed`);
  }
  if (verdictFor(txid, answer) === 'refused') throw notSent('the network refused it');
  spend.sent({ detail: o.detail(txid) });
  return { ...built, txid };
}

/** Watches a wallet handed to a library that builds and sends in one go, to tell afterwards whether it may have sent. */
export function watchSends<W extends object>(wallet: W): { wallet: W; seen: { maybe: boolean; txid?: string } } {
  const seen: { maybe: boolean; txid?: string } = { maybe: false };
  const watched = new Proxy(wallet, {
    get(t, p) {
      const v = Reflect.get(t, p) as unknown;
      if (typeof v !== 'function') return v;
      if (p !== 'createAction' && p !== 'signAction') return (v as (...a: unknown[]) => unknown).bind(t);
      return async (...a: unknown[]) => {
        const opts = ((a[0] as { options?: { noSend?: boolean; signAndProcess?: boolean } } | undefined)?.options ?? {}) as { noSend?: boolean; signAndProcess?: boolean };
        const sends = opts.noSend !== true && !(p === 'createAction' && opts.signAndProcess === false);
        const before = seen.maybe;
        if (sends) seen.maybe = true;
        try {
          const r = (await (v as (...x: unknown[]) => Promise<unknown>).apply(t, a)) as Awaited<ReturnType<WalletInterface['createAction']>>;
          if (r?.txid) seen.txid = r.txid;
          if (r?.txid && opts.noSend !== true) seen.maybe = true;
          else if (r?.signableTransaction && !r.txid) seen.maybe = before;
          return r;
        } catch (e) {
          if (sends && provesNotSent(e)) seen.maybe = before;
          throw e;
        }
      };
    },
  });
  return { wallet: watched, seen };
}
