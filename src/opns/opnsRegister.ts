// Copied from bWalletX src/mobile/names/opnsRegister.ts (13 Oct 2026, bWalletX commit 4e7f6e2c). Keep behaviour identical;
// fix bugs in both places. Only import paths / platform glue differ.
import type { OneSatContext } from '@1sat/actions';
import { OpNS } from '@1sat/templates';
import { Transaction } from '@bsv/sdk';
import type { Fetch } from './services.js';
import { EXPECTED_HASHES } from './opnsPow.js';
import {
  fetchMineNode,
  isCharClaimed,
  isTaken,
  loadNode,
  mintStep,
  OPNS_CHARSET,
  randomPrefix,
  type LoadedNode,
  type MineNode,
  type MintStepResult,
} from './opnsMint.js';
import type { OpnsTree } from './opnsTree.js';
import { isStoredInputRejection, StoredNodeRowError, type NodeRowFix } from './nodeRow.js';

/**
 * Register a brand-new OpNS name: mine it character by character on-device, one mint
 * transaction per missing character, chaining each step from the child node we just made.
 *
 * Races: anyone may spend the same tree node. Before every broadcast we re-read the
 * tree; if the name became taken we stop (NameTakenError); if our node was spent by
 * someone else we re-mine the character from the new node.
 */

export class NameTakenError extends Error {
  constructor(name: string) {
    super(`"${name}" was just taken by someone else`);
  }
}
export class MiningCancelled extends Error {
  constructor() {
    super('Mining cancelled');
  }
}

/** How many races for a name's tree node we lose before giving up on that name (owner can raise it). */
export const MAX_LOST_RACES = 3;

/** Another miner keeps spending the tree node under this name: give it up and move on (12 Dec 2026, "wa*"). */
export class LostRaceError extends Error {
  constructor(
    readonly mintName: string,
    readonly races: number,
    readonly by?: string,
  ) {
    super(
      `Gave up on "${mintName}" after ${races} lost race${races === 1 ? '' : 's'}: another miner keeps spending the name-tree node under it` +
        (by ? ` (last: ${by.slice(0, 12)}…)` : ''),
    );
    this.name = 'LostRaceError';
  }
}

/**
 * One lost race (12 Dec 2026: our "wap" mint built on the "wa" node 753172b4…:0; someone else's "waehj" mint spent
 * that node first, and the batch waited for ever for ours). Reported so the batch can re-queue the names whose mints
 * died and the wallet can release their inputs.
 */
export type LostRace = {
  /** The name being mined when the race was found. */
  name: string;
  /** Our mint whose parent node was spent by another tx (undefined: a mint that never got into our cache). */
  txid?: string;
  /** The tree node we lost. */
  parent: string;
  /** The tx that spent it, when known. */
  by?: string;
  /** Our cached mints dropped with it (it and every mint of ours built on it) and the names they minted. */
  txids: string[];
  names: string[];
  /** The race hit a mint for THIS name (counts toward its give-up limit). */
  own: boolean;
};

export type Progress = {
  phase: 'mining' | 'broadcasting' | 'done';
  /** The prefix mined so far and the character being mined now. */
  domain: string;
  charIndex: number; // 0-based among the characters still to mine
  charsTotal: number;
  tried: number; // attempts on the current character
  rate: number; // hashes/s
  /** Expected seconds left (current char remainder + remaining chars). */
  etaSeconds: number;
};

export type MineChar = (
  pow: number[],
  char: number,
  signal: AbortSignal,
  onProgress: (tried: number, rate: number) => void,
) => Promise<{ nonce: number[]; hash: number[] }>;

/** Default miner (CLI): worker_threads across the CPU cores, see miner.ts. */
const defaultMineChar: MineChar = (pow, char, signal, onProgress) =>
  import('./miner.js').then((m) => m.threadMineChar(pow, char, signal, onProgress));

