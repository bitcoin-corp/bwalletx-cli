/**
 * BRC-100 mode: an agent account as a full BRC-100 wallet (createAction, signAction, getPublicKey,
 * createSignature, listOutputs, internalizeAction…), built on @bsv/wallet-toolbox with a local
 * SQLite store at ~/.bwalletx/brc100/<account>.sqlite. Standalone accounts only: the keys are
 * decrypted from the key file into memory, never written anywhere.
 *
 * `serve` puts it on http://localhost:3321, the port BRC-100 sites already probe for a desktop
 * wallet (BSV Desktop / Metanet), so any such site can use the agent account. Guard rails:
 *   - only origins on the allowlist get an answer;
 *   - every createAction passes the same gate as `send` (kill switch, daily cap, rate limit,
 *     loaded strategy) for the BSV it would take out of the account, network fee included (local
 *     mode builds noSend first, prices the signed tx, then sends it);
 *   - a site can only send, chain on or abort the noSend builds it made in this serve session;
 *   - every call that spends or signs is logged to ~/.bwalletx/log/<account>.jsonl.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import type { CreateActionArgs, WalletInterface } from '@bsv/sdk';
import type { Wallet } from '@bsv/wallet-toolbox';
import { assertMaySend, gateAction, preBroadcastCheck, sendsStopped, StoppedBeforeSending } from './gate.js';
import { bsvUsd } from './market.js';
import { appendLog, home, readLog, withSpendLock } from './store.js';
import { walletFile } from './held.js';
import { beginSpend, messageOf, phoneProvesNotSent, startSpend, type Spend } from './spend.js';
import { utxos } from './wallet.js';
import type { AgentKeys } from './keyfile.js';
import { repairStaleProofs, type RepairResult } from './proofs/proofRepair.js';
import { syncProofs, type SyncResult } from './proofs/proofSync.js';
import { bearerOf, checkToken, comparisonCode, issueToken } from './servePairing.js';
import { randomBytes } from 'node:crypto';
import { pinnedProtocolRefusal } from './pinnedProtocols.js';
import { reservedProtocolRefusal } from './reservedProtocols.js';
import { basketRefusal, isPlainOutpoint, isTokenBasket, isTokenScript, labelRefusal, listForSite, madeBy, walletCoins, type Held } from './siteScope.js';

/** proven_tx_reqs statuses still waiting for a merkle proof (toolbox TaskCheckForProofs / TaskCheckNoSends). */
const UNPROVEN = ['callback', 'unmined', 'sending', 'unknown', 'unconfirmed', 'nosend'];

export const BRC100_PORT = 3321;

// The toolbox is CommonJS and checks keys against the SDK's CommonJS build, so everything handed
// to it comes from that same build (mixing in the ESM build's classes fails its instanceof checks).
const require = createRequire(import.meta.url);
const sdk = require('@bsv/sdk') as typeof import('@bsv/sdk');
const toolbox = require('@bsv/wallet-toolbox') as typeof import('@bsv/wallet-toolbox');
const { Beef, CachedKeyDeriver, KeyDeriver, PrivateKey, normalizeBRC100WalletByteFields, stringifyBRC100 } = sdk;
const { Monitor, Services, Setup, StorageKnex, WalletStorageManager } = toolbox;

export type AgentWallet = {
  wallet: Wallet;
  identityKey: string;
  payAddress: string;
  /** Broadcast whatever the wallet has queued (the toolbox sends in the background by default). */
  sendWaiting: () => Promise<void>;
  /** Run the monitor in the background (broadcasts, proofs, status) while a long-lived command runs. */
  startMonitor: () => void;
  /** Re-check stored merkle proofs against the chain and re-prove any from an orphaned block (see proofs/proofRepair.ts). */
  repairProofs?: () => Promise<RepairResult>;
  /** Fetch merkle proofs for the wallet's unproven txs and mark them completed (see proofs/proofSync.ts). */
  syncProofs?: () => Promise<SyncResult>;
  close: () => Promise<void>;
  /** The wallet's own SQLite storage (knex), for `bwalletx repair` and the unsent-parent guard. */
  db?: import('./repair.js').Db;
};

/** The part of the toolbox Monitor that schedules its tasks. */
export type MonitorTasks = { _tasks: { name: string; trigger: (now: number) => { run: boolean } }[] };

/**
 * The toolbox monitor broadcasts queued (delayed) txs in the background (its SendWaiting task, the only task that
 * posts to the network; CheckForProofs only re-queues for it). While STOP is on it must send nothing: the task's
 * trigger says "not now", so queued txs stay queued until `bwalletx resume`. Proof and status tasks keep running.
 */
export function holdSendsWhileStopped(monitor: MonitorTasks, stopped: () => boolean = () => sendsStopped() !== null) {
  for (const task of monitor._tasks) {
    if (task.name !== 'SendWaiting') continue;
    const trigger = task.trigger.bind(task);
    task.trigger = (now: number) => (stopped() ? { run: false } : trigger(now));
  }
}

/**
 * Every wallet the CLI opens goes through here: while STOP is on (or the account is stopped) it signs nothing that
 * could be sent (createAction, signAction), and its services hand nothing to the network (postBeef, which every local
 * toolbox send ends in: an immediate send, a sendWith, the monitor's queue). A queued tx stays queued.
 */
export function guardSends(wallet: Wallet, services: { postBeef: (...a: never[]) => unknown }, account?: string) {
  const w = wallet as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  for (const m of ['createAction', 'signAction']) {
    const real = w[m].bind(wallet);
    w[m] = async (...a) => {
      assertMaySend('the payment', account);
      return real(...a);
    };
  }
  const post = services.postBeef.bind(services) as (...a: never[]) => unknown;
  services.postBeef = async (...a: never[]) => {
    // A plain error, not StoppedBeforeSending: by now the wallet has the payment on its books, so this alone doesn't
    // prove it will never go out.
    const why = sendsStopped(account);
    if (why) throw new Error(`Not handed to the network: ${why} (bwalletx resume)`);
    return post(...a);
  };
}

/** The storage the bWalletX app syncs every account to (1Sat Storage). */
export const SHARED_STORAGE_URL = 'https://wallet.1sat.app';

/**
 * The account's wallet exactly as the bWalletX app sees it: rooted on the account's identity key, with
 * 1Sat Storage as the active store. For the app and the CLI to share it safely, the account's active
 * storage in the app must be that remote too (Settings › Wallet Backup), not the phone's local store.
 * No local monitor: with a remote active store the storage server broadcasts and tracks proofs.
 */
export async function openSharedWallet(keys: AgentKeys, url = SHARED_STORAGE_URL, account?: string): Promise<AgentWallet> {
  const rootKey = PrivateKey.fromWif(keys.identityPk);
  const keyDeriver = new CachedKeyDeriver(rootKey);
  const storage = new WalletStorageManager(keyDeriver.identityKey);
  const services = new Services('main');
  const wallet = new toolbox.Wallet({ chain: 'main', keyDeriver: keyDeriver as never, storage, services });
  guardSends(wallet as unknown as Wallet, services as never, account);
  await storage.addWalletStorageProvider(new toolbox.StorageClient(wallet, url));
  await storage.makeAvailable();
  return {
    wallet,
    identityKey: keyDeriver.identityKey,
    payAddress: PrivateKey.fromWif(keys.payPk).toAddress(),
    sendWaiting: async () => undefined,
    startMonitor: () => undefined,
    close: async () => {
      await wallet.destroy().catch(() => undefined);
    },
  };
}

/**
 * The CLI's original private wallet (0.3.0–0.3.3): rooted on the pay key, local SQLite. Kept so its
 * balance can be moved into the shared wallet with `brc100 migrate`.
 */
export async function openWallet(account: string, keys: AgentKeys): Promise<AgentWallet> {
  const dir = join(home(), 'brc100');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const rootKey = PrivateKey.fromWif(keys.payPk);
  const keyDeriver = new CachedKeyDeriver(rootKey);
  const identityKey = keyDeriver.identityKey;
  const storage = new WalletStorageManager(identityKey);
  const services = new Services('main');
  const knex = Setup.createSQLiteKnex(walletFile(account));
  const active = new StorageKnex({ chain: 'main', knex, commissionSatoshis: 0, commissionPubKeyHex: undefined, feeModel: { model: 'sat/kb', value: 100 } });
  await active.migrate(`bwalletx-${account}`, identityKey);
  await active.makeAvailable();
  await storage.addWalletStorageProvider(active);
  const monitor = new Monitor(Monitor.createDefaultWalletMonitorOptions('main', storage, services));
  monitor.addDefaultTasks();
  holdSendsWhileStopped(monitor as unknown as MonitorTasks, () => sendsStopped(account) !== null);
  // `as never`: same CJS class at runtime; TypeScript only sees the ESM typings for our require.
  const wallet = new toolbox.Wallet({ chain: 'main', keyDeriver: keyDeriver as never, storage, services, monitor });
  guardSends(wallet as unknown as Wallet, services as never, account);
  // Coins reserved by a process that was killed: give back the ones whose reservation has ended (local records only).
  await monitor.runTask('CleanupActionBatches').catch(() => undefined);
  return {
    wallet,
    identityKey,
    payAddress: rootKey.toAddress(),
    db: knex as unknown as import('./repair.js').Db,
    sendWaiting: async () => {
      // A queued (delayed) tx is broadcast here: never while STOP is on. It stays queued until `bwalletx resume`.
      if (sendsStopped(account)) return;
      await monitor.runTask('SendWaiting').catch(() => undefined);
    },
    startMonitor: () => {
      monitor.startTasks().catch(() => undefined);
    },
    // The local monitor gets no reorg events, so proofs taken from a losing block stay put (16 Oct 2026).
    repairProofs: async () => {
      const tracker = await services.getChainTracker();
      return repairStaleProofs({
        roots: async () =>
          (await knex('proven_txs').distinct('height', 'merkleRoot').orderBy('height', 'desc')) as { height: number; merkleRoot: string }[],
        isValidRoot: (root, height) => tracker.isValidRootForHeight(root, height),
        reprove: async (height, root) => {
          const r = await storage.reproveHeightMerkleRoot(height, root);
          return { updated: r.updated.length, unavailable: r.unavailable.length + r.unchanged.length };
        },
      });
    },
    syncProofs: () =>
      syncProofs({
        unproven: async () => {
          const r = (await knex('proven_tx_reqs').whereIn('status', UNPROVEN).count({ n: '*' })) as { n: number | string }[];
          return Number(r[0]?.n ?? 0);
        },
        tip: async () => {
          const h = await monitor.chaintracks.findChainTipHeader();
          return h as unknown as { height: number; hash: string };
        },
        newHeader: (h) => monitor.processNewBlockHeader(h as never),
        runTask: (t) => monitor.runTask(t),
      }),
    close: async () => {
      await monitor.destroy().catch(() => undefined);
      await wallet.destroy().catch(() => undefined);
    },
  };
}

