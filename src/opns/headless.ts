/**
 * Wiring for `bwalletx opns …`: the agent account's own BRC-100 wallet (the CLI's local wallet-toolbox store,
 * keys decrypted into memory only), the 1Sat indexer, the multi-core miner and the batch runner (batch.ts).
 * Non-custodial: the account is the owner's own agent sub-account; nothing passes through a bWalletX server.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { Beef, P2PKH, PrivateKey, SatoshisPerKilobyte, Transaction, type WalletInterface } from '@bsv/sdk';
import { broadcast, rawTx, utxos } from '../wallet.js';
import { cancelOpnsListing, listOpns, sellOpns, sendOpns, type OneSatContext } from '@1sat/actions';
import { brc100Account, withdrawFrom } from '../brc100Actions.js';
import { bsvUsd } from '../market.js';
import { allStopped, appendLog, home, readConfig } from '../store.js';
import {
  applyLostRace,
  buildQueue,
  HEARTBEAT_MS,
  mergeState,
  newState,
  parseNameList,
  progressLine,
  reportHtml,
  runHeadless,
  summarise,
  type RunResult,
  type State,
} from './batch.js';
import { benchmark, getThreads, setThreads } from './miner.js';
import { estimateMintFee, fetchMineNode, type LoadedNode } from './opnsMint.js';
import { repairNodeRow } from './nodeRow.js';
import { MAX_LOST_RACES, mineName, type LostRace, type Progress } from './opnsRegister.js';
import { appendLedger, ledgerNames, ownerCheck, retractLedger } from './opnsOwner.js';
import { describeRelease, releaseDeadMints, scanLostRaces, type ReleaseReport } from './lostRace.js';
import { fileKV, OpnsTree } from './opnsTree.js';
import { indexerFetch, type Fetch } from './services.js';
import { describeRepair } from './proofRepair.js';
import { beefDepthHelp, describeSync, retryOnBeefDepth } from './proofSync.js';
import type { AgentWallet } from '../brc100.js';
import {
  findAfterCancel,
  idOfOutput,
  isListedOutput,
  listAllPaged,
  loadRelistProgress,
  nameOfOutput,
  planRelist,
  remaining,
  saveRelistProgress,
  summariseRelist,
  unlistedIdFor,
} from './opnsOutputs.js';
import { gateAction } from '../gate.js';
import { fastRelist, MAX_FAST_BATCH } from './fastRelist.js';
import { tierUsd, usdToSats } from './batch.js';

const safe = (s: string) => s.replace(/[^\w.-]/g, '_');
export const statePath = (account: string) => join(home(), `opns-batch-${safe(account)}.json`);
export const reportPath = (account: string) => join(home(), `opns-batch-${safe(account)}.html`);
export const treePath = (account: string) => join(home(), `opns-tree-${safe(account)}.json`);

/** OpNS node script is ~5,975 bytes; per-character fee at 100 sat/kB (bWalletX estimateMintFee). */
export const NODE_SCRIPT_LEN = 6000;
/** Real mint txs measure ~18.6 kB and pay ~1,920 sats (e.g. 2408659c…ef22, 24 Oct 2026). The script-size
 *  estimate is ~1,881 sats, so this raises the per-character figure by ~3.7%; budgets and ETAs use the higher. */
export const MEASURED_MINT_FEE_SATS = 1_950;
export const PER_CHAR_SATS = Math.max(estimateMintFee(NODE_SCRIPT_LEN), MEASURED_MINT_FEE_SATS);
/** One OrdLock v2 listing tx (name input + funding + change) — bWalletX OPNS_LIST_FEE_ESTIMATE. */
export const LIST_FEE_SATS = 200;

export const loadState = (account: string): State | null => {
  try {
    const s = JSON.parse(readFileSync(statePath(account), 'utf8')) as State;
    return s?.v === 1 && Array.isArray(s.items) ? s : null;
  } catch {
    return null;
  }
};

let lastReport = 0;
export const saveState = (s: State, force = false) => {
  writeFileSync(statePath(s.account), JSON.stringify(s), { mode: 0o600 });
  // The HTML page is cosmetic: at most every 5 s (big lists).
  if (force || Date.now() - lastReport > 5000) {
    lastReport = Date.now();
    writeFileSync(reportPath(s.account), reportHtml(s), { mode: 0o600 });
  }
};

const readList = (file: string) => {
  const r = parseNameList(readFileSync(file, 'utf8'));
  return { file, ...r };
};

const accountName = (a?: string) => {
  const n = a ?? readConfig().defaultAccount ?? Object.keys(readConfig().accounts)[0];
  if (!n) throw new Error('No accounts yet. Run `bwalletx key import <file>`.');
  return n;
};

