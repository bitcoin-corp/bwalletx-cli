// Copied from bWalletX src/mobile/names/opnsTree.ts (13 Oct 2026, bWalletX commit 4e7f6e2c). Keep behaviour identical;
// fix bugs in both places. Only import paths / platform glue differ.
import { readFileSync, writeFileSync } from 'node:fs';
import { Transaction, Utils } from '@bsv/sdk';
import type { MintStepResult } from './opnsMint.js';

/**
 * Local mine-tree cache (bug 13 Oct 2026). The indexer (api.1sat.app opns/mine, opns/origin) only knows
 * CONFIRMED names, so after minting abc → abcd → abcde (all unconfirmed) a lookup for abcdef still
 * returned node "b0" — already spent by our own mempool tx — and the wallet refused the double-spend
 * (WERR_REVIEW_ACTIONS). Every successful mint step is recorded here: the child node (prefix + char,
 * output 1), the restated parent node (output 0), the BEEF with its unconfirmed ancestry, and the
 * outpoint it spent. Minting prefers the deepest unspent local node over the indexer's answer and never
 * reuses an outpoint we know is spent. Saved per identity, so a reload / Resume keeps it.
 */

export type CachedNode = { domain: string; outpoint: string; txid: string; beef?: string; at: number };
/** One of our mint txs: the tree node it spent (`parent`) and the name it minted. Kept so a lost race can be traced. */
export type CachedTx = { parent: string; domain: string; at: number };
export type TreeState = {
  v: 1;
  nodes: Record<string, CachedNode>;
  spent: Record<string, number>;
  names: Record<string, number>;
  /** Our mint txs by txid (added 13 Dec 2026; older files have none and fall back to the spent stamps). */
  txs?: Record<string, CachedTx>;
};

export type KV = { getItem(k: string): string | null; setItem(k: string, v: string): void };

const KEEP_MS = 14 * 24 * 3600 * 1000;
/** A spent mark only has to outlive the mempool: after confirmation the indexer has moved past it. */
const SPENT_MS = 2 * 24 * 3600 * 1000;
const norm = (op: string) => op.replace('_', '.');
const empty = (): TreeState => ({ v: 1, nodes: {}, spent: {}, names: {}, txs: {} });
const txidOf = (op: string) => op.split(/[._]/)[0];
/**
 * A node's BEEF (its whole ancestry, a few MB after a long run) is only a hint for our own transactions the
 * providers have not seen yet. After this long they have; loadNode fetches BEEF by txid instead. Without this the
 * cache file reached 512 MB and the minter died of heap exhaustion re-serialising it (13 Oct 2026).
 */
const BEEF_MS = 30 * 60_000;
const trimBeef = (nodes: Record<string, CachedNode>, now: number) => {
  for (const n of Object.values(nodes)) if (n.beef && now - n.at > BEEF_MS) delete n.beef;
  return nodes;
};

export class OpnsTree {
  private s: TreeState;
  /** Our txs the chain has shown holding their parent node (this run only): they and their ancestors are alive. */
  private alive = new Set<string>();

  constructor(
    private kv: KV | null = null,
    private key = '',
    private now: () => number = Date.now,
  ) {
    this.s = this.load();
  }

  private load(): TreeState {
    try {
      const s = JSON.parse(this.kv?.getItem(this.key) ?? 'null') as TreeState | null;
      if (!s || s.v !== 1 || typeof s.nodes !== 'object') return empty();
      const cutoff = this.now() - KEEP_MS;
      const nodes = trimBeef(Object.fromEntries(Object.entries(s.nodes).filter(([, n]) => n.at >= cutoff)), this.now());
      const names = Object.fromEntries(Object.entries(s.names ?? {}).filter(([, at]) => at >= cutoff));
      const spentCut = this.now() - SPENT_MS;
      const spent = Object.fromEntries(
        Object.entries(s.spent && !Array.isArray(s.spent) ? s.spent : {}).filter(([, at]) => at >= spentCut),
      );
      const txs = Object.fromEntries(Object.entries(s.txs ?? {}).filter(([, t]) => t.at >= cutoff));
      return { v: 1, nodes, spent, names, txs };
    } catch {
      return empty();
    }
  }

  private save() {
    trimBeef(this.s.nodes, this.now());
    try {
      this.kv?.setItem(this.key, JSON.stringify(this.s));
    } catch {
      /* storage unavailable: the cache still works for this session */
    }
  }

  isSpent(outpoint: string) {
    return norm(outpoint) in this.s.spent;
  }

  /** When we marked this outpoint spent (ms), or undefined. */
  spentAt(outpoint: string): number | undefined {
    return this.s.spent[norm(outpoint)];
  }

  /** The chain says this outpoint is unspent after all: our spend never landed (24 Oct 2026, "he"). */
  unmarkSpent(outpoint: string) {
    if (!this.isSpent(outpoint)) return;
    delete this.s.spent[norm(outpoint)];
    this.save();
  }

  markSpent(outpoint: string) {
    const op = norm(outpoint);
    if (this.isSpent(op)) return;
    this.s.spent[op] = this.now();
    for (const [d, n] of Object.entries(this.s.nodes)) if (n.outpoint === op) delete this.s.nodes[d];
    this.save();
  }