/**
 * The addresses the bWalletX app shows for this account: BRC-42 children of the identity key at
 * protocol [0,'onesat'] (and the older [0,'p 1sat']), keyID "1sat <n>", counterparty self, n = 0…
 * The app's receive screen shows index 0 and adds more with "new address".
 */
/** Smallest coin `fund` moves; smaller ones cost about as much in fees as they hold. */
export const FUND_MIN = 1_000;

export const DEPOSIT_PROTOCOLS: [0, string][] = [
  [0, 'onesat'],
  [0, 'p 1sat'],
];
export function appAddresses(identityWif: string, count = 10) {
  const kd = new KeyDeriver(PrivateKey.fromWif(identityWif));
  const out: { address: string; key: InstanceType<typeof PrivateKey>; label: string }[] = [];
  for (const proto of DEPOSIT_PROTOCOLS)
    for (let n = 0; n < count; n++) {
      const key = kd.derivePrivateKey(proto, `1sat ${n}`, 'self');
      out.push({ address: key.toAddress(), key, label: `app receive address ${n}${proto[1] === 'onesat' ? '' : ' (legacy)'}` });
    }
  return out;
}

/**
 * Move plain BSV into the BRC-100 wallet from the account's pay address (what `send` spends and the
 * key file names) and from the receive addresses the bWalletX app shows for it.
 * Coins of 1 sat are left alone: they may hold ordinals or tokens.
 */
export async function fundFromPayAddress(w: AgentWallet, keys: AgentKeys) {
  const pay = PrivateKey.fromWif(keys.payPk);
  const sources = [{ address: w.payAddress, key: pay, label: 'pay address' }, ...appAddresses(keys.identityPk)];
  const results: { outpoint: string; success: boolean; error?: string; from?: string }[] = [];
  let moved = 0;
  let sats = 0;
  for (const src of sources) {
    // Skip dust: below FUND_MIN a coin costs about as much to move as it holds.
    const coins = (await utxos(src.address).catch(() => [])).filter((u) => u.value >= FUND_MIN);
    if (!coins.length) continue;
    let r: { outpoint: string; success: boolean; error?: string }[];
    try {
      r = await Setup.fundWalletFromP2PKHOutpoints(
        w.wallet,
        coins.map((u) => `${u.tx_hash}.${u.tx_pos}`),
        { privateKey: src.key, publicKey: src.key.toPublicKey(), address: src.address } as never,
      );
    } catch (e) {
      // One address failing (e.g. a provider can't serve a source tx) must not block the others.
      const error = e instanceof Error ? e.message : String(e);
      results.push(...coins.map((u) => ({ outpoint: `${u.tx_hash}.${u.tx_pos}`, success: false, error, from: `${src.label} ${src.address}` })));
      continue;
    }
    const ok = new Set(r.filter((x) => x.success).map((x) => x.outpoint));
    moved += ok.size;
    sats += coins.filter((u) => ok.has(`${u.tx_hash}.${u.tx_pos}`)).reduce((n, u) => n + u.value, 0);
    results.push(...r.map((x) => ({ ...x, from: `${src.label} ${src.address}` })));
  }
  // The toolbox queues new transactions for its monitor to broadcast; send them before we return.
  if (moved) await w.sendWaiting();
  return { moved, sats, results };
}

export async function walletBalance(w: AgentWallet) {
  const r = await w.wallet.listOutputs({ basket: 'default', limit: 10_000 }, 'bwalletx-cli');
  return r.outputs.filter((o) => o.spendable).reduce((n, o) => n + o.satoshis, 0);
}

/**
 * Move everything in the old local wallet into the shared one, as a BRC-29 payment the shared wallet
 * internalizes (so it lands in its default basket, spendable by the app and the CLI alike).
 */
export async function migrateLocalToShared(local: AgentWallet, shared: AgentWallet, note: (detail: string) => void = () => undefined) {
  const have = await walletBalance(local);
  const sats = have - 300; // leave the network fee
  if (sats < FUND_MIN) return { sats: 0, txid: null as string | null };
  const derivationPrefix = sdk.Utils.toBase64(sdk.Random(8));
  const derivationSuffix = sdk.Utils.toBase64(sdk.Random(8));
  const { publicKey } = await shared.wallet.getPublicKey(
    { protocolID: [2, '3241645161d8'], keyID: `${derivationPrefix} ${derivationSuffix}`, counterparty: local.identityKey },
    'bwalletx-cli',
  );
  const lockingScript = new sdk.P2PKH().lock(sdk.PublicKey.fromString(publicKey).toAddress()).toHex();
  // Recorded before broadcasting: if internalizing fails, these recover the payment.
  note(`migrate remittance: prefix ${derivationPrefix} suffix ${derivationSuffix} sender ${local.identityKey} to ${shared.identityKey}`);
  const r = await local.wallet.createAction(
    { description: 'bwalletx: move into the shared wallet', outputs: [{ lockingScript, satoshis: sats, outputDescription: 'to the shared wallet' }], options: { acceptDelayedBroadcast: false, randomizeOutputs: false } },
    'bwalletx-cli',
  );
  if (!r.tx) throw new Error('The local wallet returned no transaction');
  await shared.wallet.internalizeAction(
    {
      tx: r.tx,
      description: 'bwalletx: moved in from the CLI wallet',
      outputs: [{ outputIndex: 0, protocol: 'wallet payment', paymentRemittance: { derivationPrefix, derivationSuffix, senderIdentityKey: local.identityKey } }],
    },
    'bwalletx-cli',
  );
  return { sats, txid: r.txid ?? null };
}

/**
 * Sats a createAction takes out of the account: what its outputs carry minus what the caller's
 * own inputs (from inputBEEF, e.g. a pool's coins in a trade) bring in. The wallet's change and
 * fee are on top; the fee is small, change comes back.
 */
export function outgoingSats(args: CreateActionArgs, owned: ReadonlySet<string> = new Set()): number {
  const out = (args.outputs ?? []).reduce((n, o) => n + o.satoshis, 0);
  if (!args.inputs?.length || !args.inputBEEF) return out;
  let brought = 0;
  try {
    const beef = Beef.fromBinary(Array.from(args.inputBEEF));
    for (const i of args.inputs) {
      // The wallet's OWN coins named as inputs are not brought in by the caller: counting them would let a
      // site spend the account's balance past the cap with outgoingSats = 0 (18 Oct 2026 review).
      if (owned.has(i.outpoint)) continue;
      const [txid, vout] = i.outpoint.split('.');
      const tx = beef.findTxid(txid)?.tx;
      brought += tx?.outputs[Number(vout)]?.satoshis ?? 0;
    }
  } catch {
    return out; // unreadable BEEF: count the outputs in full
  }
  return Math.max(0, out - brought);
}

/**
 * The toolbox's default broadcasters can land a transaction at WhatsOnChain without it ever reaching
 * the miners (seen live: two agent txs sat unmined until re-sent to ARC). So everything the agent signs
 * is also handed to GorillaPool's ARC, as Extended Format when the BEEF carries the parents. Idempotent.
 */
export async function relayToArc(result: unknown, url = 'https://arc.gorillapool.io') {
  const tx = (result as { tx?: number[] } | null)?.tx;
  if (!tx?.length) return;
  assertMaySend('the transaction');
  const t = sdk.Transaction.fromAtomicBEEF(Array.from(tx));
  let rawTx: string;
  try {
    rawTx = t.toHexEF();
  } catch {
    rawTx = t.toHex();
  }
  await fetch(`${url}/v1/tx`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rawTx }), signal: AbortSignal.timeout(15_000) });
}

type SendWithResult = { txid?: unknown; status?: unknown };
type ActionResult = { txid?: string; tx?: number[]; sendWithResults?: SendWithResult[]; signableTransaction?: { reference?: string } };

/**
 * Which txids serve may hand to ARC after a createAction/signAction, given what the wallet did.
 *
 * Only what the wallet itself shared with the network: the toolbox lists exactly those in sendWithResults (the new
 * tx unless it was built noSend, plus every txid named in options.sendWith), with status 'failed' for any it
 * refused. A noSend build is never relayed itself, whatever the result says: the app asked for it to be held
 * (build → check → sendWith, or abortAction), and broadcasting it anyway pays twice and breaks the wallet's
 * records (13 Nov 2026 review). A result without sendWithResults (not the toolbox) relays its own tx only when
 * it wasn't noSend. Parents first: the new tx goes last, after the sendWith txids it may spend.
 */
export function txidsToRelay(out: unknown, o: { noSend: boolean }): string[] {
  const r = (out ?? {}) as ActionResult;
  const subject = typeof r.txid === 'string' ? r.txid : undefined;
  let ids: string[];
  if (Array.isArray(r.sendWithResults)) {
    ids = r.sendWithResults.filter((x) => typeof x?.txid === 'string' && x.status !== 'failed').map((x) => x.txid as string);
  } else {
    ids = !o.noSend && subject && r.tx?.length ? [subject] : [];
  }
  if (o.noSend && subject) ids = ids.filter((t) => t !== subject);
  const uniq = [...new Set(ids)];
  return subject && uniq.includes(subject) ? [...uniq.filter((t) => t !== subject), subject] : uniq;
}

/**
 * The package version, read lazily: the Bun-compiled bNamesX PC miner has no package.json beside it, and reading it
 * at import crashed the miner ('/$bunfs/package.json' ENOENT). Falls back to this constant; a test keeps them equal.
 */