/** Lists → queue, merged with a saved job when there is one. No network. */
export const prepare = (o: {
  account?: string;
  files: string[];
  vault?: string;
  gift?: string;
  to?: string;
  payTo?: string;
  budgetSats?: number;
  fresh?: boolean;
  prune?: boolean;
  listsOnly?: boolean;
}) => {
  const account = accountName(o.account);
  const lists = o.files.map(readList);
  const vault = o.vault ? readList(o.vault) : null;
  const gift = o.gift ? readList(o.gift) : null;
  if ((vault?.names.length || gift?.names.length) && !o.to && !loadState(account)?.to)
    throw new Error('--vault/--gift names are locked to your ordinals address: give it with --to <address>');
  const invalid = [...lists, ...(vault ? [vault] : []), ...(gift ? [gift] : [])].flatMap((l) => l.invalid.map((n) => `${l.file}: ${n}`));
  const queue = buildQueue(
    lists.map((l) => l.names),
    vault?.names,
    gift?.names,
    o.listsOnly,
  );
  const saved = o.fresh ? null : loadState(account);
  const state = saved
    ? mergeState(saved, queue, { to: o.to, payTo: o.payTo, budgetSats: o.budgetSats }, o.prune)
    : newState(account, queue, { to: o.to, payTo: o.payTo, budgetSats: o.budgetSats ?? 0 });
  if (!(state.budgetSats > 0)) throw new Error('Give a spending limit with --budget <sats> (it is remembered for later runs).');
  return { account, state, invalid };
};

