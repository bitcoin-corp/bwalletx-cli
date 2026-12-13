/**
 * Headless OpNS batch minter (owner, approved 13 Oct 2026): `bwalletx opns mint <lists…>`.
 *
 * One agent account is funded once; every name in the lists is mined unattended from that account only:
 *   - lists are parsed like bWalletX (parseNameList), merged, deduped and sorted alphabetically so a prefix is
 *     mined before the names that extend it (orderForMinting) and its characters are reused;
 *   - every name is re-checked right before it is mined (taken → skipped; ours already → kept);
 *   - names in the --vault / --gift lists are locked straight to the owner's ordinals address (--to) and never
 *     listed; every other name stays in the agent account and is listed with OrdLock v2 at its length tier;
 *   - spending stays within --budget: the run stops cleanly before a name that would go over it;
 *   - the queue is saved after every change (~/.bwalletx/opns-batch-<account>.json), so a crash or Ctrl-C
 *     resumes exactly where it stopped. Characters already mined are reused through the mine-tree cache.
 *
 * Pure logic here (testable with mocks); the wallet and network glue is in headless.ts.
 */
import { LostRaceError, MAX_LOST_RACES, MiningCancelled, NameTakenError, type LostRace, type Progress } from './opnsRegister.js';
import type { OwnerVerdict } from './opnsOwner.js';
import { EXPECTED_HASHES } from './opnsPow.js';
import { badBeefHelp, describeRepair, isBadBeef, type RepairResult } from './proofRepair.js';
import { isTaken, OPNS_CHARSET } from './opnsMint.js';
import type { Fetch } from './services.js';
import { WOC } from '../market.js';

// ---- lists --------------------------------------------------------------------------------------------

export type ParsedList = { names: string[]; invalid: string[] };