export const VERSION_FALLBACK = '0.11.0';
let serveVersionCache: string | undefined;
/** What `getVersion` answers from serve. 0.6.1+ never relays a noSend build and only sends a site's own builds. */
export function serveVersion(): string {
  if (serveVersionCache) return serveVersionCache;
  let v = VERSION_FALLBACK;
  try {
    const p = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown };
    if (typeof p.version === 'string' && p.version) v = p.version;
  } catch {
    // a compiled binary: no package.json
  }
  return (serveVersionCache = `bwalletx-serve-${v}`);
}
/** A BRC-205 base version ("name-x.y.z"); only such a base may carry attributes. */
const BRC205_BASE = /^[A-Za-z0-9][A-Za-z0-9._-]*-(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
/** Older @bsv/sdk validators (result validation, the binary wire) cap the whole version string at 30 bytes. */
const VERSION_MAX = 30;
/**
 * The PIN level a wallet's getVersion result advertises: the BRC-205 `pin` attribute (`…; pin=3;`), the legacy `+p3`
 * suffix (bWalletX up to 5.2.44) or a `pinnedProtocols` field, whichever is largest. 0 when there is none.
 * Same rule as bWalletX's pinLevelFromVersion.
 */
export const pinLevelOf = (r: unknown): number => {
  const o = typeof r === 'string' ? { version: r } : ((r ?? {}) as { version?: unknown; pinnedProtocols?: unknown });
  const v = typeof o.version === 'string' && o.version.length <= 2048 ? o.version : '';
  const m = v.match(/(?:\+p|; pin=)(\d{1,6})(?=;|$|\b)/);
  const field = Number(o.pinnedProtocols);
  return Math.max(Number.isSafeInteger(field) && field > 0 ? field : 0, m ? Number(m[1]) : 0);
};
/** `base; pin=N;` when that fits in 30 bytes and base is a BRC-205 base; else base alone (as bWalletX's versionWithPins). */
export const versionWithPin = (base: string, pin: number) => {
  if (!(pin > 0)) return base;
  const v = `${base}; pin=${pin};`;
  return BRC205_BASE.test(base) && v.length <= VERSION_MAX ? v : base;
};
/** Paired mode: serve's version plus the phone's PIN level, which sites read as `pin=N`. */
export const pairedVersion = (phone: unknown) => versionWithPin(serveVersion(), pinLevelOf(phone));

/**
 * Re-trim a result BEEF to what the site declared it already holds (options.knownTxids), the way the toolbox does:
 * each declared ancestor becomes txid-only; the subject never does. serve builds with the full BEEF so it can price the
 * fee, then hands the site the trimmed one.
 */
export function trimToKnown(tx: number[], txid: string, known: readonly string[]): number[] {
  const ks = known.filter((k) => k !== txid);
  if (!ks.length) return tx;
  try {
    const b = Beef.fromBinary(tx);
    b.version = sdk.BEEF_V2; // only V2 can carry txid-only entries
    for (const k of ks) if (b.findTxid(k)) b.makeTxidOnly(k);
    // Drop what only a now-txid-only ancestor needed: never carry an ancestor whose child was omitted.
    const keep = new Set<string>();
    const walk = (t: string) => {
      if (keep.has(t)) return;
      const e = b.findTxid(t);
      if (!e) return;
      keep.add(t);
      if (!e.isTxidOnly) for (const i of e.inputTxids) walk(i);
    };
    walk(txid);
    for (const e of [...b.txs]) if (!keep.has(e.txid)) b.removeExistingTxid(e.txid);
    return b.toBinaryAtomic(txid);
  } catch {
    return tx;
  }
}
/** Txids the caller's inputBEEF carries as txid-only (they must stay declared in knownTxids for the toolbox). */
const txidOnlyIn = (beef: unknown): Set<string> => {
  try {
    return Array.isArray(beef) && beef.length ? new Set(Beef.fromBinary(beef as number[]).txs.filter((t) => t.isTxidOnly).map((t) => t.txid)) : new Set();
  } catch {
    return new Set();
  }
};

/** Network fee of a signed AtomicBEEF tx: what its inputs bring minus what its outputs carry. undefined if an input's value is unknown. */
export function feeOf(tx: ArrayLike<number>, inputBEEF?: ArrayLike<number>): number | undefined {
  let t: InstanceType<typeof sdk.Transaction>;
  try {
    t = sdk.Transaction.fromAtomicBEEF(Array.from(tx));
  } catch {
    return undefined;
  }
  let caller: InstanceType<typeof Beef> | undefined;
  try {
    if (inputBEEF?.length) caller = Beef.fromBinary(Array.from(inputBEEF));
  } catch {
    caller = undefined;
  }
  let ins = 0;
  for (const i of t.inputs) {
    let v = i.sourceTransaction?.outputs[i.sourceOutputIndex]?.satoshis;
    if (v === undefined && i.sourceTXID) v = caller?.findTxid(i.sourceTXID)?.tx?.outputs[i.sourceOutputIndex]?.satoshis;
    if (v === undefined) return undefined;
    ins += v;
  }
  return ins - t.outputs.reduce((n, x) => n + (x.satoshis ?? 0), 0);
}

/** Calls a site may make. Everything else (privileged key linkage, certificates) is refused. */
const ALLOWED = new Set([
  'createAction',
  'signAction',
  'abortAction',
  'listActions',
  'internalizeAction',
  'listOutputs',
  'relinquishOutput',
  'getPublicKey',
  'encrypt',
  'decrypt',
  'createHmac',
  'verifyHmac',
  'createSignature',
  'verifySignature',
  'isAuthenticated',
  'waitForAuthentication',
  'getHeight',
  'getHeaderForHeight',
  'getNetwork',
  'getVersion',
]);
const LOGGED = new Set(['createAction', 'signAction', 'internalizeAction', 'createSignature', 'relinquishOutput']);

const hostOf = (origin: string) => {
  try {
    return new URL(origin.includes('://') ? origin : `https://${origin}`).host.toLowerCase();
  } catch {
    return origin.toLowerCase();
  }
};

/** A wallet error the SDK client turns back into a proper error with our message (code 6). */
const refusal = (message: string) => ({ isError: true, code: 6, parameter: 'bwalletx', message });

/**
 * The wallet behind `serve`: the CLI's own (local or shared storage) or the owner's paired bWalletX.
 * `paired` backends sign and broadcast on the phone, so serve doesn't relay to ARC for them and only
 * forwards the calls in PAIRED_FORWARD.
 */
export type ServeWallet = {
  paired: boolean;
  call: (method: string, args: unknown, site: string) => Promise<unknown>;
  /** Outpoints ("txid.vout") the wallet itself holds as spendable BSV; inputs naming them are the account's money. */
  owned?: () => Promise<Set<string>>;
  /** Which of these outpoints the wallet has on record in a basket of its storage, whatever the basket. */
  holding?: (outpoints: string[]) => Promise<Held[]>;
  /**
   * The wallet STORAGE's record of a tx (its proven_tx_reqs status), or null when storage has none. serve uses it to
   * check an abort: a client-side batch abort can say aborted:true for a batch storage already committed (13 Nov 2026).
   */
  txStatus?: (txid: string) => Promise<string | null>;
  /** Txids of the payments the wallet is holding (built noSend, not sent), whoever built them. */
  heldTxids?: () => Promise<Set<string>>;
  /** Does the wallet already have outputs of this tx on record? */
  knows?: (txid: string) => Promise<boolean>;
  close: () => Promise<void>;
};

export const localBackend = (w: AgentWallet): ServeWallet => {
  const api = w.wallet as unknown as Record<string, (args: unknown, originator?: string) => Promise<unknown>>;
  return {
    paired: false,
    call: (m, args, site) => api[m](args, site),
    owned: async () => {
      const r = await w.wallet.listOutputs({ basket: 'default', limit: 10_000 }, 'bwalletx-cli');
      return new Set(r.outputs.map((o) => o.outpoint));
    },
    holding: async (outpoints) => {
      const out: Held[] = [];
      let names: Map<number, string> | undefined;
      for (const outpoint of outpoints) {
        const [txid, vout] = outpoint.split('.');
        for (const o of await w.wallet.storage.findOutputs({ partial: { txid, vout: Number(vout) } })) {
          if (o.basketId === undefined || o.basketId === null) continue; // paid away, or no longer kept
          names ??= new Map((await w.wallet.storage.findOutputBaskets({ partial: {} })).map((b) => [b.basketId, b.name]));
          // A basket we can't name counts as the wallet's own.
          out.push({ outpoint, basket: names.get(o.basketId) ?? 'default', ...(o.lockingScript && { script: Buffer.from(o.lockingScript).toString('hex') }) });
        }
      }
      return out;
    },
    txStatus: storageTxStatus(w.wallet),
    heldTxids: async () => {
      const r = await w.wallet.listActions({ labels: [toolbox.sdk.specOpNoSendActions], limit: 10_000 }, 'bwalletx-cli');
      return new Set(r.actions.map((a) => a.txid));
    },
    knows: async (txid) => (await w.wallet.storage.findOutputs({ partial: { txid }, noScript: true })).length > 0,
    close: () => w.close(),
  };
};

/** What the wallet's storage (local SQLite or the remote store) has for a txid: its proven_tx_reqs status, or null. */
export const storageTxStatus = (wallet: Wallet) => async (txid: string) => {
  const reqs = (await wallet.storage.findProvenTxReqs({ partial: { txid } })) as { status?: string }[];
  return reqs[0]?.status ?? null;
};

/** Phase 1 (read-only) and phase 2 (createAction/signAction: the phone prompts every time). */
export const PAIRED_FORWARD = new Set(['getPublicKey', 'listOutputs', 'isAuthenticated', 'waitForAuthentication', 'getNetwork', 'getHeight', 'createAction', 'signAction']);
/** Never leave the machine, whatever the mode. */
export const NEVER_FORWARD = new Set(['revealCounterpartyKeyLinkage', 'revealSpecificKeyLinkage']);

export class WalletUnreachable extends Error {
  name = 'WalletUnreachable';
}

/**
 * Forward to the paired main wallet over the pairing relay. One connection, reopened when it drops.
 * No fallback to a local wallet: a timeout or a dead relay is a "wallet unreachable" error.
 */
export async function pairedBackend(name: string, o: { timeoutMs?: number } = {}): Promise<ServeWallet> {
  const { PhoneSession, callBrc100 } = await import('./paired.js');
  let session: import('./paired.js').PhoneSession | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  const one = async (method: string, args: unknown, site: string) => {
    try {
      if (!session?.isOpen) session = await PhoneSession.open(name);
    } catch (e) {
      throw Object.assign(new WalletUnreachable(`wallet unreachable: ${(e as Error).message}`), { notAsked: true });
    }
    try {
      return await callBrc100(name, method, args, site, { session, timeoutMs: o.timeoutMs });
    } catch (e) {
      const err = e as Error & { code?: string; notAsked?: boolean };
      if (err.code || err.notAsked || e instanceof StoppedBeforeSending) throw err; // the phone answered (refused, cap, user said no)
      throw new WalletUnreachable(`wallet unreachable: ${err.message}`);
    }
  };
  return {
    paired: true,
    // Serialised: one sealed request at a time keeps the counters and the relay's rate limit happy.
    call: (method, args, site) => {
      const r = queue.then(() => one(method, args, site));
      queue = r.catch(() => undefined);
      return r;
    },
    close: async () => session?.close(),
  };
}

export type ServeOptions = {
  account: string;
  origins: string[];
  port?: number;
  onEvent?: (line: string) => void;
  /**
   * For tests: what is called to hand one signed tx to ARC (local mode only), as { txid, tx: AtomicBEEF }.
   * Called only for txids the wallet itself broadcast or queued (see txidsToRelay), never for a noSend build.
   */
  arc?: (result: { txid: string; tx: number[] }) => Promise<void>;
  /** For tests: BSV price instead of fetching it. */
  usdPerBsv?: () => Promise<number>;
  /** Most one createAction may move, in USD, whatever the account's own caps say. Default SERVE_MAX_USD_PER_ACTION. */
  maxUsdPerAction?: number;
  /** Most this serve session may move in total, in USD. Default SERVE_SESSION_BUDGET_USD. */
  sessionBudgetUsd?: number;
  /** Most network fee one action may pay, in sats (local mode). Default SERVE_MAX_FEE_SATS. */
  maxFeeSats?: number;
  /**
   * Let sites move tokens/ordinals: createActions with BSV-20/21 inscribed outputs or that name the
   * wallet's own outputs as inputs. Off by default: the caps value satoshis only, and a token output
   * is 1 sat however much the token is worth, so these would otherwise slip under every cap.
   */
  allowTokenTransfers?: boolean;
  /**
   * Identity keys of the servers the one allowed site may log in to (BRC-103/104). A login signature names no
   * site, only the server's key, so it is made only for a key the owner listed. None listed: no login signatures.
   */
  loginKeys?: string[];
  /**
   * Ask the owner to approve a new site: shows the origin and the 8-digit comparison code, resolves y/N.
   * Without it every pairing request is refused (no site can get a token).
   */
  confirmPairing?: (req: { origin: string; code: string }) => Promise<boolean>;
};

/** Calls a site may make before pairing, so it can detect the wallet. They are answered by serve itself and leak nothing. */
export const UNAUTHENTICATED = new Set(['getVersion', 'isAuthenticated']);

/**
 * Defaults for automatic payments from sites (24 Oct 2026 audit, after the x402 SDK findings): an account
 * with no daily cap and no approval threshold must not be drainable by one 402 asking for everything.
 */
export const SERVE_MAX_USD_PER_ACTION = 1;

/** Does any output carry a BSV-20/21 token inscription? */
export const hasTokenOutputs = (args: CreateActionArgs) => (args.outputs ?? []).some((o) => isTokenScript(o.lockingScript));

/** Outpoints the site named that are the wallet's own (its tokens, ordinals or coins). */
export const namedOwnedInputs = (args: CreateActionArgs, owned: ReadonlySet<string>) =>
  (args.inputs ?? []).map((i) => i.outpoint).filter((op) => owned.has(op));
export const SERVE_SESSION_BUDGET_USD = 5;
/** Default most network fee per action: ~100 KB of data at the wallet's 100 sat/kB. A plain payment pays ~50. */
export const SERVE_MAX_FEE_SATS = 10_000;

/**
 * BRC-103/104 mutual-auth signatures and nonces. Keys are derived per counterparty, not per site, so an
 * allowed site could ask for a login signature addressed to ANOTHER site's server and relay it. Those are
 * only signed when serve allows a single origin, and only towards a server key the owner listed
 * (loginKeys): otherwise that one site could name any server as counterparty and relay the login.
 */
const AUTH_PROTOCOLS = new Set(['auth message signature', 'server hmac']);
export const isAuthProtocolCall = (call: string, args: unknown) => {
  if (!['createSignature', 'createHmac'].includes(call)) return false;
  const p = (args as { protocolID?: unknown } | null)?.protocolID;
  return Array.isArray(p) && typeof p[1] === 'string' && AUTH_PROTOCOLS.has(p[1].trim().toLowerCase());
};

/** Why this BRC-103 call must not be made, or null. The site's own nonce (an HMAC to ourselves) is always fine. */
export const loginKeyRefusal = (call: string, args: unknown, loginKeys: ReadonlySet<string>): string | null => {
  const a = (args ?? {}) as { protocolID?: unknown[]; counterparty?: unknown };
  const nonce = call === 'createHmac' && String(a.protocolID?.[1]).trim().toLowerCase() === 'server hmac';
  if (nonce && (a.counterparty === undefined || a.counterparty === 'self')) return null;
  if (typeof a.counterparty === 'string' && loginKeys.has(a.counterparty.toLowerCase())) return null;
  return `login (BRC-103) signatures are only made for a server key you listed; restart with --login-key ${typeof a.counterparty === 'string' ? a.counterparty.slice(0, 66) : '<server identity key>'} if you trust it`;
};

/** Plain http is only for this machine: pairing is by host name, so http://x would share https://x's slot. */
export const insecureOrigin = (origin: string) => {
  try {
    const u = new URL(origin);
    return u.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
};

/**
 * "Sign in with bWalletX" protocols (b-Aware 28 Oct 2026, hilmiadi677 H-1). Their keys are per protocol, not per
 * site, so with several sites allowed one paired site could ask for a sign-in signature over ANOTHER site's
 * challenge and replay it there. A sign-in is signed only when its text names the requesting origin and no other.
 */
const LINK_PROTOCOL = 'bwallet service link';
const ACCESS_PROTOCOL = 'bwalletx access';
const SIGN_IN_PROTOCOLS = new Set(['bwallet sign in', LINK_PROTOCOL, ACCESS_PROTOCOL]);
export const isSignInCall = (call: string, args: unknown) => {
  if (!['createSignature', 'createHmac'].includes(call)) return false;
  const p = (args as { protocolID?: unknown } | null)?.protocolID;
  return Array.isArray(p) && typeof p[1] === 'string' && SIGN_IN_PROTOCOLS.has(p[1].trim().toLowerCase());
};

/** The web origin of `v`, or null. A bare "localhost:3000" parses as a URL with an opaque origin: that is none. */
const originOf = (v: string) => {
  try {
    const u = new URL(v);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin.toLowerCase() : null;
  } catch {
    return null;
  }
};

/**
 * The bWalletX sign-on hub's own protocol (id.bwalletx.com, bitcoin-corp/bwalletx-id lib/hub.ts). One signature under
 * it signs the account in to EVERY b*X site, so no other site may use it at all: any call naming it from another
 * origin is refused, and from the hub a signature is made only over the hub's own line, exactly
 * "Sign in to id.bwalletx.com · challenge <nonce> · <ISO time>". Case and outer spaces are ignored in the name, as
 * the SDK ignores them when deriving the key.
 */
export const HUB_ORIGIN = 'https://id.bwalletx.com';
const HUB_PROTOCOL = 'bwalletx id sign in';
const HUB_LINE =
  /^Sign in to id\.bwalletx\.com · challenge [A-Za-z0-9_-]{8,128} · \d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/;
export const hubProtocolRefusal = (call: string, args: unknown, requestOrigin: string): string | null => {
  const p = (args as { protocolID?: unknown } | null)?.protocolID;
  if (!Array.isArray(p) || typeof p[1] !== 'string' || p[1].trim().toLowerCase() !== HUB_PROTOCOL) return null;
  if (originOf(requestOrigin) !== HUB_ORIGIN) return `the sign-on hub protocol belongs to ${HUB_ORIGIN} only`;
  if (call !== 'createSignature' && call !== 'createHmac') return null;
  const a = args as { data?: unknown; hashToDirectlySign?: unknown };
  if (call === 'createHmac' || a.hashToDirectlySign !== undefined) return 'a hub sign-in must sign its text';
  const d = a.data;
  if (!Array.isArray(d) || !d.length || d.length > 2048 || !d.every((b) => Number.isInteger(b) && b >= 0 && b <= 255))
    return 'the hub sign-in text could not be read';
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(d as number[]));
  } catch {
    return 'the hub sign-in text could not be read';
  }
  return HUB_LINE.test(text) ? null : 'the hub sign-in text does not name id.bwalletx.com';
};