export type RegisterDeps = {
  ctx: OneSatContext;
  fetch: Fetch;
  mineChar?: MineChar;
  /** Injected for tests; defaults to the real mintStep. */
  mint?: typeof mintStep;
  load?: typeof loadNode;
  /** Local mine-tree cache: our own (maybe unconfirmed) nodes, preferred over the indexer. See opnsTree.ts. */
  tree?: OpnsTree;
  /**
   * CLI (vault/gift routing): the address a newly mined name's inscription is locked to, when it must not stay in
   * this wallet. Undefined = the wallet's own ordinal key, exactly as in bWalletX.
   */
  lockTo?: (newDomain: string) => string | undefined;
  /** CLI: one-line notes about what the minter is doing (ghost nodes dropped, …). */
  log?: (msg: string) => void;
  /** CLI: repair the wallet's own stored row for a node after createAction refused it (see nodeRow.ts). */
  fixNodeRow?: (node: LoadedNode) => Promise<NodeRowFix[]>;
  now?: () => number;
  /** A race for a tree node was lost (see LostRace); awaited before mining goes on. */
  onLostRace?: (e: LostRace) => void | Promise<void>;
  /** Lost races for this name before LostRaceError (default MAX_LOST_RACES). */
  maxLostRaces?: number;
};

const errText = (e: unknown) => {
  const o = (e ?? {}) as { name?: unknown; code?: unknown };
  return `${String(o.name ?? '')} ${String(o.code ?? '')} ${String(e)}`;
};
/** A rejected broadcast for a node that's already spent (incl. the wallet's WERR_REVIEW_ACTIONS on a double-spend). */
export const isDoubleSpend = (e: unknown) =>
  /double|spent|conflict|missing.?inputs|DOUBLE_SPEND|SEEN_IN_ORPHAN|REVIEW_ACTIONS|require review/i.test(errText(e));

export type Start = { outpoint: string; domain: string; beefHint?: number[]; fromIndexer: boolean; txid?: string; at?: number };

/** Deepest unspent node for `name`: our own cached node when it is at least as deep as the indexer's. */
const pickNode = (tree: OpnsTree | undefined, name: string, indexed: MineNode | null): Start | null => {
  const local = tree?.best(name) ?? null;
  const idx = indexed && !tree?.isSpent(indexed.outpoint) ? indexed : null;
  if (local && (!idx || local.domain.length >= idx.domain.length))
    return { outpoint: local.outpoint, domain: local.domain, beefHint: tree?.beefFor(local), fromIndexer: false, txid: local.txid, at: local.at };
  if (idx) return { outpoint: idx.outpoint, domain: idx.domain, fromIndexer: true };
  return null;
};

/**
 * The indexer's node, brought up to the live head (19 Oct 2026, "jackpot"): api.1sat.app kept answering a "jack"
 * node that someone else had spent and re-stated on-chain. Our tree cache had marked it spent, so pickNode dropped
 * it, fell back to our shallower "jac" node (claimed char, no child) and every try ended "still catching up".
 * Walk the spend chain forward (followForward: each spend's output 0 re-states the same domain), load the head
 * and keep it only when it decodes as the same domain. Null when the chain can't confirm a live node.
 */
export const liveIndexed = async (
  deps: Pick<RegisterDeps, 'ctx' | 'fetch' | 'load' | 'tree' | 'log'>,
  indexed: MineNode,
): Promise<(MineNode & { beef?: number[] }) | null> => {
  const head = await followForward(deps.fetch, indexed.outpoint, 8);
  if (head === indexed.outpoint) {
    const tree = deps.tree;
    if (!tree?.isSpent(head)) return indexed;
    // 24 Oct 2026: "hej"/"hek" waited 90 min and more on "catching up" because the cache marked the live "he" node
    // spent by a mint that never reached the chain. An old mark on an outpoint WhatsOnChain calls unspent is stale.
    const at = tree.spentAt(head) ?? Date.now();
    if (Date.now() - at < GHOST_MS || !(await outpointUnspent(deps.fetch, head))) return null;
    tree.unmarkSpent(head);
    deps.log?.(`Node "${indexed.domain}" (${head.slice(0, 12)}…) is unspent on-chain: clearing our stale spent mark`);
    return indexed;
  }
  try {
    const node = await (deps.load ?? loadNode)(deps.ctx, head);
    if (node.state.domain !== indexed.domain) return null;
    deps.tree?.markSpent(indexed.outpoint);
    if (deps.tree?.isSpent(head)) return null;
    deps.log?.(`Indexer node "${indexed.domain}" was spent on-chain; continuing from its re-stated node ${head}`);
    return { outpoint: head, domain: indexed.domain, beef: node.beef };
  } catch {
    return null;
  }
};

