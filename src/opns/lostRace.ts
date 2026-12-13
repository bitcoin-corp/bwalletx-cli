/**
 * Lost races for name-tree nodes (12 Dec 2026, account "opns", stalled at 18,897 names).
 *
 * Our "wap" mint (02:01:25Z) spent the "wa" node 753172b4…:0. Someone else's "waehj" mint (05b44799…, block 979452)
 * spent the same node at 02:06:31 and was mined; ours never can be. The tree cache still held our "wa" and "wap"
 * nodes, so every later "wa*" name was built on a mint that will never confirm and the batch waited for it for ever
 * ("still catching up", 2/4/8-minute back-off). `opns sync` / `bwalletx repair` don't touch the tree cache.
 *
 * Here: find such mints in the cache (opnsRegister.findLostRace), drop them (OpnsTree.dropLost), and give the
 * wallet back what they held:
 *   - a mint that was never broadcast is aborted by mintStep itself (abortAction releases its inputs);
 *   - a mint that WAS broadcast but lost is refused by the network. If the wallet still counts it as sending or
 *     unproven, its funding inputs stay reserved for ever. releaseDeadMints marks it failed (and every wallet tx
 *     built on its outputs), frees the inputs it reserved and voids the outputs it would have made, the same way the
 *     toolbox's own reviewStatus treats a double-spent tx. Only after WhatsOnChain says it has never seen the tx.
 */
import { wocGetTx, wocIsUnspent, type Db, type GetTx, type IsUnspent } from '../repair.js';
import { findLostRace, type Race } from './opnsRegister.js';
import type { OpnsTree } from './opnsTree.js';
import type { Fetch } from './services.js';

export type FoundRace = Race & { txids: string[]; names: string[] };

/**
 * Every lost race in the tree cache, oldest mint first. Drops what it finds unless dryRun (then `txids`/`names` are
 * only the race's own mint and the name it minted).
 */
export async function scanLostRaces(f: Fetch, tree: OpnsTree, o: { dryRun?: boolean } = {}): Promise<FoundRace[]> {
  const found: FoundRace[] = [];
  const seen = new Set<string>();
  const txids = tree.ourTxids().sort((a, b) => (tree.txAt(a) ?? 0) - (tree.txAt(b) ?? 0));
  for (const t of txids) {
    if (seen.has(t) || !tree.hasTx(t)) continue;
    const race = await findLostRace(f, tree, t);
    if (!race || seen.has(race.txid)) continue;
    seen.add(race.txid);
    if (o.dryRun) {
      found.push({ ...race, txids: [race.txid], names: [] });
      continue;
    }
    const gone = tree.dropLost(race.txid);
    gone.txids.forEach((x) => seen.add(x));
    found.push({ ...race, ...gone });
  }
  return found;
}

export type ReleaseReport = {
  /** Wallet txs marked failed: the dead mints and every wallet tx built on their outputs. */
  failed: string[];
  /** Inputs the dead txs had reserved, spendable again. */
  freed: { outpoint: string; satoshis: number }[];
  /** Outputs the dead txs would have made (change, the name inscription, tree nodes): not spendable. */
  voided: string[];
  /** Left alone, and why. */
  kept: { txid: string; reason: string }[];
};

type Tx = { transactionId: number; txid?: string | null; status?: string };
type Out = { outputId: number; transactionId: number; txid?: string | null; vout: number; satoshis?: number; spentBy?: number | null; spendable?: unknown };

export type ReleaseDeps = { getTx?: GetTx; isUnspent?: IsUnspent };

/**
 * Give the wallet back what dead mints (`txids`) held. Each one must be in this wallet, not mined ('completed'),
 * and unknown to WhatsOnChain; otherwise it is kept and reported. Then it and every wallet tx built on its outputs
 * are marked failed (their broadcast request 'doubleSpend', so the monitor stops re-sending them), the outputs they
 * spent are freed (unless the chain says spent, or they came from a failed tx), and the outputs they made voided.
 */