/** The toolbox has no timeout of its own: a stuck provider socket used to hang the whole run silently. */
const BEEF_TIMEOUT_MS = 60_000;
export const withTimeout = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what}: timed out after ${ms / 1000} s`)), ms);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });

/** Toolbox (CommonJS) services for node BEEF, converted to the ESM SDK the OpNS code uses. */
const require = createRequire(import.meta.url);
export const oneSatServices = () => {
  const toolbox = require('@bsv/wallet-toolbox') as typeof import('@bsv/wallet-toolbox');
  const s = new toolbox.Services('main');
  return {
    // A node we broadcast seconds ago may not be at the toolbox providers yet: try for ~2 minutes before giving up.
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

/** Every output in the OpNS basket (paged: the wallet can hold more than one 10,000-output page). */
export const allOpns = (ctx: OneSatContext) =>
  listAllPaged((offset, limit) => listOpns.execute(ctx, { includeTags: true, includeCustomInstructions: true, limit, offset }));

/**
 * Fetch merkle proofs for the wallet's unproven txs before spending (read-only; once per command). Without it a
 * long run of change-spending txs that are long mined still counts as unproven and createAction fails with
 * "Maximum BEEF depth exceeded".
 */
export const syncFirst = async (w: Pick<AgentWallet, 'syncProofs'>, log: (l: string) => void = (l) => console.error(l)) => {
  if (!w.syncProofs) return;
  try {
    log(describeSync(await w.syncProofs()));
  } catch (e) {
    log(`Proof sync skipped: ${e instanceof Error ? e.message : String(e)}`);
  }
};

/** Stored-row repair for mineName when the wallet's storage is local SQLite (a remote store can't be patched here). */
const fixNodeRowFor = (db: AgentWallet['db']) => (db ? (n: LoadedNode) => repairNodeRow(db, n.tx, n.vout) : undefined);

/** For retryOnBeefDepth: sync proofs (errors swallowed; the retry reports the real failure). */
const syncer = (w: Pick<AgentWallet, 'syncProofs'>) => (w.syncProofs ? () => w.syncProofs!().catch(() => undefined) : undefined);

const failMsg = (e: unknown) => beefDepthHelp(e instanceof Error ? e.message : String(e));

/** The wallet's OPNS-basket id for a name that is ours and not listed (bWalletX opnsBuy.ts opnsIdFor). */
const opnsIdFor = async (ctx: OneSatContext, name: string): Promise<string | undefined> => {
  const r = await listOpns.execute(ctx, { names: [name], includeTags: true, limit: 50 });
  for (const o of r.outputs) {
    if (!o.tags?.includes(`name:${name}`) || isListedOutput(o)) continue;
    return idOfOutput(o);
  }
  // Outputs returned by a cancelled listing carry no name: tag; their name is in customInstructions.
  return unlistedIdFor(await allOpns(ctx), name);
};

const listedIn = async (ctx: OneSatContext, name: string) => {
  const r = await listOpns.execute(ctx, { names: [name], includeTags: true, limit: 50 });
  return r.outputs.some((o) => o.tags?.includes(`name:${name}`) && o.tags.some((t) => t.startsWith('ordlock')));
};

export type MintOptions = {
  account?: string;
  files: string[];
  vault?: string;
  gift?: string;
  to?: string;
  payTo?: string;
  budgetSats?: number;
  threads?: number;
  fresh?: boolean;
  quiet?: boolean;
  /** Drop pending names that are not in these lists (so another machine can take them). */
  prune?: boolean;
  /** Vault/gift files route only; they add no names (a second machine). */
  listsOnly?: boolean;
  /** Called on every batch update (the PC miner's local status page). */
  onProgress?: (s: State, p?: Progress & { name: string }) => void;
  /** Lost races for one name (another miner spent its tree node first) before it is given up. Default 3. */
  maxLostRaces?: number;
};

export async function opnsMint(o: MintOptions): Promise<RunResult> {
  const { account, state, invalid } = prepare(o);
  if (invalid.length) console.error(`Ignored ${invalid.length} invalid name(s): ${invalid.slice(0, 10).join(', ')}${invalid.length > 10 ? '…' : ''}`);
  if (o.threads) setThreads(o.threads);
  saveState(state, true);

  const { name, keys, b, w } = await brc100Account(account);
  w.startMonitor();
  const ctx: OneSatContext = { wallet: w.wallet as unknown as WalletInterface, chain: 'main', services: oneSatServices(), dataDir: home(), isBaseWallet: true };
  const f = indexerFetch();
  const tree = new OpnsTree(fileKV(treePath(name)), 'tree');

  // Pick up BSV sent to the account's own addresses since the last run (nothing leaves the account).
  const funded = await b.fundFromPayAddress(w, keys).catch(() => null);
  if (funded?.moved) appendLog(name, { at: Date.now(), action: 'brc100-fund', detail: `Moved ${funded.sats} sats into the BRC-100 wallet`, usd: 0 });

  let rate = 0;
  let rateAt = 0;
  const ctl = new AbortController();
  let interrupts = 0;
  const onSig = () => {
    interrupts++;
    if (interrupts === 1) {
      console.error('\nStopping after the current step (saved; run the same command to resume). Ctrl-C again to quit now.');
      ctl.abort();
    } else process.exit(130);
  };
  process.on('SIGINT', onSig);
  process.on('SIGTERM', onSig);

  const runStart = Date.now();
  let lastLine = 0;
  const tty = process.stdout.isTTY && !o.quiet;
  // Every wait says what it is waiting for on its own line (the progress line above it keeps updating in place).
  let lastLog = Date.now();
  let doing = 'starting';
  const log = (msg: string) => {
    lastLog = Date.now();
    if (o.quiet) return;
    const stamp = new Date().toTimeString().slice(0, 8);
    if (tty) process.stdout.write(`\r\x1b[2K${stamp} ${msg}\n`);
    else console.log(`${stamp} ${msg}`);
  };
  // Anything that blocks without a loud wait of its own (a wallet call, a provider socket) still shows up.
  const heartbeat = setInterval(() => {
    if (Date.now() - lastLog >= HEARTBEAT_MS) log(`Still working: ${doing} (no news for ${Math.round((Date.now() - lastLog) / 1000)} s)`);
  }, HEARTBEAT_MS);
  heartbeat.unref();
  // A proof the wallet took from a block that lost a reorg makes every new mint fail ("merged Beef failed
  // validation"): check the stored proofs against the chain before mining (read-only lookups, nothing broadcast).
  doing = 'fetching wallet proofs';
  await syncFirst(w, log);
  if (w.repairProofs) {
    doing = 'checking wallet proofs';
    const r = await w.repairProofs().catch((e: unknown) => {
      log(`Proof check skipped: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    });
    if (r) log(describeRepair(r));
  }
  const maxLostRaces = o.maxLostRaces ?? MAX_LOST_RACES;
  // A mint of ours lost the race for its tree node: its names leave the ledger and the wallet lets go of its inputs.
  const afterLostRace = async (e: LostRace) => {
    if (!e.txids.length) return;
    appendLog(name, { at: Date.now(), action: 'opns-lost-race', detail: `${e.txids.join(',')} lost ${e.parent} to ${e.by ?? '?'} (${e.names.join(', ')})`, usd: 0 });
    try {
      retractLedger(home(), e.names, `lost race, ${name}`);
    } catch {
      /* the ledger is a convenience */
    }
    if (!w.db) return;
    const r = await releaseDeadMints(w.db, e.txids).catch((err: unknown) => {
      log(`Couldn't release the dead mint's inputs (run \`bwalletx opns repair -a ${name}\` later): ${err instanceof Error ? err.message : String(err)}`);
      return null;
    });
    if (r) log(describeRelease(r));
  };
  try {
    const res = await runHeadless(
      {
        fetch: f,
        mine: (n, lockTo, signal, onProgress, opts) =>
          mineName(
            {
              ctx,
              fetch: f,
              tree,
              lockTo,
              log,
              fixNodeRow: fixNodeRowFor(w.db),
              maxLostRaces: opts?.maxLostRaces,
              onLostRace: async (e) => {
                await opts?.onLostRace?.(e);
                await afterLostRace(e);
              },
            },
            n,
            signal,
            onProgress,
          ),
        maxLostRaces,
        log,
        repairProofs: w.repairProofs,
        list: async (n, sats) => {
          const id = await opnsIdFor(ctx, n);
          if (!id) throw new Error(`"${n}" not found in the agent wallet`);
          const r = await sellOpns.execute(ctx, { id, price: sats, ...(state.payTo ? { payAddress: state.payTo } : {}) });
          if (r.error || !r.txid) throw new Error(String(r.error ?? 'Listing failed'));
          await w.sendWaiting();
          appendLog(name, { at: Date.now(), action: 'opns-list', detail: `${n} for ${sats} sats ${r.txid}`, usd: 0 });
          return r.txid;
        },
        isListed: (n) => listedIn(ctx, n),
        rate: async () => {
          if (!rate || Date.now() - rateAt > 10 * 60_000) {
            rate = await bsvUsd();
            rateAt = Date.now();
          }
          return rate;
        },
        charsNeeded: async (n) => {
          const local = tree.best(n);
          const idx = await fetchMineNode(f, n).catch(() => null);
          const d = [local?.domain, idx && !tree.isSpent(idx.outpoint) ? idx.domain : undefined].filter((x): x is string => typeof x === 'string');
          return d.length ? n.length - Math.max(...d.map((x) => x.length)) : null;
        },
        isOurs: (n) => tree.isOurs(n),
        // "Ours" = our records (the shared ledger + every miner state here) or this account's BRC-100 wallet, never
        // addresses (bWalletX locks each name to a fresh derived address).
        takenOwner: ownerCheck({
          fetch: f,
          ledger: () => ledgerNames(home()),
          inWallet: async (n) => !!(await opnsIdFor(ctx, n)) || (await listedIn(ctx, n)),
        }),
        onMinted: (n) => {
          try {
            appendLedger(home(), [n], `minted by ${name}`);
          } catch {
            /* the ledger is a convenience; never stop a run over it */
          }
        },
        balance: () => b.walletBalance(w),
        stopped: () => allStopped() || !!readConfig().accounts[name]?.stopped,
        perCharSats: PER_CHAR_SATS,
        listFeeSats: LIST_FEE_SATS,
        save: (s) => saveState(s),
        onWait: (line) => {
          doing = line;
          lastLog = Date.now(); // a timed wait is progress, not a stall
          if (o.quiet) return;
          if (tty) process.stdout.write(`\r\x1b[2K${line.slice(0, (process.stdout.columns || 160) - 1)}`);
        },
        onUpdate: (s, p) => {
          o.onProgress?.(s, p);
          const cur = s.items.find((it) => it.status === 'mining');
          doing = p ? `${p.phase} "${p.name}" (${p.domain || '…'})` : cur ? `"${cur.name}"${cur.note ? `: ${cur.note.slice(0, 100)}` : ''}` : 'between names';
          if (p?.phase === 'mining') lastLog = Date.now(); // hashing is visible progress
          if (o.quiet) return;
          const now = Date.now();
          if (p && now - lastLine < 500) return;
          lastLine = now;
          const line = progressLine(s, p);
          if (tty) process.stdout.write(`\r\x1b[2K${line.slice(0, (process.stdout.columns || 160) - 1)}`);
          else if (!p) console.log(line);
        },
      },
      state,
      ctl.signal,
    );
    clearInterval(heartbeat);
    saveState(res.state, true);
    if (tty) process.stdout.write('\n');
    for (const it of res.state.items)
      if (it.doneAt && it.doneAt >= runStart && it.txids.length)
        appendLog(name, { at: it.doneAt, action: 'opns-mint', detail: `${it.name} (${it.route}) ${it.txids.join(',')}`, usd: 0 });
    return res;
  } finally {
    process.off('SIGINT', onSig);
    process.off('SIGTERM', onSig);
    await w.sendWaiting().catch(() => undefined);
    await w.close();
  }
}