/** pickNode, after bringing the indexer's answer up to the chain's live head. */
export const resolveStart = async (
  deps: Pick<RegisterDeps, 'ctx' | 'fetch' | 'load' | 'tree' | 'log'>,
  name: string,
  indexed: MineNode | null,
): Promise<Start | null> => {
  const live = indexed ? await liveIndexed(deps, indexed) : null;
  const start = pickNode(deps.tree, name, live);
  if (start?.fromIndexer && live?.beef) start.beefHint = live.beef;
  return start;
};

/** The child node `domain` minted in the same tx as this restated parent (output 1), when that is what it is. */
const childOf = (node: LoadedNode, domain: string): string | null => {
  const out = node.tx.outputs[1];
  const st = node.vout === 0 && out ? OpNS.decode(out.lockingScript) : null;
  return st?.domain === domain ? `${node.tx.id('hex')}.1` : null;
};

/**
 * The 1Sat overlay can lag days behind the chain (14 Oct 2026: its "bo" node had been spent and re-stated by
 * others long ago, so every bo* name died of double-spends). Walk a node's spends forward on WhatsOnChain to the
 * live head: each spend is a mint whose output 0 re-states the same parent domain.
 */
const WOC = 'https://api.whatsonchain.com/v1/bsv/main';
export const followForward = async (f: Fetch, outpoint: string, maxHops = 60): Promise<string> => {
  let [txid, v] = outpoint.split(/[._]/);
  let vout = Number(v);
  let waits = 0;
  for (let hop = 0; hop < maxHops; ) {
    const res = await f(`${WOC}/tx/${txid}/${vout}/spent`).catch(() => null);
    if (!res) break;
    if (res.status === 429 && waits++ < 5) {
      await new Promise((r) => setTimeout(r, 1500));
      continue;
    }
    if (!res.ok) break; // 404 = unspent: this is the head
    const j = (await res.json().catch(() => null)) as { txid?: string } | null;
    if (!j?.txid) break;
    txid = j.txid;
    vout = 0;
    hop++;
  }
  return `${txid}.${vout}`;
};

/** A raw transaction from WhatsOnChain, decoded; null when it can't be fetched or parsed. */
const fetchTx = async (f: Fetch, txid: string): Promise<Transaction | null> => {
  let res: Response | null = null;
  // WhatsOnChain rate-limits (429): wait and retry, like followForward does.
  for (let waits = 0; waits <= 5; waits++) {
    res = await f(`${WOC}/tx/${txid}/hex`).catch(() => null);
    if (res?.status !== 429) break;
    await new Promise((r) => setTimeout(r, 1500));
  }
  if (!res?.ok) return null;
  try {
    return Transaction.fromHex((await res.text()).trim());
  } catch {
    return null;
  }
};

/**
 * Where is the child node of a char that is already claimed? 20 Oct 2026: "mongolia", "seychelles" and "bradley"
 * sat on "still catching up" for hours although every tx was hundreds of blocks deep. A node is re-stated by each
 * mint that claims one more char, and that mint's output 1 is the child for that char. childOf() only looks at the
 * node's OWN tx, so it finds the child only when the latest mint claimed this very char. When an earlier mint
 * claimed it (here "g" on "mon", while the latest mint built "mont"), the child is output 1 of an earlier version.
 * Each version spends the previous one as input 0, so walk back through them (at most one hop per claimed char)
 * until a tx whose output 1 is `childDomain`. Null when the history doesn't show it.
 */
export const findChildBackwards = async (
  f: Fetch,
  node: Pick<LoadedNode, 'tx' | 'vout'>,
  childDomain: string,
  maxHops = 40,
): Promise<string | null> => {
  if (node.vout !== 0) return null; // a fresh child has no earlier versions
  const domain = childDomain.slice(0, -1);
  let tx: Transaction | null = node.tx;
  for (let hop = 0; tx && hop < maxHops; hop++) {
    const out1 = tx.outputs[1];
    const st = out1 ? OpNS.decode(out1.lockingScript) : null;
    if (st?.domain === childDomain) return `${tx.id('hex')}.1`;
    const input = tx.inputs[0];
    if (!input?.sourceTXID || (input.sourceOutputIndex ?? 0) !== 0) return null;
    const prev: Transaction | null = await fetchTx(f, input.sourceTXID);
    const prevOut = prev?.outputs[0] ? OpNS.decode(prev.outputs[0].lockingScript) : null;
    if (!prev || prevOut?.domain !== domain) return null; // reached the node's creation, or something else
    tx = prev;
  }
  return null;
};