const signText = (args: unknown, max = 2048): string | { error: string } => {
  const a = (args ?? {}) as { data?: unknown; hashToDirectlySign?: unknown };
  if (a.hashToDirectlySign !== undefined) return { error: 'a sign-in must sign its text, not a hash' };
  const d = a.data;
  if (!Array.isArray(d) || !d.length || d.length > max || !d.every((b) => Number.isInteger(b) && b >= 0 && b <= 255))
    return { error: 'the sign-in text could not be read' };
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(d as number[]));
  } catch {
    return { error: 'the sign-in text could not be read' };
  }
};

/** The whole text @bwalletx/connect and bit-sign ask a wallet to sign in with (connect src/server.ts loginMessage). */
export const loginText = (origin: string, nonce: string, expires: string) =>
  [
    `Sign in to ${new URL(origin).host} with bWallet`,
    '',
    'This proves you hold this wallet. It does not spend anything.',
    '',
    `Origin: ${origin}`,
    `Nonce: ${nonce}`,
    `Expires: ${expires}`,
  ].join('\n');

const ISO = '\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d{1,9})?)?(?:Z|[+-]\\d{2}:?\\d{2})';
const NONCE = '[A-Za-z0-9_-]{8,128}';
const MONEY = '(?:\\d{1,2}¢|\\$\\d{1,6}(?:\\.\\d{2})?)';
/** bit-sign's text for linking a partner service, whole (src/lib/b-service-rules.ts linkMessage). */
const LINK_TEXT = new RegExp(
  [
    '^Link (.{1,40}) to your bWalletX\n(?:\\1 account: (.{1,80})\n)?',
    `\\1 may take its fees from your balance: at most ${MONEY} a charge and ${MONEY} a day\\.`,
    'You can unlink it at any time\\.',
    '',
    'Service: [a-z][a-z0-9-]{1,31}',
    'Origin: (\\S+)',
    'Identity: 0[23][0-9a-f]{64}',
    `Nonce: (${NONCE})`,
    `Expires: (${ISO})$`,
  ].join('\n'),
);
// eslint-disable-next-line no-control-regex
const NOT_ONE_LINE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
/** The longest challenge our servers hand out is ten minutes; five more for a clock that is behind. */
const MAX_AHEAD_MS = 15 * 60_000;