export function opnsStatus(account?: string) {
  const n = accountName(account);
  const s = loadState(n);
  if (!s) return null;
  return { account: n, state: statePath(n), report: reportPath(n), stopped: s.stopped, waiting: s.waiting, to: s.to, payTo: s.payTo, ...summarise(s), threads: getThreads() };
}

/**
 * Give the owner everything back: unsold listings are cancelled, every name left in the agent wallet is sent to
 * `to`, then (unless namesOnly) the remaining sats are withdrawn to `payTo ?? to`.
 */
/** Cancel the sale listings of the named OpNS names and send them to `to` (reserved brands/countries/cities: owner, 14 Oct 2026). */
export async function opnsUnlist(o: { account?: string; names: string[]; to: string; dryRun?: boolean }) {
  const { name, w } = await brc100Account(accountName(o.account));
  w.startMonitor();
  await syncFirst(w);
  const ctx: OneSatContext = { wallet: w.wallet as unknown as WalletInterface, chain: 'main', services: oneSatServices(), dataDir: home(), isBaseWallet: true };
  const want = new Set(o.names.map((n) => n.trim().toLowerCase()).filter(Boolean));
  const out: { name: string; action: string; txid?: string; error?: string }[] = [];
  try {
    // Listing outputs carry no name: tag; the name lives in customInstructions (as @1sat/actions nameFromOutput reads it).
    const outputs = await allOpns(ctx);
    const nameOf = nameOfOutput;
    const seen = new Set<string>();
    for (const o2 of outputs) {
      const nm = nameOf(o2);
      if (!want.has(nm) || seen.has(nm) || !o2.tags?.some((t) => t.startsWith('ordlock'))) continue;
      seen.add(nm);
      let id = o2.tags?.find((t) => t.startsWith('id:'))?.slice(3) ?? o2.outpoint;
      if (o.dryRun) {
        out.push({ name: nm, action: 'would unlist and send' });
        continue;
      }
      try {
        const c = await retryOnBeefDepth(() => cancelOpnsListing.execute(ctx, { id }), syncer(w));
        if (c.error) throw new Error(String(c.error));
        out.push({ name: nm, action: 'unlisted', txid: c.txid });
        await w.sendWaiting();
        // The returned output has no name: tag either; find it by the cancel txid, waiting for the wallet to ingest it.
        const back = await findAfterCancel(() => allOpns(ctx), String(c.txid), { poke: () => w.sendWaiting() });
        const backId = back ? idOfOutput(back) : await opnsIdFor(ctx, nm);
        if (!backId) {
          // Never fall back to the spent listing id: `opns send` finishes this once the output shows up.
          out[out.length - 1] = { name: nm, action: 'unlisted (send pending)', txid: c.txid };
          continue;
        }
        id = backId;
        const s = await retryOnBeefDepth(() => sendOpns.execute(ctx, { id, address: o.to }), syncer(w));
        if (s.error || !s.txid) throw new Error(String(s.error ?? 'send failed'));
        out.push({ name: nm, action: 'sent', txid: s.txid });
        appendLog(name, { at: Date.now(), action: 'opns-unlist', detail: `${nm} → ${o.to} ${s.txid}`, usd: 0 });
      } catch (e) {
        out.push({ name: nm, action: 'failed', error: failMsg(e) });
      }
    }
    for (const nm of want) if (!seen.has(nm)) out.push({ name: nm, action: 'not listed here' });
    const listings = outputs.filter((o2) => o2.tags?.some((t) => t.startsWith('ordlock'))).length;
    out.unshift({ name: '(wallet)', action: `${outputs.length} OpNS outputs, ${listings} listed for sale` });
    await w.sendWaiting();
    return { account: name, names: out };
  } finally {
    await w.close();
  }
}
/** Fast relist: fetch proofs after this many txs. */
export const FAST_SYNC_EVERY = 6;