/** Load errors meaning the providers have never heard of the tx. */
export const isUnknownTx = (msg: string) => /must be valid transaction|unknown tx|not found|404/i.test(msg);
/** A cached node older than this that the chain doesn't know is a ghost, not lag. */
export const GHOST_MS = 30 * 60_000;

/** True only on a clear 404 from WhatsOnChain's spent lookup (unspent); errors and 429s are "don't know". */
export const outpointUnspent = async (f: Fetch, outpoint: string) => {
  const [txid, vout] = outpoint.split(/[._]/);
  const r = await f(`${WOC}/tx/${txid}/${vout}/spent`).catch(() => null);
  return r?.status === 404;
};

/** Who spent this outpoint, per WhatsOnChain: { txid }, 'unspent' on a clear 404, null when it can't tell. */
export const spentByTx = async (f: Fetch, outpoint: string): Promise<{ txid: string } | 'unspent' | null> => {
  const [txid, vout] = outpoint.split(/[._]/);
  const r = await f(`${WOC}/tx/${txid}/${vout}/spent`).catch(() => null);
  if (!r) return null;
  if (r.status === 404) return 'unspent';
  if (!r.ok) return null;
  const j = (await r.json().catch(() => null)) as { txid?: string } | null;
  return typeof j?.txid === 'string' && j.txid ? { txid: j.txid } : null;
};

export type Race = { txid: string; parent: string; by: string };

/**
 * Did one of our cached mints lose the race for its parent node? Walks up our own mints from `txid`:
 *   - the parent is spent by that mint: it is in the mempool or mined, and so is everything under it → alive;
 *   - the parent is spent by ANOTHER tx: ours can never confirm. Dropped only when WhatsOnChain also says it has
 *     never seen our tx (a lookup glitch must never throw away a live mint);
 *   - the parent looks unspent (or its tx is one of our own unconfirmed mints): go up one mint and ask again.
 * Null when alive or when the chain can't tell (the ghost and lag paths deal with those).
 */
export const findLostRace = async (f: Fetch, tree: OpnsTree, txid: string, maxHops = 16): Promise<Race | null> => {
  let t = txid;
  for (let hop = 0; hop < maxHops; hop++) {
    if (tree.isAlive(t)) return null;
    const parent = tree.parentOf(t);
    if (!parent) return null;
    const s = await spentByTx(f, parent);
    if (s === null) return null;
    if (s !== 'unspent') {
      if (s.txid === t) {
        tree.markAlive(t);
        return null;
      }
      return (await txMissing(f, t)) ? { txid: t, parent, by: s.txid } : null;
    }
    const up = parent.split(/[._]/)[0];
    if (!tree.hasTx(up)) return null;
    t = up;
  }
  return null;
};

/** True only on a clear 404 from WhatsOnChain (a 429 / network error is "don't know", never "ghost"). */
export const txMissing = async (f: Fetch, txid: string) => {
  const r = await f(`${WOC}/tx/hash/${txid}`).catch(() => null);
  return r?.status === 404;
};

const catchingUp = (name: string) =>
  `The name tree for "${name}" is still catching up with your last mints. Wait for them to confirm (about 10 minutes), then try again.`;