const protocolName = (args: unknown) => {
  const p = (args as { protocolID?: unknown } | null)?.protocolID;
  return Array.isArray(p) && typeof p[1] === 'string' ? p[1].trim().toLowerCase() : '';
};

/**
 * Why this sign-in or service link must not be signed for `requestOrigin`, or null. The whole text has to be the known
 * one for exactly that origin, byte for byte, with keyID = its nonce; the same rule as the bWalletX app
 * (src/services/signInBinding.ts). Fails closed on anything it can't read.
 */
export const signInBindingRefusal = (args: unknown, requestOrigin: string, now = Date.now()): string | null => {
  const name = protocolName(args);
  if (name === ACCESS_PROTOCOL) return accessRefusal(args, requestOrigin);
  const text = signText(args);
  if (typeof text !== 'string') return text.error;
  const want = originOf(requestOrigin);
  if (!want) return 'the requesting site has no origin';
  const { keyID, counterparty } = args as { keyID?: unknown; counterparty?: unknown };
  if (counterparty !== 'anyone') return 'a sign-in must use counterparty anyone';
  if (typeof keyID !== 'string' || !new RegExp(`^${NONCE}$`).test(keyID)) return 'the sign-in nonce is not one';
  let expires: string | undefined;
  if (name === LINK_PROTOCOL) {
    const m = LINK_TEXT.exec(text);
    if (!m || NOT_ONE_LINE.test(m[1]!) || NOT_ONE_LINE.test(m[2] ?? '')) return 'the link text is not a known one';
    if (m[3] !== want) return `this link is for another site, not ${want}`;
    if (m[4] !== keyID) return 'the link text does not match its nonce';
    expires = m[5];
  } else {
    expires = new RegExp(`\\nExpires: (${ISO})$`).exec(text)?.[1];
    if (!expires || text !== loginText(want, keyID, expires)) {
      const named = originOf(/^Origin: (\S+)$/m.exec(text)?.[1] ?? '');
      return named && named !== want ? `this sign-in is for another site, not ${want}` : 'the sign-in text is not a known one';
    }
  }
  const exp = Date.parse(expires!);
  return exp > now && exp - now <= MAX_AHEAD_MS ? null : 'this sign-in has expired';
};

/** 'bwalletx access' (bit-sign src/lib/access-403-rules.ts): its own text, which must name the requesting origin and no other. */
const accessRefusal = (args: unknown, requestOrigin: string): string | null => {
  const text = signText(args, 64 * 1024);
  if (typeof text !== 'string') return text.error;
  const want = originOf(requestOrigin);
  if (!want) return 'the requesting site has no origin';
  const wantHost = new URL(want).host;
  // Every "Origin" line counts, and must be exactly the origin: one with anything else on it is refused, never skipped
  // (a lenient reader on the other side might still take it). Split first: a multiline regex over \s* is quadratic.
  const origins = text.split(/[\n\r\u2028\u2029]/).flatMap((line) => {
    const m = /^origin\s*:(.*)$/i.exec(line.trim());
    return m ? [m[1].trim().toLowerCase().replace(/\/$/, '')] : [];
  });
  const hosts = [...text.matchAll(/\bsign ?in to (\S+)/gi)].map((m) => m[1].toLowerCase());
  if (!origins.length) return `the sign-in text does not name ${want}`;
  if (origins.some((o) => o !== want) || hosts.some((h) => h !== wantHost))
    return `this sign-in is for another site, not ${want}`;
  return null;
};