export const relistPath = (account: string) => join(home(), `opns-relist-${safe(account)}.json`);

export type RelistOptions = {
  account?: string;
  /** Only these names (premium/offer names are relisted only when named here). */
  names?: string[];
  all?: boolean;
  minLen?: number;
  maxLen?: number;
  dryRun?: boolean;
  /** Pause between names (ms), default 3 s (0.5 s with fast). */
  everyMs?: number;
  /** One tx per name (or per batch): spend the old listing's cancel branch straight into the new listing. */
  fast?: boolean;
  /** With fast: names per tx (1..MAX_FAST_BATCH). */
  batch?: number;
  log?: (line: string) => void;
  /** tests: replaces the fast relist tx builder/sender */
  fastRelistFn?: typeof fastRelist;
};

/**
 * Move our OrdLock listings to the current tier price: for each one whose on-chain price differs, cancel it and
 * list it again with the same sellOpns call the batch uses. Sequential, paced, gated as $0 list actions (kill
 * switch, rate limit), and resumable: progress is in ~/.bwalletx/opns-relist-<account>.json.
 */
export async function opnsRelist(o: RelistOptions) {
  if (!o.all && !o.names?.length) throw new Error('Pass --file <names> or --all');
  const log = o.log ?? ((l: string) => console.log(l));
  const { name, w } = await brc100Account(accountName(o.account));
  w.startMonitor();
  await syncFirst(w, log);
  const ctx: OneSatContext = { wallet: w.wallet as unknown as WalletInterface, chain: 'main', services: oneSatServices(), dataDir: home(), isBaseWallet: true };
  const path = relistPath(name);
  const progress = loadRelistProgress(path, name);
  const payTo = loadState(name)?.payTo;
  const only = o.names?.length ? new Set(o.names.map((n) => n.trim().toLowerCase()).filter(Boolean)) : undefined;
  const results: { name: string; action: string; txid?: string; error?: string }[] = [];
  try {
    const rate = await bsvUsd();
    const outputs = await allOpns(ctx);
    const plan = planRelist(outputs, rate, { only, minLen: o.minLen, maxLen: o.maxLen });
    const todo = remaining(plan.change, progress);
    const pending = Object.keys(progress.pending).filter((n) => !progress.done[n] && (!only || only.has(n)));
    const summary = {
      account: name,
      rate,
      outputs: outputs.length,
      listed: outputs.filter(isListedOutput).length,
      toChange: plan.change.length,
      alreadyDone: plan.change.length - todo.length,
      atTier: plan.same,
      premiumKept: plan.premium.length,
      outOfRange: plan.outOfRange,
      unknownPrice: plan.unknownPrice.length,
      notListed: plan.notListed,
      pendingRelist: pending,
      byLength: summariseRelist(todo, rate),
      progress: path,
      stoppedBy: undefined as string | undefined,
    };
    if (o.dryRun) return { ...summary, dryRun: true, results };
    const stop = () => allStopped() || !!readConfig().accounts[name]?.stopped;
    const gate = () => {
      const g = gateAction(name, { kind: 'list', token: 'opns', usd: 0 });
      if (!g.ok) return `Refused: ${g.reason}`;
      if (g.paper) return 'Paper mode: nothing is signed';
      return null;
    };
    const listAt = async (nm: string, id: string) => {
      const sats = usdToSats(tierUsd(nm), rate);
      const r = await retryOnBeefDepth(() => sellOpns.execute(ctx, { id, price: sats, ...(payTo ? { payAddress: payTo } : {}) }), syncer(w), log);
      if (r.error || !r.txid) throw new Error(String(r.error ?? 'Listing failed'));
      await w.sendWaiting();
      progress.done[nm] = { txid: r.txid, at: Date.now(), sats };
      delete progress.pending[nm];
      saveRelistProgress(path, progress);
      appendLog(name, { at: Date.now(), action: 'opns-list', detail: `${nm} relisted for ${sats} sats ${r.txid}`, usd: 0 });
      results.push({ name: nm, action: `relisted at ${sats} sats`, txid: r.txid });
    };
    const pause = () => new Promise((r) => setTimeout(r, o.everyMs ?? (o.fast ? 500 : 3_000)));
    // Names cancelled on an earlier run whose new listing never went out.
    for (const nm of pending) {
      if (stop()) break;
      const refused = gate();
      if (refused) return { ...summary, stoppedBy: refused, results };
      try {
        const id = unlistedIdFor(await allOpns(ctx), nm);
        if (!id) throw new Error(`cancel ${progress.pending[nm].cancelTxid} not in the wallet yet; run again later`);
        await listAt(nm, id);
      } catch (e) {
        results.push({ name: nm, action: 'failed', error: failMsg(e) });
      }
      await pause();
    }
    let i = 0;
    if (o.fast) {
      const size = Math.max(1, Math.min(MAX_FAST_BATCH, Math.floor(o.batch ?? 1)));
      const send = o.fastRelistFn ?? fastRelist;
      let sent = 0;
      for (let k = 0; k < todo.length; k += size) {
        if (stop()) return { ...summary, stoppedBy: 'stopped (bwalletx resume)', results };
        const chunk = todo.slice(k, k + size);
        for (const it of chunk) {
          const refused = gate();
          if (refused) return { ...summary, stoppedBy: refused, results };
          log(`[${++i}/${todo.length}] ${it.name}: ${it.oldSats} → ${it.newSats} sats ($${it.newUsd})`);
        }
        try {
          const r = await retryOnBeefDepth(() => send(ctx, chunk.map((it) => ({ id: it.id, price: it.newSats })), { payFallback: payTo }), syncer(w), log);
          await w.sendWaiting();
          for (const it of chunk) {
            progress.done[it.name] = { txid: r.txid, at: Date.now(), sats: it.newSats };
            appendLog(name, { at: Date.now(), action: 'opns-list', detail: `${it.name} relisted (fast) for ${it.newSats} sats ${r.txid}`, usd: 0 });
            results.push({ name: it.name, action: `relisted at ${it.newSats} sats`, txid: r.txid });
          }
          saveRelistProgress(path, progress);
        } catch (e) {
          const error = failMsg(e);
          for (const it of chunk) results.push({ name: it.name, action: 'failed', error });
        }
        await pause();
        // Each fast tx spends the last one's change: pick up proofs for whatever has been mined so the unproven
        // chain stays under the wallet's BEEF depth limit (12).
        if (++sent % FAST_SYNC_EVERY === 0) await syncFirst(w, log);
      }
      await w.sendWaiting();
      return { ...summary, results };
    }
    for (const it of todo) {
      if (stop()) return { ...summary, stoppedBy: 'stopped (bwalletx resume)', results };
      const refused = gate();
      if (refused) return { ...summary, stoppedBy: refused, results };
      log(`[${++i}/${todo.length}] ${it.name}: ${it.oldSats} → ${it.newSats} sats ($${it.newUsd})`);
      try {
        const c = await retryOnBeefDepth(() => cancelOpnsListing.execute(ctx, { id: it.id }), syncer(w), log);
        if (c.error || !c.txid) throw new Error(String(c.error ?? 'cancel failed'));
        progress.pending[it.name] = { cancelTxid: c.txid, at: Date.now() };
        saveRelistProgress(path, progress);
        appendLog(name, { at: Date.now(), action: 'list-cancel', detail: `${it.name} (relist) ${c.txid}`, usd: 0 });
        await w.sendWaiting();
        const back = await findAfterCancel(() => allOpns(ctx), c.txid, { poke: () => w.sendWaiting() });
        const id = back ? idOfOutput(back) : await opnsIdFor(ctx, it.name);
        if (!id) {
          results.push({ name: it.name, action: 'unlisted (relist pending)', txid: c.txid });
          continue;
        }
        const refused2 = gate();
        if (refused2) return { ...summary, stoppedBy: refused2, results };
        await listAt(it.name, id);
      } catch (e) {
        results.push({ name: it.name, action: 'failed', error: failMsg(e) });
      }
      await pause();
    }
    await w.sendWaiting();
    return { ...summary, results };
  } finally {
    await w.close();
  }
}