/** bWalletX opnsBatch.ts parseNameList: one name per line or comma/space separated; `#` comments; @/$ dropped. */
export const parseNameList = (text: string): ParsedList => {
  const names: string[] = [];
  const seen = new Set<string>();
  const invalid: string[] = [];
  const tokens = text.split(/\r?\n/).flatMap((line) => line.replace(/#.*$/, '').split(/[\s,;]+/));
  for (const raw of tokens) {
    const n = raw
      .trim()
      .toLowerCase()
      .replace(/^[@$]+/, '');
    if (!n) continue;
    if (!OPNS_CHARSET.test(n)) {
      if (!invalid.includes(n)) invalid.push(n);
    } else if (!seen.has(n)) {
      seen.add(n);
      names.push(n);
    }
  }
  return { names, invalid };
};

/**
 * Valuable names first (owner, 13 Oct 2026: the full job takes ~11 days, so the best names must exist on day one):
 * by `rank` (vault and gift 0, then the lists in the order given), alphabetical within a rank so every prefix
 * comes before the names that extend it (abc < abcd < abcde). No rank = alphabetical only.
 */
export const orderForMinting = (names: string[], rank?: ReadonlyMap<string, number>): string[] => {
  const r = (n: string) => rank?.get(n) ?? Number.MAX_SAFE_INTEGER;
  return [...names].sort((a, b) => r(a) - r(b) || (a < b ? -1 : a > b ? 1 : 0));
};

/** Rank for orderForMinting: vault and gift names 0, then each name's first list (1, 2, …). */
export const mintRanks = (lists: string[][], vault: string[] = [], gift: string[] = []): Map<string, number> => {
  const rank = new Map<string, number>();
  for (const n of [...vault, ...gift]) rank.set(n, 0);
  lists.forEach((l, i) => l.forEach((n) => rank.has(n) || rank.set(n, i + 1)));
  return rank;
};

export type Route = 'sell' | 'vault' | 'gift';

/**
 * The whole job: names from all lists (vault and gift lists are minted too), deduped and sorted. A name in the
 * vault or gift list is routed there even when it also appears in a sale list.
 */
export const buildQueue = (lists: string[][], vault: string[] = [], gift: string[] = [], listsOnly = false): { name: string; route: Route }[] => {
  const v = new Set(vault);
  const g = new Set(gift);
  // listsOnly (a second machine): the vault/gift files only decide where a name goes; they add no names.
  const all = new Set<string>(listsOnly ? lists.flat() : [...lists.flat(), ...vault, ...gift]);
  return orderForMinting([...all], mintRanks(lists, vault, gift)).map((name) => ({ name, route: g.has(name) ? 'gift' : v.has(name) ? 'vault' : 'sell' }));
};

// ---- prices -------------------------------------------------------------------------------------------

/** Listing tier by length (owner, 22 Oct): 5+ chars $10, 4 chars $50, 3 chars $100, 1–2 chars $500. */
export const tierUsd = (name: string): number =>
  name.length >= 5 ? 10 : name.length === 4 ? 50 : name.length === 3 ? 100 : 500; // owner, 22 Oct 2026

/** Whole sats for `usd` at `rate` USD/BSV, rounded up so the seller never gets less than asked. */
export const usdToSats = (usd: number, rate: number): number => {
  if (!(rate > 0)) throw new Error('No BSV price');
  return Math.ceil((usd / rate) * 1e8);
};

// ---- state --------------------------------------------------------------------------------------------

export type ItemStatus = 'pending' | 'mining' | 'done' | 'skipped' | 'mine' | 'error';
export type Item = {
  name: string;
  route: Route;
  status: ItemStatus;
  txids: string[];
  /** Characters mined for this name in this job. */
  chars?: number;
  /** Sale names: true once listed, false when listing failed (retried at the end of each run). */
  listed?: boolean;
  listTxid?: string;
  priceUsd?: number;
  priceSats?: number;
  note?: string;
  doneAt?: number;
  /** Races for this name's tree node lost to other miners; at the run's limit the name is given up (moved past). */
  lostRaces?: number;
};

export type State = {
  v: 1;
  account: string;
  /** Owner's ordinals address: vault/gift names are locked to it. */
  to?: string;
  /** Where sale proceeds go (OrdLock v2 pay address). Default: the agent account. */
  payTo?: string;
  budgetSats: number;
  spentSats: number;
  createdAt: number;
  updatedAt: number;
  /** Seconds spent per mined character so far (mining + broadcast), for the ETA. */
  secsTotal: number;
  charsTotal: number;
  items: Item[];
  /** Why the last run stopped. */
  stopped?: string;
  /** Set while the run is paused for the name tree to catch up (cleared when it resumes). */
  waiting?: { name: string; since: number; until: number; reason: string };
};

export const newState = (
  account: string,
  queue: { name: string; route: Route }[],
  o: { to?: string; payTo?: string; budgetSats: number },
  now = Date.now(),
): State => ({
  v: 1,
  account,
  to: o.to,
  payTo: o.payTo,
  budgetSats: o.budgetSats,
  spentSats: 0,
  createdAt: now,
  updatedAt: now,
  secsTotal: 0,
  charsTotal: 0,
  items: queue.map((q) => ({ ...q, status: 'pending' as const, txids: [] })),
});

/**
 * Resume: a saved job plus (maybe) new lists. Finished items keep their result; new names are added pending,
 * in alphabetical order; routes follow the latest --vault/--gift lists for names not yet minted.
 * A name that was mid-mine when the process died starts again (its mined characters are reused).
 */
export const mergeState = (
  saved: State,
  queue: { name: string; route: Route }[],
  o: { to?: string; payTo?: string; budgetSats?: number },
  prune = false,
): State => {
  const byName = new Map(saved.items.map((i) => [i.name, i]));
  // --prune: names still to do that are not in these lists leave this job (another machine takes them).
  if (prune) {
    const keep = new Set(queue.map((q) => q.name));
    for (const [n, i] of byName) if (!keep.has(n) && i.status !== 'done' && i.status !== 'skipped') byName.delete(n);
  }
  // The new queue's order wins (it is already ranked); names only in the saved job go after it.
  const rank = new Map(queue.map((q, i) => [q.name, i]));
  for (const q of queue) {
    const cur = byName.get(q.name);
    if (!cur) byName.set(q.name, { ...q, status: 'pending', txids: [] });
    else if (cur.status === 'pending' || cur.status === 'mining' || cur.status === 'error') byName.set(q.name, { ...cur, route: q.route });
  }
  const items = orderForMinting([...byName.keys()], rank).map((n) => {
    const i = byName.get(n)!;
    return i.status === 'mining' ? { ...i, status: 'pending' as const } : i;
  });
  return {
    ...saved,
    to: o.to ?? saved.to,
    payTo: o.payTo ?? saved.payTo,
    budgetSats: o.budgetSats ?? saved.budgetSats,
    items,
    stopped: undefined,
  };
};

export type Summary = {
  total: number;
  done: number;
  vaulted: number;
  listed: number;
  notListed: number;
  skipped: number;
  pending: number;
  spentSats: number;
  budgetSats: number;
  txs: number;
  secsPerChar: number | null;
  etaSeconds: number | null;
};

/** Counts + ETA. ETA = remaining names × average characters per name so far × observed seconds per character. */
export const summarise = (s: State, hashRate?: number): Summary => {
  const by = (f: (i: Item) => boolean) => s.items.filter(f).length;
  const pending = by((i) => i.status === 'pending' || i.status === 'mining' || (i.status === 'error' && !gaveUp(i)));
  const minedItems = s.items.filter((i) => (i.chars ?? 0) > 0);
  const charsPerName = minedItems.length ? s.charsTotal / minedItems.length : null;
  const secsPerChar = s.charsTotal > 0 ? s.secsTotal / s.charsTotal : hashRate ? EXPECTED_HASHES / hashRate : null;
  return {
    total: s.items.length,
    done: by((i) => i.status === 'done' || i.status === 'mine'),
    vaulted: by((i) => (i.status === 'done' || i.status === 'mine') && i.route !== 'sell'),
    listed: by((i) => i.listed === true),
    notListed: by((i) => i.route === 'sell' && i.listed === false),
    skipped: by((i) => i.status === 'skipped'),
    pending,
    spentSats: s.spentSats,
    budgetSats: s.budgetSats,
    txs: s.items.reduce((a, i) => a + i.txids.length + (i.listTxid ? 1 : 0), 0),
    secsPerChar,
    etaSeconds: secsPerChar !== null ? pending * (charsPerName ?? 1.5) * secsPerChar : null,
  };
};

// ---- the run ------------------------------------------------------------------------------------------

export type MineOpts = {
  /** A race for a tree node was lost (re-queue the names whose mints died). */
  onLostRace?: (e: LostRace) => void | Promise<void>;
  /** Lost races left for this name before the miner gives it up (LostRaceError). */
  maxLostRaces?: number;
};

export type MineFn = (
  name: string,
  lockTo: (newDomain: string) => string | undefined,
  signal: AbortSignal,
  onProgress: (p: Progress) => void,
  opts?: MineOpts,
) => Promise<{ txid: string; newDomain: string }[]>;

export type RunDeps = {
  fetch: Fetch;
  mine: MineFn;
  /** Lists one name from the agent account for `sats` (OrdLock v2), returns the txid. */
  list: (name: string, sats: number) => Promise<string>;
  /** The name is already listed by the agent account (a refused listing may still have gone out). */
  isListed: (name: string) => Promise<boolean>;
  /** USD per BSV, live. */
  rate: () => Promise<number>;
  /** Characters still to mine for `name` (deepest node we can mine from), null when unknown. */
  charsNeeded: (name: string) => Promise<number | null>;
  /** Ours already (minted earlier, maybe unconfirmed): never mined twice. */
  isOurs: (name: string) => boolean;
  /**
   * A name that looks taken: is it ours? 'ours' = our records (ledger / wallet) say we minted it, 'theirs' = a
   * pre-2024 holder, 'unverified' = can't tell. Optional; without it every taken name is skipped as before.
   */
  takenOwner?: (name: string) => Promise<OwnerVerdict>;
  /** Called after a name is minted (append it to the shared "ours" ledger). */
  onMinted?: (name: string) => void;
  /** Spendable sats in the agent account (stop before a name it can't pay for). */
  balance?: () => Promise<number>;
  /** Kill switch (bwalletx stop / account stopped). */
  stopped?: () => boolean;
  perCharSats: number;
  listFeeSats: number;
  save: (s: State) => void;
  onUpdate: (s: State, p?: Progress & { name: string }) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** A live (overwritable) line while paused for the name tree, e.g. "waiting for confirmations… resuming in 04:12". */
  onWait?: (line: string) => void;
  /** A line saying what the run is waiting for; called at least every HEARTBEAT_MS during every wait. */
  log?: (msg: string) => void;
  /** Re-prove wallet proofs from orphaned blocks; called when the wallet refuses its own BEEF (proofRepair.ts). */
  repairProofs?: () => Promise<RepairResult>;
  /** Lost races for one name before it is given up (default MAX_LOST_RACES). */
  maxLostRaces?: number;
};

/** A name given up after losing `max` races: never retried in this job (start a new job to try it again). */
export const gaveUp = (it: Item, max = MAX_LOST_RACES) => it.status === 'error' && (it.lostRaces ?? 0) >= max;

/**
 * Mints of ours died in a lost race (txids). Every item that counted one of them as minted goes back to pending (its
 * spend, characters and any listing built on the dead inscription are taken back), or is given up once it has lost
 * `maxLostRaces`. `skip` = the item being mined right now (its own count is kept by the run). Pure.
 */
export const applyLostRace = (
  s: State,
  e: Pick<LostRace, 'txids' | 'names' | 'by' | 'parent'>,
  o: { perCharSats: number; listFeeSats: number; maxLostRaces?: number; skip?: number },
): { state: State; requeued: number[]; gaveUp: string[] } => {
  const max = o.maxLostRaces ?? MAX_LOST_RACES;
  const dead = new Set(e.txids);
  const names = new Set(e.names);
  const requeued: number[] = [];
  const given: string[] = [];
  let spent = s.spentSats;
  let chars = s.charsTotal;
  const items = s.items.map((it, j) => {
    if (j === o.skip) return it;
    const lostTx = it.txids.filter((t) => dead.has(t));
    const claimed = it.status === 'done' || it.status === 'mine';
    if (!lostTx.length && !(claimed && names.has(it.name))) return it;
    const lostRaces = (it.lostRaces ?? 0) + 1;
    spent -= lostTx.length * o.perCharSats + (it.listTxid ? o.listFeeSats : 0);
    chars -= lostTx.length;
    const by = e.by ? ` to ${e.by.slice(0, 12)}…` : '';
    const base = {
      ...it,
      txids: it.txids.filter((t) => !dead.has(t)),
      chars: Math.max(0, (it.chars ?? 0) - lostTx.length),
      listed: undefined,
      listTxid: undefined,
      priceUsd: undefined,
      priceSats: undefined,
      doneAt: undefined,
      lostRaces,
    };
    if (lostRaces >= max) {
      given.push(it.name);
      return { ...base, status: 'error' as const, note: `Gave up after ${lostRaces} lost races: another miner keeps spending the name-tree node under it (last${by})` };
    }
    requeued.push(j);
    return { ...base, status: 'pending' as const, note: `Lost the race for name-tree node ${e.parent.slice(0, 12)}…${by}; its mint can never confirm, re-queued` };
  });
  return { state: { ...s, items, spentSats: Math.max(0, spent), charsTotal: Math.max(0, chars) }, requeued, gaveUp: given };
};

/** How often a wait says what it is waiting for. */
export const HEARTBEAT_MS = 30_000;

/** Sleep `ms`, saying `what` (with the time left) every HEARTBEAT_MS. Returns early on abort. */
export const loudSleep = async (
  sleep: (ms: number) => Promise<void>,
  ms: number,
  what: string,
  signal: AbortSignal,
  log?: (msg: string) => void,
) => {
  for (let left = ms; left > 0 && !signal.aborted; left -= HEARTBEAT_MS) {
    log?.(`${what} (${Math.ceil(left / 1000)} s left)`);
    await sleep(Math.min(HEARTBEAT_MS, left));
  }
};

export type RunResult = { stopped: 'finished' | 'cancelled' | 'budget' | 'funds' | 'killed' | 'error'; error?: string; state: State };

/** Broadcast refusals worth one more try (bWalletX opnsSell.ts isRetryableListError). */
export const isRetryableListError = (msg: string) =>
  /REVIEW_ACTIONS|require review|missing.?inputs|orphan|double|conflict|not found|timeout|fetch/i.test(msg);
/** Network trouble while mining a name: wait and retry the name instead of stopping the night's run. */
// "must be valid transaction on chain" / "not found": a parent we just broadcast has not reached that provider yet
// (13 Oct 2026: it stopped the run on bitcoin3d although the txid was on chain minutes later).
export const isTransient = (msg: string) =>
  /fetch failed|timeout|timed out|ECONN|ENOTFOUND|EAI_AGAIN|socket|\b(?:429|50[234])\b|must be valid transaction|not found|unknown tx|bad gateway|unavailable|rate limit|still catching up/i.test(
    msg,
  );

/**
 * The wallet refuses a transaction whose unconfirmed ancestry is deeper than 12 ("Maximum BEEF depth exceeded.
 * Limit is 12"). Mints under one prefix chain off each other (each restates the parent), so a dozen names
 * sharing a prefix inside one block window hit it (14 Oct 2026: it stopped the run on "ghana" after ten in a
 * row). Nothing is wrong: the next block resets the depth. So wait for a block, then try the name again.
 */
export const isDepthLimit = (msg: string) => /Maximum BEEF depth/i.test(msg);
const BLOCK_POLL_MS = 30_000;
const BLOCK_WAIT_MAX_MS = 30 * 60_000;
const DEPTH_WAITS = 3;

/** Resolves when WhatsOnChain reports a new block (or after BLOCK_WAIT_MAX_MS / abort). */
export const waitForNextBlock = async (
  f: Fetch,
  sleep: (ms: number) => Promise<void>,
  signal: AbortSignal,
  maxMs = BLOCK_WAIT_MAX_MS,
  pollMs = BLOCK_POLL_MS,
  log?: (msg: string) => void,
): Promise<boolean> => {
  const height = async () => {
    const r = await f(`${WOC}/chain/info`).catch(() => null);
    const j = r?.ok ? ((await r.json().catch(() => null)) as { blocks?: number } | null) : null;
    return typeof j?.blocks === 'number' ? j.blocks : null;
  };
  const start = await height();
  for (let waited = 0; waited < maxMs && !signal.aborted; waited += pollMs) {
    log?.(`Waiting for the next block (height ${start ?? '?'}, ${Math.round(waited / 60_000)} of ${Math.round(maxMs / 60_000)} min)`);
    await sleep(pollMs);
    const h = await height();
    if (start === null || (h !== null && h > start)) return true;
  }
  return false;
};

/** Errors that clear by themselves after a block: worth another go later in the same run. */
export const isRevisitable = (msg: string) => /still catching up|must be valid transaction|not found|unknown tx|BEEF depth/i.test(msg);
const REVISIT_MS = 15 * 60_000;
const REVISITS = 3;
/** A name still waiting for confirmations after this long is set aside (revisited later) so one stuck name can't hold up the run. */
export const TREE_GIVEUP_MS = 60 * 60_000;
/** ...or after this many tree waits in a row on it (2 + 4 + 8 min ≈ 15 min; 19 Oct 2026: "jackpot" blocked the run for over an hour). */
export const TREE_WAITS = 3;
/** Block waits per run when ten names in a row fail on holds (chain lag behind our own mints) before giving up. */
export const BLOCK_PAUSES = 12;

/**
 * The name tree is behind our own unconfirmed mints ("still catching up", waiting for confirmations, an
 * unconfirmed parent, a too-long mempool chain). Nothing is broken: wait and retry the SAME name. These never
 * count toward the ten-in-a-row stop (18 Oct 2026: "seychelles" streak ended a multi-day run).
 */
export const isTreeWait = (msg: string) =>
  /still catching up|catching up with your last mints|wait(ing)? for (them|it|the[a-z ]*)? ?to confirm|waiting for confirmations?|unconfirmed (parent|ancestor|input)|parent (is )?(still )?unconfirmed|too[- ]long[- ]mempool[- ]chain|mempool chain (is )?too long|too many unconfirmed (ancestors|parents)|too-long-mempool-chain/i.test(
    msg,
  );
export const TREE_WAIT_START_MS = 2 * 60_000;
export const TREE_WAIT_MAX_MS = 10 * 60_000;
/** Backoff for the n-th consecutive tree wait on one name (0-based): 2, 4, 8, 10, 10… minutes. */
export const treeWaitMs = (n: number) => Math.min(TREE_WAIT_MAX_MS, TREE_WAIT_START_MS * 2 ** Math.min(n, 10));
const mmss = (ms: number) => {
  const t = Math.max(0, Math.ceil(ms / 1000));
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
};
/** Sleep that returns as soon as `signal` aborts (Ctrl-C), not at the end of the current chunk. */
export const abortableSleep = (sleep: (ms: number) => Promise<void>, ms: number, signal: AbortSignal) =>
  signal.aborted
    ? Promise.resolve()
    : new Promise<void>((resolve) => {
        const done = () => (signal.removeEventListener('abort', done), resolve());
        signal.addEventListener('abort', done, { once: true });
        void sleep(ms).then(done, done);
      });
const TREE_TICK_MS = 1000;

const LIST_RETRIES = 2;
const LIST_RETRY_MS = 5000;
const NAME_RETRIES = 4;
const NAME_RETRY_MS = 30_000;

export const BUDGET_STOP = 'Stopped before going over the budget';

export const runHeadless = async (deps: RunDeps, start: State, signal: AbortSignal): Promise<RunResult> => {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let state: State = { ...start, stopped: undefined, waiting: undefined };
  let failedInARow = 0;
  let hardInARow = 0; // failures in the current streak that aren't holds
  let blockPauses = 0;
  const commit = (patch: Partial<State>) => {
    state = { ...state, ...patch, updatedAt: now() };
    deps.save(state);
    deps.onUpdate(state);
  };
  const set = (i: number, patch: Partial<Item>, extra: Partial<State> = {}) =>
    commit({ ...extra, items: state.items.map((it, j) => (j === i ? { ...it, ...patch } : it)) });
  const end = (stopped: RunResult['stopped'], error?: string): RunResult => {
    commit({ stopped: error ?? stopped, waiting: undefined });
    return { stopped, error, state };
  };
  const budgetLeft = () => state.budgetSats - state.spentSats;

  /** List one sale name with retries; never stops the run (bWalletX: "Minted · not listed"). */
  const listOne = async (i: number) => {
    const it = state.items[i];
    if (it.route !== 'sell' || it.listed === true) return;
    if (deps.listFeeSats > budgetLeft()) return set(i, { listed: false, note: `Not listed: ${BUDGET_STOP.toLowerCase()}` });
    let lastErr = '';
    for (let attempt = 0; attempt <= LIST_RETRIES; attempt++) {
      if (attempt > 0) {
        deps.log?.(`Listing "${it.name}" failed (${lastErr}); trying again in ${(LIST_RETRY_MS * attempt) / 1000} s`);
        await sleep(LIST_RETRY_MS * attempt);
        if (signal.aborted) return;
        if (await deps.isListed(it.name).catch(() => false)) return set(i, { listed: true, note: 'Already listed' });
      }
      try {
        const usd = tierUsd(it.name);
        const sats = usdToSats(usd, await deps.rate());
        const txid = await deps.list(it.name, sats);
        return set(i, { listed: true, listTxid: txid, priceUsd: usd, priceSats: sats, note: undefined }, { spentSats: state.spentSats + deps.listFeeSats });
      } catch (e) {
        lastErr = e instanceof Error ? e.message : String(e);
        if (!isRetryableListError(lastErr)) break;
      }
    }
    set(i, { listed: false, note: `Not listed: ${lastErr}` });
  };

  /**
   * The name looks taken. Our records say we minted it → 'mine'; otherwise 'skipped', "someone else" only for a
   * pre-2024 holder, else "unverified owner". A name minted elsewhere isn't listed from here (not in this wallet).
   */
  const markTaken = async (i: number) => {
    // We lost the race for this name and now it is taken: the other miner has it (our own ledger line for it came
    // from the mint that died, so it can't be trusted here).
    if (state.items[i].lostRaces) return set(i, { status: 'skipped', note: 'Taken by another miner (it won the race for the name-tree node)' });
    if (!deps.takenOwner) return set(i, { status: 'skipped', note: 'Taken by someone else' });
    const v = await deps.takenOwner(state.items[i].name).catch(() => 'unverified' as const);
    if (v === 'ours') return set(i, { status: 'mine', note: 'Already yours (in your names ledger / wallet)' });
    set(i, { status: 'skipped', note: v === 'theirs' ? 'Taken by someone else (held since before 2024)' : 'Taken (unverified owner)' });
  };

  deps.onUpdate(state);
  // Names that failed on a hold ("still catching up": our own unconfirmed mint holds the prefix node) or on a
  // parent the indexer hasn't seen yet clear within a block or two. Re-try them in the same run once
  // REVISIT_MS has passed (14 Oct 2026: 13 such names sat in "error" until the next restart). Each name gets
  // REVISITS goes; the pass jumps back to the earliest one and walks forward again (done names are skipped).
  const failedAt = new Map<number, number>();
  const revisits = new Map<number, number>();
  // Names whose mints died in a lost race (applyLostRace): the pass jumps back to the earliest one.
  const requeue = new Set<number>();
  const maxLost = deps.maxLostRaces ?? MAX_LOST_RACES;
  for (let i = 0; ; i++) {
    if (requeue.size) {
      const first = Math.min(...requeue);
      requeue.clear();
      if (first < i) {
        i = first - 1;
        continue;
      }
    }
    if (i >= state.items.length) {
      // End of the queue with names still set aside: wait until the earliest is due, then go back to it.
      if (!failedAt.size || signal.aborted) break;
      const wait = Math.max(0, Math.min(...failedAt.values()) + REVISIT_MS - now());
      if (wait > 0) {
        deps.log?.(`${failedAt.size} name(s) set aside; retrying them in ${mmss(wait)}`);
        await abortableSleep(sleep, wait, signal);
        if (signal.aborted) return end('cancelled');
      }
      i = -1; // the pass re-starts from the earliest due name (done names are skipped)
      continue;
    }
    const due = [...failedAt].filter(([, t]) => now() - t >= REVISIT_MS).map(([j]) => j);
    if (due.length) {
      for (const j of due) {
        failedAt.delete(j);
        revisits.set(j, (revisits.get(j) ?? 0) + 1);
        set(j, { status: 'pending', note: 'Trying again after a block' });
      }
      const first = Math.min(...due);
      if (first < i) {
        i = first - 1;
        continue;
      }
    }
    const it = state.items[i];
    if (it.status === 'mine' || it.status === 'done') {
      // A crash between mint and listing: list it now.
      if (it.route === 'sell' && it.listed === undefined && !signal.aborted) await listOne(i);
      continue;
    }
    if (it.status === 'skipped') continue;
    if (gaveUp(it, maxLost)) continue;
    if (signal.aborted) return end('cancelled');
    if (deps.stopped?.()) return end('killed', 'Kill switch is on (bwalletx resume to continue)');
    let attempt = 0;
    let treeWaits = 0;
    let depthWaits = 0;
    let beefRepaired = false;
    for (;;) {
      try {
        if (deps.isOurs(it.name)) {
          set(i, { status: 'mine', note: 'Already minted by this account' });
          await listOne(i);
          break;
        }
        if (await isTaken(deps.fetch, it.name)) {
          await markTaken(i);
          break;
        }
        const chars = (await deps.charsNeeded(it.name)) ?? it.name.length;
        const need = chars * deps.perCharSats + (it.route === 'sell' ? deps.listFeeSats : 0);
        if (need > budgetLeft()) {
          set(i, { status: 'pending', note: 'Over the budget' });
          return end('budget', `${BUDGET_STOP}: "${it.name}" needs ~${need} sats, ${Math.max(0, budgetLeft())} left`);
        }
        if (deps.balance) {
          const have = await deps.balance();
          if (have < need) {
            set(i, { status: 'pending', note: 'Account balance too low' });
            return end('funds', `The agent account holds ${have} sats; "${it.name}" needs ~${need}. Add BSV and run again.`);
          }
        }
        set(i, { status: 'mining', note: undefined });
        const t0 = now();
        const lockTo = (d: string) => (d === it.name && it.route !== 'sell' ? state.to : undefined);
        const onLostRace = (e: LostRace) => {
          if (e.own) set(i, { lostRaces: (state.items[i].lostRaces ?? 0) + 1 });
          if (!e.txids.length && !e.names.length) return;
          const r = applyLostRace(state, e, { perCharSats: deps.perCharSats, listFeeSats: deps.listFeeSats, maxLostRaces: maxLost, skip: i });
          commit({ items: r.state.items, spentSats: r.state.spentSats, charsTotal: r.state.charsTotal });
          for (const j of r.requeued) {
            requeue.add(j);
            failedAt.delete(j);
          }
          if (r.requeued.length) deps.log?.(`Re-queued ${r.requeued.map((j) => `"${state.items[j].name}"`).join(', ')}: their mints lost the race for a name-tree node`);
          for (const n of r.gaveUp) deps.log?.(`Gave up on "${n}" after ${maxLost} lost races; moving on`);
        };
        const left = Math.max(1, maxLost - (state.items[i].lostRaces ?? 0));
        const steps = await deps.mine(it.name, lockTo, signal, (p) => deps.onUpdate(state, { ...p, name: it.name }), { onLostRace, maxLostRaces: left });
        const secs = (now() - t0) / 1000;
        set(
          i,
          { status: 'done', txids: [...it.txids, ...steps.map((s) => s.txid)], chars: steps.length, doneAt: now() },
          {
            spentSats: state.spentSats + steps.length * deps.perCharSats,
            secsTotal: state.secsTotal + (steps.length ? secs : 0),
            charsTotal: state.charsTotal + steps.length,
          },
        );
        if (steps.length) {
          deps.onMinted?.(it.name);
          await listOne(i);
        }
        failedInARow = 0;
        hardInARow = 0;
        if (state.waiting) commit({ waiting: undefined });
        break;
      } catch (e) {
        if (e instanceof MiningCancelled || signal.aborted) {
          set(i, { status: 'pending' }, { waiting: undefined });
          return end('cancelled');
        }
        if (e instanceof NameTakenError) {
          await markTaken(i);
          break;
        }
        if (e instanceof LostRaceError) {
          // Never hold the batch on one contested name: give it up, say so, go on to the next.
          set(i, { status: 'error', lostRaces: Math.max(maxLost, state.items[i].lostRaces ?? 0), note: e.message }, { waiting: undefined });
          failedAt.delete(i);
          deps.log?.(`${e.message}; moving on to the next name`);
          break;
        }
        let msg = e instanceof Error ? e.message : String(e);
        if (isBadBeef(msg)) {
          // A proof from an orphaned block poisons every BEEF the wallet builds: repair it and retry this name once.
          // If nothing could be repaired every later name fails the same way, so stop with what to do.
          if (!beefRepaired && deps.repairProofs) {
            beefRepaired = true;
            set(i, { status: 'pending', note: `Repairing wallet proofs after: ${msg}` });
            const r = await deps.repairProofs().catch(() => null);
            if (r) deps.log?.(describeRepair(r));
            if (r && r.updated > 0) continue;
            msg = badBeefHelp(msg, r);
          } else msg = badBeefHelp(msg, null);
          set(i, { status: 'error', note: msg });
          return end('error', `${it.name}: ${msg}`);
        }
        if (isDepthLimit(msg) && depthWaits++ < DEPTH_WAITS) {
          set(i, { status: 'pending', note: `Waiting for the next block: ${msg}` });
          await waitForNextBlock(deps.fetch, sleep, signal, undefined, undefined, deps.log);
          if (signal.aborted) return end('cancelled');
          continue;
        }
        if (isTreeWait(msg)) {
          // Transient: pause, then retry this same name. Not a failure (no streak, no "error" status).
          const n = treeWaits++;
          const ms = treeWaitMs(n);
          const since = state.waiting?.name === it.name ? state.waiting.since : now();
          if (n >= TREE_WAITS || now() - since >= TREE_GIVEUP_MS) {
            // 18 Oct 2026: "cyprus" waited for hours. Set it aside, carry on, come back to it later in the run.
            set(i, { status: 'error', note: `Set aside after ${Math.round((now() - since) / 60_000)} min waiting for confirmations: ${msg}` }, { waiting: undefined });
            deps.log?.(`"${it.name}" still waiting for confirmations after ${n} waits, moving on (will retry later)`);
            if ((revisits.get(i) ?? 0) < REVISITS) failedAt.set(i, now());
            break;
          }
          const until = now() + ms;
          set(i, { status: 'pending', note: `Waiting for confirmations: ${msg}` }, { waiting: { name: it.name, since, until, reason: msg.slice(0, 200) } });
          for (let left = ms; left > 0 && !signal.aborted; left -= TREE_TICK_MS) {
            deps.onWait?.(`waiting for confirmations… resuming "${it.name}" in ${mmss(left)}`);
            if ((ms - left) % HEARTBEAT_MS === 0) deps.log?.(`"${it.name}": waiting for confirmations… resuming in ${mmss(left)} (${msg.slice(0, 120)})`);
            await abortableSleep(sleep, Math.min(TREE_TICK_MS, left), signal);
          }
          if (signal.aborted) {
            set(i, { status: 'pending' }, { waiting: undefined });
            return end('cancelled');
          }
          continue;
        }
        // "Still catching up" is usually the overlay lagging behind our own mints: two quick retries, then move on
        // (the next run retries it); the slow 30/60/90/120 s ladder is for real network trouble.
        const catching = /still catching up/i.test(msg);
        if (isTransient(msg) && attempt++ < (catching ? 2 : NAME_RETRIES)) {
          set(i, { status: 'pending', note: `Retrying after: ${msg}` });
          await loudSleep(sleep, catching ? 10_000 * attempt : NAME_RETRY_MS * attempt, `"${it.name}" retry ${attempt} after: ${msg.slice(0, 120)}`, signal, deps.log);
          if (signal.aborted) return end('cancelled');
          continue;
        }
        // Anything else (covenant check failed locally, wallet refused, …): note it and move on to the next name;
        // the next run retries it. Ten failures in a row means something systemic: stop then (14 Oct 2026: a
        // "still catching up" on one name used to end the whole night's run).
        set(i, { status: 'error', note: msg });
        deps.log?.(`"${it.name}" failed, moving on: ${msg.slice(0, 160)}`);
        if (isRevisitable(msg) && (revisits.get(i) ?? 0) < REVISITS) failedAt.set(i, now());
        if (!isRevisitable(msg)) hardInARow++;
        if (++failedInARow >= 10) {
          // A streak of holds ("still catching up" / depth / unknown tx) is the chain lagging behind our own mints,
          // not breakage: wait for a block and carry on (14 Oct 2026: cyprus streak stopped the run at 887).
          if (hardInARow === 0 && blockPauses++ < BLOCK_PAUSES) {
            set(i, { status: 'error', note: `${msg} (pausing for the next block)` });
            await waitForNextBlock(deps.fetch, sleep, signal, undefined, undefined, deps.log);
            if (signal.aborted) return end('cancelled');
            failedInARow = 0;
            hardInARow = 0;
          } else return end('error', `${it.name}: ${msg} (10 names in a row failed)`);
        }
        break;
      }
    }
  }
  // Sale names whose listing failed earlier: one more try each.
  for (let i = 0; i < state.items.length && !signal.aborted; i++)
    if (state.items[i].route === 'sell' && state.items[i].listed === false) await listOne(i);
  return end(signal.aborted ? 'cancelled' : 'finished');
};

// ---- output -------------------------------------------------------------------------------------------

export const fmtDuration = (s: number | null) => {
  if (s === null || !Number.isFinite(s)) return 'estimating…';
  if (s < 60) return `${Math.max(1, Math.round(s))}s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 48 * 3600) return `${(s / 3600).toFixed(1)} h`;
  return `${(s / 86400).toFixed(1)} days`;
};

export const progressLine = (s: State, p?: Progress & { name: string }) => {
  const m = summarise(s);
  const head = `${m.done + m.skipped}/${m.total} names · ${m.listed} listed · ${m.vaulted} to owner · ${m.skipped} taken · ${m.spentSats.toLocaleString()}/${m.budgetSats.toLocaleString()} sats · ETA ${fmtDuration(m.etaSeconds)}`;
  if (!p) return head;
  const what =
    p.phase === 'mining'
      ? `mining ${p.name} [${p.domain}+${p.name[p.domain.length] ?? ''}] char ${p.charIndex + 1}/${p.charsTotal} ${(p.rate / 1e6).toFixed(1)} MH/s`
      : `${p.phase} ${p.name}`;
  return `${head} · ${what}`;
};

const esc = (v: unknown) => String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** Self-contained progress page (refreshes itself every 30 s while open). */
export const reportHtml = (s: State) => {
  const m = summarise(s);
  const rows = s.items
    .filter((i) => i.status !== 'pending')
    .slice(-2000)
    .reverse()
    .map(
      (i) =>
        `<tr><td>${esc(i.name)}</td><td>${esc(i.route)}</td><td>${esc(i.status)}${i.listed ? ' · listed' : i.listed === false ? ' · not listed' : ''}</td><td>${i.priceUsd ? `$${i.priceUsd}` : ''}</td><td class="tx">${[...i.txids, i.listTxid]
          .filter(Boolean)
          .map((t) => `<a href="https://whatsonchain.com/tx/${esc(t)}">${esc(String(t).slice(0, 8))}</a>`)
          .join(' ')}</td><td>${esc(i.note)}</td></tr>`,
    )
    .join('');
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="30"><title>OpNS batch: ${esc(s.account)}</title>
<style>:root{color-scheme:light dark;--bg:#0b0b0c;--fg:#eee;--mut:#999;--gold:#d4af37}body{margin:0;padding:16px;background:var(--bg);color:var(--fg);font:14px/1.4 system-ui,sans-serif}
h1{font-size:20px;color:var(--gold)}.k{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px;margin:12px 0}.k div{border:1px solid #333;border-radius:8px;padding:8px}.k b{display:block;font-size:20px}
table{width:100%;border-collapse:collapse;font-size:13px}td{border-top:1px solid #222;padding:4px 6px;vertical-align:top}.tx a{color:var(--gold);margin-right:4px}small{color:var(--mut)}</style></head><body>
<h1>OpNS batch · ${esc(s.account)}</h1><small>Updated ${new Date(s.updatedAt).toLocaleString()}${s.waiting ? ` · waiting for confirmations on ${esc(s.waiting.name)} since ${new Date(s.waiting.since).toLocaleString()}` : ''}${s.stopped ? ` · last stop: ${esc(s.stopped)}` : ''}</small>
<div class="k"><div><b>${m.done}/${m.total}</b>names done</div><div><b>${m.listed}</b>listed</div><div><b>${m.vaulted}</b>to owner</div><div><b>${m.skipped}</b>taken, skipped</div><div><b>${m.spentSats.toLocaleString()}</b>of ${m.budgetSats.toLocaleString()} sats</div><div><b>${esc(fmtDuration(m.etaSeconds))}</b>ETA</div></div>
<table><tr><td>name</td><td>route</td><td>status</td><td>price</td><td>txids</td><td>note</td></tr>${rows}</table></body></html>`;
};