export const mineName = async (
  deps: RegisterDeps,
  rawName: string,
  signal: AbortSignal,
  onProgress: (p: Progress) => void,
): Promise<MintStepResult[]> => {
  const name = rawName.trim().toLowerCase();
  if (!OPNS_CHARSET.test(name)) throw new Error('Names use a-z, 0-9 and - only');
  const mineChar = deps.mineChar ?? defaultMineChar;
  const mint = deps.mint ?? mintStep;
  const load = deps.load ?? loadNode;
  const tree = deps.tree;

  // Already minted by us (maybe unconfirmed, so the indexer doesn't know yet): nothing to do.
  if (tree?.isOurs(name)) return [];
  if (await isTaken(deps.fetch, name)) throw new NameTakenError(name);
  const indexed = await fetchMineNode(deps.fetch, name);
  // The overlay already has a node for the whole name and it is not ours: someone (or another of our machines)
  // mined it and the name index has not caught up. Taken, not "catching up".
  if (indexed && indexed.domain === name) throw new NameTakenError(name);

  const steps: MintStepResult[] = [];
  const maxLost = deps.maxLostRaces ?? MAX_LOST_RACES;
  let lost = 0;
  /**
   * Our mint `race.txid` can never confirm: drop it and every mint of ours built on it, tell the caller (re-queue
   * those names, release their inputs) and count it against this name when it was this name's mint.
   */
  const dropRace = async (race: Race, own: boolean) => {
    const gone = tree!.dropLost(race.txid);
    const byUs = tree!.hasTx(race.by);
    deps.log?.(
      `Lost the race for name-tree node ${race.parent.slice(0, 12)}…: ${byUs ? 'another mint of ours' : "someone else's tx"} ${race.by.slice(0, 12)}… spent it, ` +
        `so our mint ${race.txid.slice(0, 12)}…${gone.names.length ? ` (${gone.names.join(', ')})` : ''} can never confirm. Dropped ${gone.txids.length} mint(s); rebuilding from the live tree.`,
    );
    const hadSteps = steps.length;
    for (let k = steps.length - 1; k >= 0; k--) if (gone.txids.includes(steps[k].txid)) steps.splice(k, 1);
    const mine = own || steps.length < hadSteps;
    await deps.onLostRace?.({ name, txid: race.txid, parent: race.parent, by: race.by, txids: gone.txids, names: gone.names, own: mine });
    if (mine && ++lost >= maxLost) throw new LostRaceError(name, lost, race.by);
  };
  /** A cached start node whose mint lost its race is dropped and the start resolved again from the indexer. */
  const freshStart = async (start: Start | null) => {
    for (let k = 0; start && !start.fromIndexer && start.txid && tree && k < 8; k++) {
      const race = await findLostRace(deps.fetch, tree, start.txid);
      if (!race) break;
      await dropRace(race, false);
      start = await resolveStart(deps, name, await fetchMineNode(deps.fetch, name));
    }
    return start;
  };

  const first = await freshStart(await resolveStart(deps, name, indexed));
  if (!first) throw new Error(indexed ? catchingUp(name) : `No mine-tree node found for "${name}"`);

  const totalChars = name.length - first.domain.length;
  let outpoint = first.outpoint;
  let beefHint = first.beefHint;
  let fromIndexer = first.fromIndexer; // the node came from the overlay (vs our own fresh/cached child)
  let retries = 0;
  // The cached start node, while we are still on it: if the chain has never seen its tx it is a ghost.
  let cached: Start | null = first.fromIndexer ? null : first;
  let ghosts = 0;
  const now = deps.now ?? Date.now;

  while (true) {
    if (signal.aborted) throw new MiningCancelled();
    let node: LoadedNode;
    try {
      node = await load(deps.ctx, outpoint, beefHint);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const c = cached;
      if (c?.txid && tree && c.outpoint === outpoint && ghosts < 5) {
        // Lost race first: no need to wait GHOST_MS when the chain shows another tx holding its parent node.
        const race = await findLostRace(deps.fetch, tree, c.txid);
        if (race) {
          ghosts++;
          await dropRace(race, false);
          const next = await freshStart(await resolveStart(deps, name, await fetchMineNode(deps.fetch, name)));
          if (!next) throw new Error(catchingUp(name));
          outpoint = next.outpoint;
          beefHint = next.beefHint;
          fromIndexer = next.fromIndexer;
          cached = next.fromIndexer ? null : next;
          continue;
        }
      }
      if (!c?.txid || !tree || c.outpoint !== outpoint || ghosts >= 5 || !isUnknownTx(msg)) throw e;
      if (now() - (c.at ?? now()) < GHOST_MS || !(await txMissing(deps.fetch, c.txid))) throw e;
      deps.log?.(`Cached node "${c.domain}" (${c.txid.slice(0, 12)}…) never reached the chain: dropping it and starting from the indexer`);
      tree.forget(c.txid);
      ghosts++;
      const next = await resolveStart(deps, name, await fetchMineNode(deps.fetch, name));
      if (!next) throw new Error(catchingUp(name));
      outpoint = next.outpoint;
      beefHint = next.beefHint;
      fromIndexer = next.fromIndexer;
      cached = next.fromIndexer ? null : next;
      continue;
    }
    cached = null;
    const domain = node.state.domain;
    if (!name.startsWith(domain)) throw new Error(`Tree node "${domain}" isn't a prefix of "${name}"`);
    if (domain === name) break;
    const char = name.charCodeAt(domain.length);
    if (isCharClaimed(node.state.claimed, char)) {
      // This node already has our next char mined (e.g. it is the restated parent of our own unconfirmed mint
      // and the cache / indexer pointed back at it). Mining it again fails the covenant: go to the child.
      const child = childOf(node, domain + name[domain.length]);
      // The claimed char completes the name and we hold nothing for it: the name is somebody's already.
      if (domain.length + 1 === name.length && !tree?.isOurs(name)) throw new NameTakenError(name);
      if (!child || tree?.isSpent(child)) {
        // The claiming mint may be an EARLIER version of this node (see findChildBackwards), or its child may have
        // been extended since: find the child, bring it up to its live head and carry on from there.
        const childDomain = domain + name[domain.length];
        const found = child ?? (await findChildBackwards(deps.fetch, node, childDomain));
        if (found && retries++ < 6) {
          const live = await liveIndexed(deps, { outpoint: found, domain: childDomain });
          outpoint = live?.outpoint ?? found;
          beefHint = live?.beef;
          fromIndexer = true;
          continue;
        }
        // A claimed char on a node the overlay handed us, and no child of ours: someone else (or another of our
        // machines) mined it and the name index has not caught up. Taken, not "catching up" (14 Oct 2026: the
        // laptop spent 90 minutes retrying names the Mac mini had already minted).
        if (fromIndexer && !tree?.isOurs(name)) throw new NameTakenError(name);
        throw new Error(catchingUp(name));
      }
      if (retries++ >= 3) throw new Error(catchingUp(name));
      outpoint = child;
      beefHint = node.beef;
      fromIndexer = false;
      continue;
    }
    const charIndex = Math.max(0, domain.length - first.domain.length);
    const remainingAfter = name.length - domain.length - 1;

    const { nonce, hash } = await mineChar(node.state.pow, char, signal, (tried, rate) =>
      onProgress({
        phase: 'mining',
        domain,
        charIndex,
        charsTotal: totalChars,
        tried,
        rate,
        etaSeconds:
          rate > 0 ? Math.max(0, EXPECTED_HASHES - tried) / rate + (remainingAfter * EXPECTED_HASHES) / rate : Infinity,
      }),
    );
    if (signal.aborted) throw new MiningCancelled();

    // Re-check the tree right before broadcasting.
    if (await isTaken(deps.fetch, name)) throw new NameTakenError(name);
    if (fromIndexer) {
      const live = await fetchMineNode(deps.fetch, name);
      const usable = live && !tree?.isSpent(live.outpoint);
      if (usable && live.domain === domain && live.outpoint !== node.outpoint) {
        // Someone spent our node (mined another char from it). Seed changed: re-mine from the new node.
        outpoint = live.outpoint;
        beefHint = undefined;
        continue;
      }
      if (usable && live.domain.length > domain.length) {
        // Someone extended the tree along our path; continue from their node.
        outpoint = live.outpoint;
        beefHint = undefined;
        continue;
      }
    }

    onProgress({ phase: 'broadcasting', domain, charIndex, charsTotal: totalChars, tried: 0, rate: 0, etaSeconds: 0 });
    let step: MintStepResult;
    const lockTo = deps.lockTo?.(domain + String.fromCharCode(char));
    try {
      try {
        step = await mint(deps.ctx, node, char, nonce, hash, lockTo);
      } catch (e) {
        // The wallet refused its OWN stored row for the node (24 Nov 2026, "he*"): not a spend, not the chain lagging.
        // Repair the row and try the same mint once more (the PoW is still good for this node).
        if (!isStoredInputRejection(e)) throw e;
        const fixed = deps.fixNodeRow ? await deps.fixNodeRow(node).catch(() => [] as NodeRowFix[]) : [];
        deps.log?.(
          `Wallet refused name-tree node ${node.outpoint}: ${e instanceof Error ? e.message : String(e)}` +
            (fixed.includes('spent')
              ? ' (spent on chain)'
              : fixed.length
                ? ` (repaired its stored row: ${fixed.join(', ')}; retrying)`
                : ''),
        );
        // Spent on chain: a real double spend after all, handled below like any other.
        if (fixed.includes('spent')) throw new Error(`Name-tree node ${node.outpoint} is already spent on chain`);
        if (!fixed.length) throw new StoredNodeRowError(node.outpoint, e);
        try {
          step = await mint(deps.ctx, node, char, nonce, hash, lockTo);
        } catch (e2) {
          if (isStoredInputRejection(e2)) throw new StoredNodeRowError(node.outpoint, e2);
          throw e2;
        }
      }
    } catch (e) {
      if (e instanceof StoredNodeRowError || !isDoubleSpend(e)) throw e;
      const nodeTxid = node.outpoint.split(/[._]/)[0];
      if (tree?.hasTx(nodeTxid)) {
        // The node is an output of one of OUR mints. If that mint lost the race for its own parent it can never
        // confirm: drop it (and what we built on it) and rebuild from the live tree instead of "catching up".
        const race = await findLostRace(deps.fetch, tree, nodeTxid);
        if (race) {
          await dropRace(race, true);
          if (await isTaken(deps.fetch, name)) throw new NameTakenError(name);
          const next = await freshStart(await resolveStart(deps, name, await fetchMineNode(deps.fetch, name)));
          if (!next || retries++ >= 6) throw new Error(catchingUp(name));
          outpoint = next.outpoint;
          beefHint = next.beefHint;
          fromIndexer = next.fromIndexer;
          cached = next.fromIndexer ? null : next;
          continue;
        }
      } else if (tree) {
        // Someone else's node, refused as spent: if the chain shows a tx that isn't ours holding it, our mint lost
        // that race (the wallet already failed it and released its inputs). Count it; give up after maxLost.
        const s = await spentByTx(deps.fetch, node.outpoint);
        if (s && s !== 'unspent' && !tree.hasTx(s.txid)) {
          deps.log?.(`Lost the race for name-tree node ${node.outpoint.slice(0, 12)}… ("${domain}") to ${s.txid.slice(0, 12)}…; rebuilding from its new head`);
          await deps.onLostRace?.({ name, parent: node.outpoint, by: s.txid, txids: [], names: [], own: true });
          if (++lost >= maxLost) {
            tree.markSpent(node.outpoint);
            throw new LostRaceError(name, lost, s.txid);
          }
        }
      }
      // That node is gone (spent by someone, maybe our own unconfirmed mint): never try it again.
      tree?.markSpent(node.outpoint);
      if (await isTaken(deps.fetch, name)) throw new NameTakenError(name);
      const head = await followForward(deps.fetch, node.outpoint);
      if (head !== node.outpoint && retries++ < 6) {
        outpoint = head;
        beefHint = undefined;
        fromIndexer = true;
        continue;
      }
      const next = await resolveStart(deps, name, await fetchMineNode(deps.fetch, name));
      if (retries++ >= 3 || !next || next.outpoint === node.outpoint) throw new Error(catchingUp(name));
      outpoint = next.outpoint;
      beefHint = next.beefHint;
      fromIndexer = next.fromIndexer;
      continue;
    }
    tree?.record(node.outpoint, domain, step);
    steps.push(step);
    if (step.newDomain === name) break;
    outpoint = step.childOutpoint;
    beefHint = step.tx ? Transaction.fromAtomicBEEF(step.tx).toBEEF() : undefined;
    fromIndexer = !beefHint;
  }
  onProgress({
    phase: 'done',
    domain: name,
    charIndex: totalChars,
    charsTotal: totalChars,
    tried: 0,
    rate: 0,
    etaSeconds: 0,
  });
  return steps;
};

/** Poll the overlay until the name's origin is indexed (i.e. the mint was accepted). */
export const waitForOrigin = async (
  f: Fetch,
  name: string,
  signal: AbortSignal,
  timeoutMs = 180_000,
  everyMs = 5000,
) => {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (signal.aborted) return false;
    if (await isTaken(f, name).catch(() => false)) return true;
    await new Promise((r) => setTimeout(r, everyMs));
  }
  return false;
};

export const formatEta = (s: number) => {
  if (!Number.isFinite(s)) return 'estimating…';
  if (s < 60) return `~${Math.max(1, Math.round(s))}s`;
  if (s < 3600) return `~${Math.round(s / 60)} min`;
  return `~${(s / 3600).toFixed(1)} h`;
};