export async function opnsSweep(o: { account?: string; to: string; payTo?: string; namesOnly?: boolean; keepListed?: boolean }) {
  const { name, b, w } = await brc100Account(accountName(o.account));
  w.startMonitor();
  await syncFirst(w);
  const ctx: OneSatContext = { wallet: w.wallet as unknown as WalletInterface, chain: 'main', services: oneSatServices(), dataDir: home(), isBaseWallet: true };
  const out: { name: string; action: string; txid?: string; error?: string }[] = [];
  try {
    for (const o2 of await allOpns(ctx)) {
      const nm = nameOfOutput(o2) || o2.outpoint;
      let id = idOfOutput(o2);
      try {
        if (o2.tags?.some((t) => t.startsWith('ordlock'))) {
          if (o.keepListed) continue;
          const c = await retryOnBeefDepth(() => cancelOpnsListing.execute(ctx, { id }), syncer(w));
          if (c.error) throw new Error(String(c.error));
          out.push({ name: nm, action: 'unlisted', txid: c.txid });
          await w.sendWaiting();
          const back = await findAfterCancel(() => allOpns(ctx), String(c.txid), { poke: () => w.sendWaiting() });
          const backId = back ? idOfOutput(back) : await opnsIdFor(ctx, nm);
          if (!backId) {
            out[out.length - 1] = { name: nm, action: 'unlisted (send pending)', txid: c.txid };
            continue;
          }
          id = backId;
        }
        const s = await retryOnBeefDepth(() => sendOpns.execute(ctx, { id, address: o.to }), syncer(w));
        if (s.error || !s.txid) throw new Error(String(s.error ?? 'send failed'));
        out.push({ name: nm, action: 'sent', txid: s.txid });
        appendLog(name, { at: Date.now(), action: 'opns-sweep', detail: `${nm} → ${o.to} ${s.txid}`, usd: 0 });
      } catch (e) {
        out.push({ name: nm, action: 'failed', error: failMsg(e) });
      }
    }
    await w.sendWaiting();
    let sats: { txid?: string; sats: number } | null = null;
    if (!o.namesOnly) {
      const have = await b.walletBalance(w);
      if (have > 1000) {
        sats = await withdrawFrom(name, w, { amount: 'all', address: o.payTo ?? o.to, have, rate: await bsvUsd(), relay: b.relayToArc });
      }
    }
    return { account: name, names: out, sats };
  } finally {
    await w.close();
  }
}