export async function releaseDeadMints(db: Db, txids: string[], deps: ReleaseDeps = {}): Promise<ReleaseReport> {
  const getTx = deps.getTx ?? wocGetTx;
  const isUnspent = deps.isUnspent ?? wocIsUnspent;
  const report: ReleaseReport = { failed: [], freed: [], voided: [], kept: [] };
  const now = new Date().toISOString();
  const done = new Set<number>();

  for (const root of [...new Set(txids)]) {
    const t: Tx | undefined = await db('transactions').where({ txid: root }).first();
    if (!t) {
      report.kept.push({ txid: root, reason: 'not in this wallet (nothing reserved)' });
      continue;
    }
    if (done.has(t.transactionId)) continue;
    if (t.status === 'completed') {
      report.kept.push({ txid: root, reason: 'mined (completed) in this wallet' });
      continue;
    }
    let onChain: Awaited<ReturnType<GetTx>> | undefined;
    try {
      onChain = await getTx(root);
    } catch {
      onChain = undefined;
    }
    if (onChain !== null) {
      report.kept.push({ txid: root, reason: onChain ? 'WhatsOnChain has it' : "couldn't ask WhatsOnChain; run again later" });
      continue;
    }

    // It and every wallet tx built on its outputs (they can't confirm either).
    const dead: Tx[] = [t];
    const ids = new Set([t.transactionId]);
    let blocked: string | null = null;
    for (let k = 0; k < dead.length && !blocked; k++) {
      const outs: Out[] = await db('outputs').where({ transactionId: dead[k].transactionId });
      for (const o of outs) {
        if (o.spentBy === null || o.spentBy === undefined || ids.has(o.spentBy)) continue;
        const child: Tx | undefined = await db('transactions').where({ transactionId: o.spentBy }).first();
        if (!child) continue;
        if (child.status === 'completed') {
          blocked = `a mined tx (${child.txid ?? child.transactionId}) spends its output: not dead after all`;
          break;
        }
        ids.add(child.transactionId);
        dead.push(child);
      }
    }
    if (blocked) {
      report.kept.push({ txid: root, reason: blocked });
      continue;
    }

    for (const d of dead) {
      done.add(d.transactionId);
      if (d.status !== 'failed') await db('transactions').where({ transactionId: d.transactionId }).update({ status: 'failed', updated_at: now });
      if (d.txid) {
        const req: { status?: string } | undefined = await db('proven_tx_reqs').where({ txid: d.txid }).first();
        if (req && req.status !== 'completed' && req.status !== 'doubleSpend' && req.status !== 'invalid')
          await db('proven_tx_reqs').where({ txid: d.txid }).update({ status: 'doubleSpend', updated_at: now });
      }
      report.failed.push(d.txid ?? String(d.transactionId));
    }
    for (const d of dead) {
      // What it spent: back to the wallet, unless the chain says spent or it came from a failed tx.
      const inputs: Out[] = await db('outputs').where({ spentBy: d.transactionId });
      for (const o of inputs) {
        if (ids.has(o.transactionId)) continue; // made by another dead tx: voided below
        const src: Tx | undefined = await db('transactions').where({ transactionId: o.transactionId }).first();
        const outpoint = `${o.txid}.${o.vout}`;
        if (src?.status === 'failed' || !o.txid) {
          await db('outputs').where({ outputId: o.outputId }).update({ spentBy: null, spendable: false, updated_at: now });
          continue;
        }
        const unspent = await isUnspent(o.txid, o.vout).catch(() => undefined);
        if (unspent === false) {
          // e.g. the tree node itself, which the other miner's tx spent.
          await db('outputs').where({ outputId: o.outputId }).update({ spentBy: null, spendable: false, updated_at: now });
          continue;
        }
        await db('outputs').where({ outputId: o.outputId }).update({ spentBy: null, spendable: true, updated_at: now });
        report.freed.push({ outpoint, satoshis: Number(o.satoshis ?? 0) });
      }
      // What it made: never existed on chain.
      const outs: Out[] = await db('outputs').where({ transactionId: d.transactionId });
      for (const o of outs) {
        await db('outputs').where({ outputId: o.outputId }).update({ spentBy: null, spendable: false, updated_at: now });
        report.voided.push(`${o.txid ?? d.txid}.${o.vout}`);
      }
    }
  }
  return report;
}

export const describeRelease = (r: ReleaseReport) =>
  [
    `wallet: ${r.failed.length} dead tx(s) marked failed, ${r.freed.length} input(s) freed (${r.freed.reduce((n, x) => n + x.satoshis, 0)} sats), ${r.voided.length} output(s) voided`,
    ...r.kept.map((k) => `  kept ${k.txid.slice(0, 12)}…: ${k.reason}`),
  ].join('\n');