  /**
   * A cached node whose transaction never reached the chain (dropped by the broadcaster, or its own parent was a
   * ghost). Every name under that prefix failed "must be valid transaction on chain" for ever (15 Oct 2026: "per"
   * and "tall" ghosts stalled the bulk run for 17 hours). Drop every node and name from that tx, and un-mark the
   * outpoint it claimed to spend (record() stamps that spend with the node's own `at`), so the indexer's node is
   * usable again.
   */
  forget(txid: string) {
    const gone = Object.entries(this.s.nodes).filter(([, n]) => n.txid === txid);
    if (!gone.length) return false;
    const stamps = new Set(gone.map(([, n]) => n.at));
    for (const [d, n] of gone) {
      delete this.s.nodes[d];
      if (this.s.names[d] === n.at) delete this.s.names[d];
    }
    delete this.txs()[txid];
    for (const [op, at] of Object.entries(this.s.spent)) if (stamps.has(at) && !op.startsWith(txid)) delete this.s.spent[op];
    this.save();
    return true;
  }

  /** A name we minted recently (maybe still unconfirmed): ours / in progress, never "free". */
  isOurs(name: string) {
    return name in this.s.names;
  }

  /** The deepest unspent node we created whose domain is a prefix of `name` (or `name` itself). */
  best(name: string): CachedNode | null {
    for (let n = name.length; n >= 1; n--) {
      const c = this.s.nodes[name.slice(0, n)];
      if (c && !this.isSpent(c.outpoint)) return c;
    }
    return null;
  }

  beefFor(c: CachedNode): number[] | undefined {
    return c.beef ? Utils.toArray(c.beef, 'hex') : undefined;
  }

  /** After a mint step broadcast: `spent` (the node it consumed) is gone, outputs 0 and 1 are live nodes. */
  record(spent: string, parentDomain: string, step: MintStepResult) {
    let beef: string | undefined;
    try {
      beef = step.tx ? Utils.toHex(Transaction.fromAtomicBEEF(step.tx).toBEEF()) : undefined;
    } catch {
      beef = undefined;
    }
    const at = this.now();
    const op = norm(spent);
    this.s.spent[op] = at;
    this.s.nodes[parentDomain] = { domain: parentDomain, outpoint: `${step.txid}.0`, txid: step.txid, at };
    this.s.nodes[step.newDomain] = { domain: step.newDomain, outpoint: step.childOutpoint, txid: step.txid, beef, at };
    this.s.names[step.newDomain] = at;
    this.txs()[step.txid] = { parent: op, domain: step.newDomain, at };
    this.save();
  }

  private txs() {
    return (this.s.txs ??= {});
  }

  /** Every mint tx of ours the cache still knows. */
  ourTxids(): string[] {
    return [...new Set([...Object.keys(this.txs()), ...Object.values(this.s.nodes).map((n) => n.txid)])];
  }

  hasTx(txid: string) {
    return txid in this.txs() || Object.values(this.s.nodes).some((n) => n.txid === txid);
  }

  /** When our mint `txid` was recorded (ms), or undefined. */
  txAt(txid: string): number | undefined {
    return this.txs()[txid]?.at ?? Object.values(this.s.nodes).find((n) => n.txid === txid)?.at;
  }

  /**
   * The tree node our mint `txid` spent. Files written before 13 Dec 2026 have no `txs`: there record() stamped the
   * spent outpoint with the node's own `at`, so the one spent mark with that stamp (and not on this tx) is it.
   */
  parentOf(txid: string): string | undefined {
    const t = this.txs()[txid];
    if (t) return t.parent;
    const at = Object.values(this.s.nodes).find((n) => n.txid === txid)?.at;
    if (at === undefined) return undefined;
    const ops = Object.entries(this.s.spent)
      .filter(([op, a]) => a === at && !op.startsWith(txid))
      .map(([op]) => op);
    return ops.length === 1 ? ops[0] : undefined;
  }

  markAlive(txid: string) {
    this.alive.add(txid);
  }

  isAlive(txid: string) {
    return this.alive.has(txid);
  }

  /**
   * Our mint `txid` lost the race for its parent node: another tx spent that node, so ours can never confirm, and
   * neither can any mint of ours built on it. Drop them all (nodes, names, and the spent marks on their outputs) so
   * the next name starts from the live tree instead of waiting for them for ever (12 Dec 2026, "wap"). The mark on
   * the parent itself stays: it really is spent. Returns the txids dropped and the names they had minted.
   */
  dropLost(txid: string): { txids: string[]; names: string[] } {
    const dead = new Set([txid]);
    const mine = this.ourTxids();
    const parents = new Map(mine.map((t) => [t, this.parentOf(t)]));
    for (let grew = true; grew; ) {
      grew = false;
      for (const t of mine) {
        const p = parents.get(t);
        if (!dead.has(t) && p && dead.has(txidOf(p))) grew = !!dead.add(t);
      }
    }
    const names = new Set<string>();
    for (const t of dead) {
      const rec = this.txs()[t];
      if (rec && this.s.names[rec.domain] === rec.at) names.add(rec.domain);
      for (const [d, n] of Object.entries(this.s.nodes)) {
        if (n.txid !== t) continue;
        // The child node's domain is the name that tx minted (the restated parent is the shorter one).
        if (this.s.names[d] === n.at && n.outpoint.endsWith('.1')) names.add(d);
        delete this.s.nodes[d];
      }
      delete this.txs()[t];
    }
    for (const d of names) delete this.s.names[d];
    for (const op of Object.keys(this.s.spent)) if (dead.has(txidOf(op))) delete this.s.spent[op];
    this.save();
    return { txids: [...dead], names: [...names] };
  }
}

/** CLI: the tree cache in a JSON file next to the batch state (~/.bwalletx/opns-tree-<account>.json). */
export const fileKV = (file: string): KV => ({
  getItem: () => {
    try {
      return readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  },
  setItem: (_k, v) => writeFileSync(file, v, { mode: 0o600 }),
});