export async function opnsBench(seconds = 8, threads?: number) {
  const r = await benchmark(seconds, threads ?? getThreads());
  const secsPerChar = r.rate > 0 ? 2 ** 22 / r.rate : Infinity;
  return { ...r, mhs: r.rate / 1e6, secsPerChar };
}

/** For the runbook / plan: funding needed for a set of lists (chars from a quick local estimate). */
export const fundingFor = (chars: number, listed: number) => chars * PER_CHAR_SATS + listed * LIST_FEE_SATS;

/**
 * Where a vault/gift name minted by this job sits: the 1-sat output of its last mint tx that pays the account's own
 * ordinals address (P2PKH followed by the inscription envelope). Those outputs are outside the BRC-100 wallet's
 * baskets, so sendOpns cannot see them; WhatsOnChain does not index them by address either.
 */
const giftOutpoint = async (account: string, nm: string, ordAddress: string): Promise<{ tx: Transaction; vout: number } | null> => {
  const st = loadState(account);
  const it = st?.items.find((i) => i.name === nm && i.status === 'done');
  const txid = it?.txids.at(-1);
  if (!txid) return null;
  const tx = Transaction.fromHex(await rawTx(txid));
  const p2pkh = new P2PKH().lock(ordAddress).toHex();
  const vout = tx.outputs.findIndex((o) => o.satoshis === 1 && o.lockingScript.toHex().startsWith(p2pkh));
  return vout < 0 ? null : { tx, vout };
};