/** Serve a wallet over the BRC-100 HTTP JSON substrate. Resolves once listening. */
export async function serve(input: AgentWallet | ServeWallet, o: ServeOptions) {
  const w: ServeWallet = 'call' in input ? input : localBackend(input);
  const allowed = new Set(o.origins.map(hostOf));
  // No wildcards, ever (0.6.0): '*' (or '*.example') would let any web page on this machine drive the wallet.
  if ([...allowed].some((h) => !h || h.includes('*'))) throw new Error("bwalletx serve: wildcard origins like '*' are not allowed; name each site (e.g. --origin www.example.com localhost:3000)");
  if (!allowed.size) throw new Error('bwalletx serve: name at least one site with --origin');
  const maxPerAction = o.maxUsdPerAction ?? SERVE_MAX_USD_PER_ACTION;
  const budget = o.sessionBudgetUsd ?? SERVE_SESSION_BUDGET_USD;
  let sessionSpentUsd = 0;
  const singleSite = allowed.size === 1;
  const loginKeys = new Set((o.loginKeys ?? []).map((k) => k.toLowerCase()));
  if ([...loginKeys].some((k) => !/^0[23][0-9a-f]{64}$/.test(k))) throw new Error('bwalletx serve: --login-key takes a server identity key (66 hex characters)');
  const say = o.onEvent ?? (() => undefined);
  const arc = o.arc ?? relayToArc;
  const price = o.usdPerBsv ?? bsvUsd;
  const maxFee = o.maxFeeSats ?? SERVE_MAX_FEE_SATS;

  // Local mode bookkeeping (13 Nov 2026 review). The noSend builds each site made in this session: only that site
  // may sendWith them, chain on their noSendChange or abort them. Their AtomicBEEF is kept for the ARC relay,
  // capped in bytes (oldest dropped first: an evicted build can still be sent, it just gets no ARC nudge).
  const owners = new Map<string, string>();
  const beefs = new Map<string, Uint8Array>();
  let beefBytes = 0;
  const MAX_HELD = 10_000;
  const MAX_BEEF_BYTES = 64 * 1024 * 1024;
  type Pending = {
    origin: string;
    noSend: boolean;
    sendWith: string[];
    acceptDelayedBroadcast?: boolean;
    returnTXIDOnly: boolean;
    /** Sats the outputs take (counted at createAction) and the USD reserved for them then. */
    sats: number;
    usd: number;
    description: string;
    inputBEEF?: number[];
    /** What the site declared it holds; the BEEF it gets back is trimmed to that. */
    knownTxids: string[];
  };
  /** createActions waiting for signAction, by reference: whose they are and what the site asked for. */
  const signRefs = new Map<string, Pending>();
  const dropBeef = (txid: string) => {
    const b = beefs.get(txid);
    if (b) beefBytes -= b.length;
    beefs.delete(txid);
  };
  const hold = (txid: string, origin: string, tx: ArrayLike<number>) => {
    owners.delete(txid);
    owners.set(txid, origin);
    while (owners.size > MAX_HELD) {
      const k = owners.keys().next().value as string;
      owners.delete(k);
      dropBeef(k);
    }
    dropBeef(txid);
    const b = Uint8Array.from(tx);
    if (b.length > MAX_BEEF_BYTES) return;
    beefs.set(txid, b);
    beefBytes += b.length;
    while (beefBytes > MAX_BEEF_BYTES) dropBeef(beefs.keys().next().value as string);
  };
  const release = (txid: string) => {
    owners.delete(txid);
    dropBeef(txid);
  };
  const rememberRef = (ref: string, p: Pending) => {
    signRefs.delete(ref);
    signRefs.set(ref, p);
    while (signRefs.size > 1_000) signRefs.delete(signRefs.keys().next().value as string);
  };
  const strings = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);

  const beefFor = (txid: string, subject: string | undefined, full: number[] | undefined): number[] | undefined => {
    if (subject === txid && full?.length) return full;
    const h = beefs.get(txid);
    if (h) return Array.from(h);
    if (!full?.length) return undefined;
    try {
      return Beef.fromBinary(full).findAtomicTransaction(txid)?.toAtomicBEEF(true);
    } catch {
      return undefined;
    }
  };
  /**
   * Local mode, internalizeAction: the txid to log as added by this site (none if the wallet
   * had it already: handing a tx back in doesn't make it the site's), or why it is refused. Taking a tx in can also send it (and what it
   * is built on), so a tx the wallet is holding for another app or for the owner is never taken in for a site.
   */
  const incoming = async (args: Record<string, unknown>, host: string): Promise<{ txid?: string } | { refused: string }> => {
    let beef: InstanceType<typeof Beef>;
    try {
      beef = Beef.fromBinary(args.tx as number[]);
    } catch {
      return { refused: 'the transaction could not be read' };
    }
    const txid = beef.atomicTxid;
    if (!txid) return { refused: 'the transaction could not be read' };
    const held = w.heldTxids ? await w.heldTxids() : new Set<string>();
    if (beef.txs.some((t) => held.has(t.txid) && owners.get(t.txid) !== host)) return { refused: 'it contains a payment this wallet is holding, which this site did not build' };
    return w.knows && (await w.knows(txid)) ? {} : { txid };
  };

  /** After the CLI's own wallet acted: relay only what the wallet itself sent or queued, never a noSend build. */
  const relay = (out: ActionResult, noSend: boolean, full: number[] | undefined) => {
    const ids = txidsToRelay({ ...out, tx: full }, { noSend });
    if (!ids.length) return;
    const jobs = ids.map((txid) => ({ txid, tx: beefFor(txid, out.txid, full) }));
    for (const j of jobs) release(j.txid); // sent: no longer held
    void (async () => {
      for (const j of jobs) {
        if (!j.tx) {
          say(`${j.txid}: sent by the wallet; its BEEF isn't held any more, so no ARC relay`);
          continue;
        }
        await arc({ txid: j.txid, tx: j.tx }).catch(() => undefined);
      }
    })();
  };

  /** Local mode: refuse what touches another site's builds, or builds serve doesn't know (13 Nov 2026 review). */
  const localCheck = (call: string, args: Record<string, unknown>, host: string): string | null => {
    const opts = (args.options ?? {}) as { sendWith?: unknown; noSendChange?: unknown };
    const ref = typeof args.reference === 'string' ? args.reference : undefined;
    if (call === 'signAction') {
      const p = ref ? signRefs.get(ref) : undefined;
      if (!p || p.origin !== host) return 'this signAction reference was not created by this site in this serve session';
    }
    if (call === 'createAction' || call === 'signAction') {
      const bad = strings(opts.sendWith).filter((t) => owners.get(t) !== host);
      if (bad.length)
        return `sendWith names ${bad.join(', ')}, which this site did not build with noSend in this serve session (a build from before a serve restart can't be sent this way: abort it and build again)`;
      const badChange = strings(opts.noSendChange).filter((op) => owners.get(op.split('.')[0]) !== host);
      if (badChange.length) return `noSendChange names ${badChange.join(', ')}, which this site did not build in this serve session`;
    }
    if (call === 'abortAction') {
      // Only what this site built in this serve session: an unknown action may be another app's held build (the
      // phone's in shared mode, `store buy` between build and claim). After a serve restart the owner aborts
      // leftovers with `bwalletx brc100 abort <txid>`.
      const who = ref ? (owners.get(ref) ?? signRefs.get(ref)?.origin) : undefined;
      if (who !== host)
        return who
          ? 'this action was built by another site'
          : "serve doesn't know this action: a site can only abort what it built in this serve session (the owner can run `bwalletx brc100 abort <txid>`)";
    }
    return null;
  };

  const isNewTx = (args: Record<string, unknown>) =>
    !!((args.outputs as unknown[] | undefined)?.length || (args.inputs as unknown[] | undefined)?.length) || !strings((args.options as { sendWith?: unknown } | undefined)?.sendWith).length;
  /** Every build is made noSend first, so serve can price it (fee included) before anything leaves; serve then sends it. */
  // knownTxids would trim the parents serve needs to price the fee (and the toolbox's batch planner fails on
  // noSend + knownTxids): build with only the ones the caller's inputBEEF really carries txid-only, then trim the reply.
  const forced = (opts: Record<string, unknown>, keepKnown: string[]) => ({ ...opts, noSend: true, sendWith: [], returnTXIDOnly: false, knownTxids: keepKnown });
  type Ctx = { committed: boolean };
  type Done =
    | { out: ActionResult & Record<string, unknown>; full?: number[]; fee: number; noSend: boolean; logUsd?: number; spend?: Spend }
    | { refused: string };

  /**
   * Local mode createAction/signAction: build noSend, check the real cost (outputs + network fee) against the fee cap,
   * the per-payment cap, the session budget and the account gate, abort if over, else send it with sendWith
   * (unless the site asked for noSend). A sendWith-only createAction moves no new money (its txids were checked).
   */
  const localAction = async (call: string, args: Record<string, unknown>, host: string, sats: number, usd: number, ctx: Ctx): Promise<Done> => {
    const opts = (args.options ?? {}) as Record<string, unknown>;
    if (call === 'createAction' && !isNewTx(args)) {
      const out = (await w.call(call, args, host)) as ActionResult & Record<string, unknown>;
      return { out, fee: 0, noSend: false };
    }
    const bool = (v: unknown) => (typeof v === 'boolean' ? v : undefined);
    let p: Pending;
    let result: ActionResult & Record<string, unknown>;
    const ref = typeof args.reference === 'string' ? args.reference : '';
    if (call === 'createAction') {
      p = {
        origin: host,
        noSend: opts.noSend === true,
        sendWith: strings(opts.sendWith),
        acceptDelayedBroadcast: bool(opts.acceptDelayedBroadcast),
        returnTXIDOnly: opts.returnTXIDOnly === true,
        sats,
        usd,
        description: String(args.description ?? ''),
        inputBEEF: Array.isArray(args.inputBEEF) ? (args.inputBEEF as number[]) : undefined,
        knownTxids: strings(opts.knownTxids),
      };
      const txidOnly = txidOnlyIn(args.inputBEEF);
      result = (await w.call('createAction', { ...args, options: forced(opts, p.knownTxids.filter((t) => txidOnly.has(t))) }, host)) as typeof result;
      const pendingRef = result.signableTransaction?.reference;
      if (typeof pendingRef === 'string') {
        rememberRef(pendingRef, p);
        return { out: result, fee: 0, noSend: true };
      }
    } else {
      const prior = signRefs.get(ref) as Pending;
      p = {
        ...prior,
        noSend: bool(opts.noSend) ?? prior.noSend,
        sendWith: Array.isArray(opts.sendWith) ? strings(opts.sendWith) : prior.sendWith,
        acceptDelayedBroadcast: bool(opts.acceptDelayedBroadcast) ?? prior.acceptDelayedBroadcast,
        returnTXIDOnly: bool(opts.returnTXIDOnly) ?? prior.returnTXIDOnly,
      };
      const { knownTxids: _k, ...signOpts } = forced(opts, []); // signAction takes no knownTxids
      result = (await w.call('signAction', { ...args, options: signOpts }, host)) as typeof result;
      signRefs.delete(ref);
    }

    const txid = typeof result.txid === 'string' ? result.txid : undefined;
    const full = result.tx?.length ? Array.from(result.tx) : undefined;
    const refuse = async (why: string): Promise<Done> => {
      if (txid) await w.call('abortAction', { reference: txid }, host).catch(() => undefined);
      // signAction: the whole action is dropped and the site never got it signed, so its createAction reservation goes back.
      if (call === 'signAction') sessionSpentUsd = Math.max(0, sessionSpentUsd - p.usd);
      return { refused: why };
    };
    let fee: number | undefined;
    let feeUsd = 0;
    let totalUsd = 0;
    let spend: Spend;
    try {
      if (!txid || !full) return await refuse('the wallet returned no transaction to check');
      fee = feeOf(full, p.inputBEEF);
      if (fee === undefined) return await refuse("could not work out this payment's network fee, so nothing was sent");
      if (fee > maxFee) return await refuse(`the network fee, ${fee} sats, is over the ${maxFee}-sat fee cap per payment (serve --max-fee-sats)`);
      const rate = await price();
      feeUsd = (fee / 1e8) * rate;
      totalUsd = ((p.sats + fee) / 1e8) * rate;
      if (totalUsd > maxPerAction + 1e-9) return await refuse(`$${totalUsd.toFixed(4)} with the network fee is over the $${maxPerAction} per-payment cap for sites`);
      // The outputs are reserved already (this call, or the createAction before a signAction); add the fee.
      if (sessionSpentUsd + feeUsd > budget + 1e-9) return await refuse(`this serve session's $${budget} budget is used ($${sessionSpentUsd.toFixed(4)} spent)`);
      // createAction: nothing logged yet, so the gate sees outputs + fee. signAction: its outputs were logged at createAction.
      const g = gateAction(o.account, { kind: 'send', token: 'BSV', usd: call === 'createAction' ? totalUsd : feeUsd, to: host });
      if (!g.ok) return await refuse(g.reason);
      if (g.paper) return await refuse('paper mode: nothing is signed');
      // Last check before it leaves (to the network, or signed to the site): STOP, the stop flag and the cap, read again,
      // and the payment goes on record. Counted once toward the rate limit: a signAction's outputs were logged (as a
      // send) at createAction.
      try {
        spend = startSpend(o.account, `${host} ${call} ${txid}`, {
          action: call === 'createAction' || p.sats === 0 ? 'send' : 'brc100-signAction',
          detail: `${host}: ${call} ${txid}: sending`,
          usd: call === 'createAction' ? totalUsd : feeUsd,
          site: host,
          txid,
        });
      } catch (e) {
        if (e instanceof StoppedBeforeSending) return await refuse(e.message);
        throw e;
      }
      sessionSpentUsd += feeUsd;
    } catch (e) {
      if (txid) await w.call('abortAction', { reference: txid }, host).catch(() => undefined);
      throw e;
    }
    ctx.committed = true;
    const logUsd = call === 'createAction' ? totalUsd : feeUsd;
    hold(txid, host, full); // until it is sent
    const sw = [...p.sendWith, ...(p.noSend ? [] : [txid])];
    if (sw.length) {
      let sent: ActionResult & { notDelayedResults?: unknown };
      const sendStep = async () =>
        (await w.call(
          'createAction',
          {
            description: p.description.length >= 5 ? p.description : 'bwalletx serve: send',
            options: { sendWith: sw, ...(p.acceptDelayedBroadcast !== undefined && { acceptDelayedBroadcast: p.acceptDelayedBroadcast }) },
          },
          host,
        )) as typeof sent;
      try {
        sent = await sendStep();
      } catch (first) {
        // Once more first: the toolbox's commit is idempotent (an already-committed batch returns its saved result),
        // so a send that went through but whose answer was lost comes back as a plain success.
        say(`${host} ${call}: sending ${txid} failed (${(first as Error)?.message ?? first}); trying once more`);
        try {
          sent = await sendStep();
        } catch (e) {
          throw await sendFailed(e, { call, host, txid, p, spend, ctx });
        }
      }
      result.sendWithResults = sent.sendWithResults;
      result.notDelayedResults = sent.notDelayedResults;
    }
    if (!p.noSend) delete result.noSendChange;
    if (p.returnTXIDOnly) delete result.tx;
    else if (p.knownTxids.length) result.tx = trimToKnown(full, txid, p.knownTxids);
    return { out: result, full, fee, noSend: p.noSend, logUsd, spend };
  };

  /**
   * The send step failed after every check passed. Local mode has no noSend expiry, so nothing may be left locked:
   * try abortAction, which the toolbox only allows while the tx is still nosend and unknown to the network. If it
   * aborts, nothing was paid and the coins are back; if not, the wallet has it (sending, or already out), so it
   * stays counted and logged, and the site gets the txid to check before paying again.
   */
  const sendFailed = async (
    e: unknown,
    c: { call: string; host: string; txid: string; p: Pending; spend: Spend; ctx: Ctx },
  ): Promise<Error> => {
    const err = e as Error & { sendWithResults?: unknown };
    const why = err?.message ?? String(e);
    if (c.p.noSend) {
      // The site's own held builds failed to go; the new one stays held, as it asked. It counts: it is signed.
      c.spend.sent({ detail: `${c.host}: ${c.call} ${c.txid} (noSend: built, not sent)` });
      return Object.assign(new Error(`built ${c.txid} and held it as asked, but sending ${c.p.sendWith.join(', ')} failed: ${why}`), {
        txid: c.txid,
        aborted: false,
        sendWithResults: err?.sendWithResults,
      });
    }
    const said = await w.call('abortAction', { reference: c.txid }, c.host).then(
      (r) => (r as { aborted?: unknown } | null)?.aborted === true,
      () => false,
    );
    // Never take the abort's word alone: in action-batch mode the toolbox aborts its client-side batch and says
    // aborted:true even when storage already committed it (then its monitor sends it later). Only storage with no
    // record of the tx, or one marked invalid by a real abort, proves nothing will go out.
    let stored: string | null | undefined;
    if (said) stored = w.txStatus ? await w.txStatus(c.txid).catch(() => undefined) : undefined;
    const aborted = said && (stored === null || stored === 'invalid');
    if (said && !aborted) say(`${c.host} ${c.call}: the wallet said ${c.txid} was aborted, but storage has it as ${stored ?? 'unknown'}: treating it as sent`);
    if (aborted) {
      release(c.txid);
      c.spend.notSent({ action: 'failed', detail: `${c.host}: ${c.call} ${c.txid}: not sent (${why}); aborted` });
      c.ctx.committed = false; // runAndRefund gives this call's reservation back
      if (c.call === 'signAction') sessionSpentUsd = Math.max(0, sessionSpentUsd - c.p.usd);
      say(`${c.host} ${c.call}: sending ${c.txid} failed (${why}); aborted, nothing paid`);
      return Object.assign(new Error(`payment ${c.txid} was not sent (${why}); it was aborted, so nothing was paid and its coins are back`), {
        txid: c.txid,
        aborted: true,
        sendWithResults: err?.sendWithResults,
      });
    }
    c.spend.unknown({ detail: `${c.host}: ${c.call} ${c.txid}: send failed (${why}); it may be on the network` });
    say(`${c.host} ${c.call}: sending ${c.txid} failed (${why}); the wallet still has it`);
    return Object.assign(
      new Error(`sending payment ${c.txid} failed (${why}), but the wallet may have shared it already: check ${c.txid} before paying again (retry with sendWith, or abortAction if it never went out)`),
      { txid: c.txid, aborted: false, sendWithResults: err?.sendWithResults },
    );
  };

  // Paired mode: the phone's PIN level for getVersion, cached. Asking the phone queues behind its prompts (up to 75 s)
  // while sites give getVersion 1.5–2.5 s, so the answer comes from the cache and the phone is asked in the background.
  let pin: number | undefined;
  let pinAt = 0;
  let pinAsk: Promise<void> | null = null;
  const PIN_TTL_MS = 5 * 60_000;
  const askPin = (site: string) =>
    (pinAsk ??= w
      .call('getVersion', {}, site)
      .then(
        (r) => {
          pin = pinLevelOf(r);
          pinAt = Date.now();
        },
        () => undefined,
      )
      .finally(() => {
        pinAsk = null;
      }));
  const pinLevel = async (site: string) => {
    if (pin === undefined || Date.now() - pinAt > PIN_TTL_MS) {
      const asking = askPin(site);
      // First time only: wait briefly so the first answer can carry it; never long enough for a site to time out.
      if (pin === undefined) await Promise.race([asking, new Promise((r) => setTimeout(r, 1000))]);
    }
    return pin ?? 0;
  };

  const send = (res: ServerResponse, status: number, body: unknown, origin?: string) => {
    res.writeHead(status, {
      'Content-Type': 'application/json',
      ...(origin && { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' }),
    });
    res.end(stringifyBRC100(body));
  };

  let port = o.port ?? BRC100_PORT;
  let prompts: Promise<unknown> = Promise.resolve();
  const pending = new Map<string, Promise<boolean>>();
  const askOwner = (host: string, code: string) => {
    const r = prompts.then(() => (o.confirmPairing ? o.confirmPairing({ origin: host, code }) : false)).catch(() => false);
    prompts = r;
    return r;
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    // DNS rebinding: a page on evil.example resolving to 127.0.0.1 sends Host: evil.example.
    const hostHeader = String(req.headers.host ?? '').toLowerCase();
    if (hostHeader !== `localhost:${port}` && hostHeader !== `127.0.0.1:${port}`) {
      say(`refused Host ${hostHeader || '(none)'}: not localhost:${port}`);
      return send(res, 403, refusal('bwalletx serve: bad Host header'));
    }
    const origin = String(req.headers.origin ?? req.headers.originator ?? '');
    const host = hostOf(origin);
    const ok = host && allowed.has(host) && !insecureOrigin(origin);
    if (req.method === 'OPTIONS') {
      res.writeHead(ok ? 204 : 403, {
        ...(ok && {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Accept, Originator, Authorization',
          'Access-Control-Allow-Private-Network': 'true',
          Vary: 'Origin',
        }),
      });
      return res.end();
    }
    if (!ok) {
      say(`refused ${host || '(no origin)'}: not on the allowlist`);
      return send(res, 403, refusal(`bwalletx serve: ${host || 'this origin'} is not allowed (start with --origin ${host || '<site>'})`));
    }
    const call = (req.url ?? '').replace(/^\/+/, '').split('?')[0];
    if (call === 'pair' && req.method === 'POST') {
      // One prompt per origin at a time; a second request while one is open is refused, not queued.
      if (pending.has(host)) return send(res, 409, refusal('bwalletx serve: a pairing request for this site is already waiting'), origin);
      const code = comparisonCode(host, randomBytes(16).toString('hex'));
      say(`pairing request from ${host}, code ${code}`);
      const p = askOwner(host, code);
      pending.set(host, p);
      // The site gets the code first (chunked) so it can show it while the owner decides.
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': origin, Vary: 'Origin' });
      res.write(`{"code":${JSON.stringify(code)}`);
      const yes = await p.finally(() => pending.delete(host));
      if (!yes) {
        say(`pairing for ${host} refused`);
        return res.end(',"approved":false}');
      }
      const token = issueToken(host);
      say(`paired ${host}`);
      return res.end(`,"approved":true,"token":${JSON.stringify(token)}}`);
    }
    const authed = checkToken(host, bearerOf(req.headers.authorization));
    if (!authed) {
      if (req.method === 'POST' && UNAUTHENTICATED.has(call)) {
        return send(res, 200, call === 'getVersion' ? { version: serveVersion() } : { authenticated: false }, origin);
      }
      say(`refused ${host} ${call || '(no call)'}: not paired (no valid token)`);
      return send(res, 401, refusal('bwalletx serve: this site is not paired; POST /pair and approve it in the serve terminal'), origin);
    }
    // serve answers for itself, so a client can tell a 0.6.1+ serve from an older one. Paired mode adds the phone's
    // PIN level (`; pin=N;`), which sites read.
    if (call === 'getVersion' && req.method === 'POST') {
      if (!w.paired) return send(res, 200, { version: serveVersion() }, origin);
      return send(res, 200, { version: versionWithPin(serveVersion(), await pinLevel(host)) }, origin);
    }
    if (req.method !== 'POST' || !ALLOWED.has(call) || NEVER_FORWARD.has(call) || (w.paired && !PAIRED_FORWARD.has(call))) return send(res, 400, refusal(`bwalletx serve: ${call || 'this call'} is not offered`), origin);

    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > 64 * 1024 * 1024) return send(res, 413, refusal('Request too large'), origin);
      chunks.push(c as Buffer);
    }
    let args: Record<string, unknown>;
    try {
      args = normalizeBRC100WalletByteFields(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) as Record<string, unknown>;
    } catch {
      return send(res, 400, refusal('bwalletx serve: bad JSON'), origin);
    }
    // A browser sends Origin on every call here and a page can't change it. Originator is only the caller's word: good
    // enough for the calls that ask or are capped, not for signing a person in.
    if (isSignInCall(call, args) && !req.headers.origin) {
      say(`refused ${host} ${call}: a sign-in without an Origin header`);
      return send(res, 400, refusal('bwalletx serve: a sign-in needs the Origin header a browser sends'), origin);
    }
    if (w.paired && args && typeof args === 'object' && args.privileged === true) {
      say(`refused ${host} ${call}: privileged calls are never forwarded`);
      return send(res, 400, refusal('bwalletx serve: privileged calls are not offered'), origin);
    }

    // createAction/signAction: gate → sign → log under the account's spend lock, so parallel requests
    // (or another process on the same account) can't all pass the daily cap before any is logged.
    const spends = call === 'createAction' || call === 'signAction';
    return spends ? withSpendLock(o.account, () => runAndRefund(res, call, args, host, origin)) : run(res, call, args, host, origin, { committed: false });
  };

  const run = async (res: ServerResponse, call: string, args: Record<string, unknown>, host: string, origin: string, ctx: Ctx) => {
    let sats = 0;
    // Protocols pinned to one site (pinnedProtocols.ts), and the wallet's own (paymail ownership, Locks, bTrust…), in every mode: b-Aware 612/931.
    const reservedWhy = reservedProtocolRefusal(call, args) ?? pinnedProtocolRefusal(args, origin);
    if (reservedWhy) {
      say(`refused ${host} ${call}: ${reservedWhy}`);
      return send(res, 400, refusal(`bwalletx serve: ${reservedWhy}`), origin);
    }
    const labelWhy = labelRefusal(call, args);
    if (labelWhy) {
      say(`REFUSED ${host} ${call}: ${labelWhy}`);
      return send(res, 400, refusal(`bwalletx serve: ${labelWhy}`), origin);
    }
    const hubWhy = hubProtocolRefusal(call, args, origin);
    if (hubWhy) {
      say(`refused ${host} ${call}: ${hubWhy}`);
      return send(res, 400, refusal(`bwalletx serve: ${hubWhy}`), origin);
    }
    if (isSignInCall(call, args)) {
      const why = signInBindingRefusal(args, origin);
      if (why) {
        say(`refused ${host} ${call}: ${why}`);
        return send(res, 400, refusal(`bwalletx serve: ${why}`), origin);
      }
    }
    let reservedUsd = 0;
    if (!w.paired) {
      const why = localCheck(call, args, host);
      if (why) {
        say(`REFUSED ${host} ${call}: ${why}`);
        return send(res, 400, refusal(`bWalletX agent refused: ${why}`), origin);
      }
    }
    let addedTxid: string | undefined;
    if (call === 'internalizeAction' || call === 'relinquishOutput') {
      // Not spends, so the caps never see them, but both change what the wallet holds (and taking a tx in can send it).
      const stopped = sendsStopped(o.account);
      if (stopped) {
        say(`REFUSED ${host} ${call}: ${stopped}`);
        return send(res, 400, refusal(`bWalletX agent refused: ${stopped} (bwalletx resume)`), origin);
      }
    }
    if (!w.paired) {
      let why = basketRefusal(call, args, { tokens: !!o.allowTokenTransfers });
      if (!why && call === 'relinquishOutput' && !madeBy(readLog(o.account), host).has(String(args.output).split('.')[0]!)) why = 'a site can only remove an output it made itself through this wallet';
      if (!why && call === 'internalizeAction') {
        const r = await incoming(args, host);
        if ('refused' in r) why = r.refused;
        else addedTxid = r.txid;
      }
      if (why) {
        say(`REFUSED ${host} ${call}: ${why}`);
        return send(res, 400, refusal(`bWalletX agent refused: ${why}`), origin);
      }
    }
    if (isAuthProtocolCall(call, args) && !singleSite) {
      say(`refused ${host} ${call}: login signatures need serve to allow exactly one site`);
      return send(res, 400, refusal('bwalletx serve: login (BRC-103) signatures are only made when one site is allowed; restart with a single --origin'), origin);
    }
    if (isAuthProtocolCall(call, args)) {
      const why = loginKeyRefusal(call, args, loginKeys);
      if (why) {
        say(`refused ${host} ${call}: ${why}`);
        return send(res, 400, refusal(`bwalletx serve: ${why}`), origin);
      }
    }
    if (call === 'createAction') {
      const a = args as unknown as CreateActionArgs;
      const named = (a.inputs ?? []).map((i) => i?.outpoint);
      if (!named.every(isPlainOutpoint)) return send(res, 400, refusal('bwalletx serve: an input must name its coin as <txid>.<output number>, in lower case'), origin);
      // Every coin of the wallet the site names, whatever basket it is in: its money, tokens and collectibles.
      const owned = named.length
        ? await (async () => {
            const all = new Set(w.owned ? await w.owned() : []);
            if (w.holding) for (const op of walletCoins(await w.holding(named), madeBy(readLog(o.account), host))) all.add(op);
            return all;
          })().catch(() => null)
        : new Set<string>();
      if (!owned) return send(res, 503, refusal('bwalletx serve: could not read the wallet to check inputs; try again'), origin);
      if (!o.allowTokenTransfers) {
        const mine = namedOwnedInputs(a, owned);
        if (hasTokenOutputs(a) || mine.length) {
          say(`REFUSED ${host} createAction: moves tokens/ordinals (${mine.length ? `spends wallet outputs ${mine.join(', ')}` : 'BSV-21 inscribed output'}), which the USD caps cannot value`);
          return send(res, 400, refusal('bWalletX agent refused: this payment moves tokens or ordinals, which the spending caps cannot value; restart serve with --allow-token-transfers to permit it'), origin);
        }
      }
      sats = outgoingSats(a, owned);
      const usd = sats ? (sats / 1e8) * (await price()) : 0;
      if (usd > maxPerAction + 1e-9) {
        say(`REFUSED ${host} createAction (${sats} sats, $${usd.toFixed(2)}): over the $${maxPerAction} per-payment cap`);
        return send(res, 400, refusal(`bWalletX agent refused: $${usd.toFixed(2)} is over the $${maxPerAction} per-payment cap for sites`), origin);
      }
      if (sessionSpentUsd + usd > budget + 1e-9) {
        say(`REFUSED ${host} createAction (${sats} sats): session budget $${budget} used`);
        return send(res, 400, refusal(`bWalletX agent refused: this serve session's $${budget} budget is used ($${sessionSpentUsd.toFixed(2)} spent)`), origin);
      }
      const g = gateAction(o.account, { kind: 'send', token: 'BSV', usd, to: host });
      if (!g.ok) {
        say(`REFUSED ${host} createAction (${sats} sats): ${g.reason}`);
        return send(res, 400, refusal(`bWalletX agent refused: ${g.reason}`), origin);
      }
      if (g.paper) return send(res, 400, refusal('bWalletX agent is in paper mode: nothing is signed'), origin);
      sessionSpentUsd += usd; // reserved under the spend lock; a failed sign below gives it back
      reservedUsd = usd;
    }
    if (call === 'signAction') {
      // signAction completes (and may send) a tx built earlier, so it is a spend too: same gate as createAction. Its
      // amount isn't in the args (the outputs were counted at createAction; local mode checks the fee after signing
      // below), so it is gated at $0: the kill switch, the account's stop flag, the rate limit and the strategy.
      const g = gateAction(o.account, { kind: 'send', token: 'BSV', usd: 0, to: host });
      if (!g.ok) {
        say(`REFUSED ${host} signAction: ${g.reason}`);
        return send(res, 400, refusal(`bWalletX agent refused: ${g.reason}`), origin);
      }
      if (g.paper) return send(res, 400, refusal('bWalletX agent is in paper mode: nothing is signed'), origin);
    }

    const acts = call === 'createAction' || call === 'signAction';
    try {
      let out: unknown;
      let fee = 0;
      let noSend = acts && (args.options as { noSend?: unknown } | undefined)?.noSend === true;
      let logUsd: number | undefined;
      let spend: Spend | undefined;
      if (!w.paired && acts) {
        const d = await localAction(call, args, host, sats, reservedUsd, ctx);
        if ('refused' in d) {
          say(`REFUSED ${host} ${call}: ${d.refused}`);
          return send(res, 400, refusal(`bWalletX agent refused: ${d.refused}`), origin);
        }
        out = d.out;
        fee = d.fee;
        noSend = d.noSend;
        logUsd = d.logUsd;
        spend = d.spend;
        // The phone broadcasts what it signs; only the CLI's own wallet needs the ARC nudge (never a noSend build).
        relay(d.out, d.noSend, d.full);
      } else if (!w.paired && (call === 'listActions' || (call === 'listOutputs' && !isTokenBasket(args.basket)))) {
        // A token basket gets this far only with --allow-token-transfers, and then it is listed whole.
        out = await listForSite(call, args, madeBy(readLog(o.account), host), (a) => w.call(call, a, host));
      } else if (acts) {
        // The phone signs and sends it. No answer is not a no: only a refusal we know gives the amount back.
        logUsd = reservedUsd;
        spend = beginSpend(o.account, { action: call === 'createAction' ? (sats ? 'send' : 'sign') : 'brc100-signAction', detail: `${host}: ${call}: asked the phone`, usd: reservedUsd, site: host });
        try {
          out = await w.call(call, args, host);
        } catch (e) {
          const detail = `${host}: ${call}: ${messageOf(e)}`;
          if (phoneProvesNotSent(e)) spend.notSent({ detail: `${detail} (not sent)` });
          else {
            ctx.committed = true;
            spend.unknown({ detail: `${detail}; the phone may have sent it` });
          }
          throw e;
        }
      } else {
        out = await w.call(call, args, host);
      }
      if (!w.paired && call === 'abortAction' && typeof args.reference === 'string') {
        release(args.reference);
        signRefs.delete(args.reference);
      }
      if (LOGGED.has(call)) {
        const a = args as { description?: string };
        const r = out as { txid?: string };
        const txid = call === 'internalizeAction' ? addedTxid : r?.txid;
        const spent = sats + fee;
        const usd = logUsd ?? (spent ? (spent / 1e8) * (await price().catch(() => 0)) : 0);
        const tag = noSend && r?.txid ? ' (noSend: built, not sent)' : '';
        const detail = `${host}: ${call}${a.description ? ` "${a.description}"` : ''}${r?.txid ? ` ${r.txid}` : ''}${sats ? ` (${sats} sats)` : ''}${fee ? ` (fee ${fee} sats)` : ''}${tag}`;
        // A payment is on record already (a fee-only one too): this only settles it. Everything else is logged here.
        if (spend) spend.sent({ detail, usd, ...(txid && { txid }) });
        else appendLog(o.account, { at: Date.now(), action: call === 'createAction' ? (sats ? 'send' : 'sign') : `brc100-${call}`, detail, usd, site: host, ...(txid && { txid }) });
        say(`${host} ${call}${a.description ? `: ${a.description}` : ''}${r?.txid ? ` → ${r.txid}` : ''}${tag}`);
      }
      send(res, 200, out ?? {}, origin);
    } catch (e) {
      const err = e as { code?: number; message?: string; name?: string } & Record<string, unknown>;
      say(`${host} ${call} failed: ${err.message ?? String(e)}`);
      if (err.name === 'WalletUnreachable') return send(res, 503, refusal(`bWalletX: ${err.message}`), origin);
      if (err.name === 'WERR_INSUFFICIENT_FUNDS') return send(res, 400, { isError: true, code: 7, totalSatoshisNeeded: err.totalSatoshisNeeded, moreSatoshisNeeded: err.moreSatoshisNeeded }, origin);
      // A failed send names the payment, so the site can check it before paying again.
      const extra = typeof err.txid === 'string' ? { txid: err.txid, aborted: err.aborted === true } : {};
      send(res, 400, { ...refusal(err.message ?? String(e)), ...extra }, origin);
    }
  };
  const runAndRefund = async (res: ServerResponse, call: string, args: Record<string, unknown>, host: string, origin: string) => {
    const before = sessionSpentUsd;
    const ctx: Ctx = { committed: false };
    await run(res, call, args, host, origin, ctx);
    // Refund only what was never signed and sent: once a build passed every check and was handed on, it stays counted.
    if (res.statusCode !== 200 && !ctx.committed && sessionSpentUsd > before) sessionSpentUsd = before;
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => send(res, 500, refusal(e instanceof Error ? e.message : String(e))));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.port ?? BRC100_PORT, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (addr && typeof addr === 'object') port = addr.port;
  return server;
}

export type { WalletInterface };
