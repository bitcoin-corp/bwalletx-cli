/**
 * `bwalletx sync` and the toolbox BEEF services that `sell` uses. Read-only lookups: nothing is signed or broadcast.
 * (Moved out of the OpNS code, which now lives in a private repo, 14 Dec 2026.)
 */
import { createRequire } from 'node:module';
import { Beef } from '@bsv/sdk';
import type { OneSatContext } from '@1sat/actions';
import { brc100Account } from './brc100Actions.js';
import { readConfig } from './store.js';

const BEEF_TIMEOUT_MS = 60_000;

export const withTimeout = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what}: timed out after ${ms / 1000} s`)), ms);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });

/** Toolbox (CommonJS) services for BEEF, converted to the ESM SDK the 1Sat actions use. */
const require = createRequire(import.meta.url);
export const oneSatServices = () => {
  const toolbox = require('@bsv/wallet-toolbox') as typeof import('@bsv/wallet-toolbox');
  const s = new toolbox.Services('main');
  return {
    // A tx we broadcast seconds ago may not be at the toolbox providers yet: try for ~2 minutes before giving up.
    getBeefForTxid: async (txid: string) => {
      for (let i = 1; ; i++) {
        try {
          return Beef.fromBinary((await withTimeout(s.getBeefForTxid(txid), BEEF_TIMEOUT_MS, `BEEF for ${txid}`)).toBinary());
        } catch (e) {
          if (i >= 5) throw e;
          await new Promise((r) => setTimeout(r, 10_000 * i));
        }
      }
    },
  } as unknown as OneSatContext['services'];
};

const accountName = (a?: string) => {
  const n = a ?? readConfig().defaultAccount ?? Object.keys(readConfig().accounts)[0];
  if (!n) throw new Error('No accounts yet. Run `bwalletx key import <file>`.');
  return n;
};

/**
 * `bwalletx sync`: fetch merkle proofs for the wallet's unproven transactions and mark them completed, then check
 * stored proofs against the chain (reorgs). Read-only lookups: nothing is signed or broadcast.
 */
export async function walletSync(account?: string) {
  const { name, w } = await brc100Account(accountName(account));
  try {
    const sync = w.syncProofs ? await w.syncProofs() : null;
    const repair = w.repairProofs ? await w.repairProofs().catch(() => null) : null;
    return { account: name, sync, repair };
  } finally {
    await w.close();
  }
}