/** Send named OpNS names from the agent account to one address (gifts: owner, 13 Oct 2026). Listed names are skipped. */
export async function opnsSend(o: { account?: string; names: string[]; to: string; dryRun?: boolean }) {
  const { name, keys, b, w } = await brc100Account(accountName(o.account));
  w.startMonitor();
  await syncFirst(w);
  const ctx: OneSatContext = { wallet: w.wallet as unknown as WalletInterface, chain: 'main', services: oneSatServices(), dataDir: home(), isBaseWallet: true };
  const ordKey = PrivateKey.fromWif(keys.ordPk);
  const payKey = PrivateKey.fromWif(keys.payPk);
  const ordAddress = ordKey.toAddress();
  const payAddress = payKey.toAddress();
  const out: { name: string; action: string; txid?: string; error?: string }[] = [];
  // Fee coins come from the pay address. The minter moved everything into the BRC-100 wallet, so top it up from
  // there once (a few thousand sats) and wait for the coin to show.
  const feeCoins = async () => {
    let coins = (await utxos(payAddress)).filter((u) => u.value > 1);
    if (coins.length) return coins;
    if (o.dryRun) return coins;
    const have = await b.walletBalance(w);
    const rate = await bsvUsd();
    const topUp = await withdrawFrom(name, w, { amount: (5000 / 1e8) * rate, address: payAddress, have, rate, relay: b.relayToArc });
    for (let i = 0; i < 12 && !coins.length; i++) {
      await new Promise((r) => setTimeout(r, 5000));
      coins = (await utxos(payAddress)).filter((u) => u.value > 1);
    }
    if (!coins.length) throw new Error(`fee top-up ${topUp?.txid ?? ''} not visible yet; try again in a minute`);
    return coins;
  };
  try {
    for (const raw of o.names) {
      const nm = raw.trim().toLowerCase();
      try {
        const id = await opnsIdFor(ctx, nm);
        if (id) {
          if (o.dryRun) {
            out.push({ name: nm, action: 'would send (wallet basket)' });
            continue;
          }
          const s = await retryOnBeefDepth(() => sendOpns.execute(ctx, { id, address: o.to }), syncer(w));
          if (s.error || !s.txid) throw new Error(String(s.error ?? 'send failed'));
          out.push({ name: nm, action: 'sent', txid: s.txid });
          appendLog(name, { at: Date.now(), action: 'opns-send', detail: `${nm} → ${o.to} ${s.txid}`, usd: 0 });
          continue;
        }
        const g = await giftOutpoint(name, nm, ordAddress);
        if (!g) throw new Error('not in this account (or listed for sale)');
        const coins = await feeCoins();
        if (o.dryRun) {
          out.push({ name: nm, action: `would send ${g.tx.id('hex')}.${g.vout} (fee from ${coins.length} coin(s) at ${payAddress})` });
          continue;
        }
        const tx = new Transaction();
        tx.addInput({ sourceTransaction: g.tx, sourceOutputIndex: g.vout, unlockingScriptTemplate: new P2PKH().unlock(ordKey) });
        const c = coins.sort((x, y) => y.value - x.value)[0];
        tx.addInput({ sourceTransaction: Transaction.fromHex(await rawTx(c.tx_hash)), sourceOutputIndex: c.tx_pos, unlockingScriptTemplate: new P2PKH().unlock(payKey) });
        tx.addOutput({ lockingScript: new P2PKH().lock(o.to), satoshis: 1 });
        tx.addOutput({ lockingScript: new P2PKH().lock(payAddress), change: true });
        await tx.fee(new SatoshisPerKilobyte(100));
        await tx.sign();
        const txid = await broadcast(tx);
        out.push({ name: nm, action: 'sent', txid });
        appendLog(name, { at: Date.now(), action: 'opns-send', detail: `${nm} → ${o.to} ${txid}`, usd: 0 });
      } catch (e) {
        out.push({ name: nm, action: 'failed', error: failMsg(e) });
      }
    }
    await w.sendWaiting();
    return { account: name, names: out };
  } finally {
    await w.close();
  }
}

export type OpnsRepairResult = {
  account: string;
  dryRun: boolean;
  /** Mints of ours that lost the race for their tree node (with the mints built on them). */
  races: { txid: string; parent: string; by: string; txids: string[]; names: string[] }[];
  /** Batch names put back in the queue / given up. */
  requeued: string[];
  gaveUp: string[];
  /** The batch was paused waiting for confirmations: cleared. */
  clearedWait?: string;
  wallet?: ReleaseReport;
  walletError?: string;
};

/**
 * `bwalletx opns repair`: clear a batch stuck behind a mint that lost the race for its tree node (12 Dec 2026, "wa*").
 * Finds every such mint in the tree cache (asks WhatsOnChain who spent each parent node), drops it and the mints
 * built on it, puts their names back in the batch queue (or gives them up after maxLostRaces), clears the batch's
 * "waiting for confirmations" pause, retracts the names from the ledger and has the wallet release the dead txs'
 * inputs. Nothing is signed or broadcast. --dry-run only reports.
 */
export async function opnsRepair(o: { account?: string; dryRun?: boolean; maxLostRaces?: number; fetch?: Fetch } = {}): Promise<OpnsRepairResult> {
  const name = accountName(o.account);
  const tree = new OpnsTree(fileKV(treePath(name)), 'tree');
  const f = o.fetch ?? indexerFetch(4);
  const dryRun = !!o.dryRun;
  const races = await scanLostRaces(f, tree, { dryRun });
  const out: OpnsRepairResult = { account: name, dryRun, races, requeued: [], gaveUp: [] };
  let state = loadState(name);
  if (state) {
    for (const r of races) {
      const a = applyLostRace(state, r, { perCharSats: PER_CHAR_SATS, listFeeSats: LIST_FEE_SATS, maxLostRaces: o.maxLostRaces });
      state = a.state;
      out.requeued.push(...a.requeued.map((j) => a.state.items[j].name));
      out.gaveUp.push(...a.gaveUp);
    }
    if (state.waiting) {
      out.clearedWait = state.waiting.name;
      state = { ...state, waiting: undefined };
    }
    if (!dryRun && (races.length || out.clearedWait)) saveState(state, true);
  }
  if (dryRun || !races.length) return out;
  const names = races.flatMap((r) => r.names);
  try {
    retractLedger(home(), names, `lost race, ${name} (opns repair)`);
  } catch {
    /* the ledger is a convenience */
  }
  appendLog(name, { at: Date.now(), action: 'opns-repair', detail: `dropped ${races.reduce((n, r) => n + r.txids.length, 0)} lost-race mints (${names.join(', ')})`, usd: 0 });
  try {
    const { w } = await brc100Account(name);
    try {
      if (w.db) out.wallet = await releaseDeadMints(w.db, races.flatMap((r) => r.txids));
      else out.walletError = 'this wallet has no local storage to release inputs from';
    } finally {
      await w.close();
    }
  } catch (e) {
    out.walletError = e instanceof Error ? e.message : String(e);
  }
  return out;
}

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
