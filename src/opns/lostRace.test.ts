// 12 Dec 2026, account "opns", stalled at 18,897 names: our "wap" mint (02:01:25Z) was built on the "wa" node
// 753172b4…:0; someone else's "waehj" mint 05b44799… (block 979452) spent that node at 02:06:31. The batch then
// waited for ever for our dead mint ("still catching up"). These pin the fix: the dead mint is dropped, the names are
// rebuilt from the live tree (or given up after N lost races), `opns repair` clears old stuck files, and the wallet
// gets back the inputs the dead mint reserved.
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import type { Transaction } from '@bsv/sdk';
import { OpnsTree, type KV } from './opnsTree.js';
import { findLostRace, LostRaceError, mineName, type LostRace, type MineChar } from './opnsRegister.js';
import { applyLostRace, buildQueue, gaveUp, newState, runHeadless, type MineFn, type RunDeps, type State } from './batch.js';
import { releaseDeadMints } from './lostRace.js';
import { ledgerNames, ledgerSet, appendLedger, retractLedger } from './opnsOwner.js';
import type { Db } from '../repair.js';
import type { Fetch } from './services.js';

const memKV = (): KV => {
  let v: string | null = null;
  return { getItem: () => v, setItem: (_k, x) => (v = x) };
};
const pad = (p: string) => p.padEnd(64, '0');
const WA = pad('753172b4'); // the "wa" node our "wap" mint spent (output 0)
const W = pad('a11ce0'); // our "wap" mint: never confirmed
const FOREIGN = pad('05b44799'); // someone else's "waehj" mint, block 979452: spent WA.0 first
const R = pad('beef01'); // our new "war" mint, built on the live node

const instantMiner: MineChar = async () => ({ nonce: new Array(32).fill(0), hash: new Array(32).fill(0) });
const fakeNode = (outpoint: string, domain: string) => ({
  outpoint,
  beef: [],
  tx: {} as Transaction,
  vout: Number(outpoint.split('.')[1]),
  state: { claimed: [0], domain, pow: new Array(32).fill(1) },
});

/** Our cache right after the "wap" mint: "wa" restated at W.0, "wap" child at W.1, WA.0 marked spent. */
const stuckTree = (at = 1_000) => {
  let t = at;
  const tree = new OpnsTree(memKV(), 'k', () => t);
  tree.record(`${WA}.0`, 'wa', { txid: W, newDomain: 'wap', childOutpoint: `${W}.1` });
  return { tree, tick: (ms: number) => (t += ms), now: () => t };
};

type Chain = { spent: Record<string, string | null>; known: Set<string>; mine?: Record<string, { outpoint: string; domain: string }>; taken?: Set<string> };
/** A fake WhatsOnChain + 1Sat indexer. `spent[outpoint]` = spender txid (null/absent = unspent). */
const chain = (c: Chain): Fetch =>
  (async (url: string) => {
    const spent = /\/tx\/([0-9a-f]{64})\/(\d+)\/spent$/.exec(url);
    if (spent) {
      const by = c.spent[`${spent[1]}.${spent[2]}`];
      return by ? new Response(JSON.stringify({ txid: by, vin: 0 })) : new Response('', { status: 404 });
    }
    const hash = /\/tx\/hash\/([0-9a-f]{64})$/.exec(url);
    if (hash) return c.known.has(hash[1]) ? new Response(JSON.stringify({ txid: hash[1], vin: [] })) : new Response('', { status: 404 });
    const name = decodeURIComponent(url.split('/').pop() ?? '');
    if (url.includes('/origin/')) return c.taken?.has(name) ? new Response(JSON.stringify({ outpoint: 'x.1' })) : new Response('{}', { status: 404 });
    if (url.includes('/mine/')) {
      const m = c.mine?.[name];
      return m ? new Response(JSON.stringify(m)) : new Response('{}', { status: 404 });
    }
    return new Response('{}', { status: 404 });
  }) as Fetch;

/** The 12 Dec chain: WA.0 spent by FOREIGN (mined), FOREIGN.0 the live "wa" node; W unknown. Indexer still says WA.0. */
const dec12 = (): Chain => ({
  spent: { [`${WA}.0`]: FOREIGN },
  known: new Set([WA, FOREIGN]),
  mine: { war: { outpoint: `${WA}.0`, domain: 'wa' }, wap: { outpoint: `${WA}.0`, domain: 'wa' } },
});

/** Loads: our dead W is unknown to every provider; WA and FOREIGN are "wa" nodes. */
const load = async (_c: unknown, op: string) => {
  if (op.startsWith(W)) throw new Error(`The txid ${W} parameter must be valid transaction on chain main`);
  return fakeNode(op, op.startsWith(R) ? 'war' : 'wa');
};

describe('findLostRace', () => {
  test("our mint's parent spent by someone else's tx, ours unknown to the chain: lost", async () => {
    const { tree } = stuckTree();
    expect(await findLostRace(chain(dec12()), tree, W)).toEqual({ txid: W, parent: `${WA}.0`, by: FOREIGN });
  });

  test('parent spent by our own mint: alive (and remembered)', async () => {
    const { tree } = stuckTree();
    expect(await findLostRace(chain({ spent: { [`${WA}.0`]: W }, known: new Set([W]) }), tree, W)).toBeNull();
    expect(tree.isAlive(W)).toBe(true);
  });

  test('never drops a mint WhatsOnChain knows, nor on an unclear answer', async () => {
    const { tree } = stuckTree();
    expect(await findLostRace(chain({ ...dec12(), known: new Set([W, FOREIGN]) }), tree, W)).toBeNull();
    const flaky = (async () => new Response('', { status: 429 })) as unknown as Fetch;
    expect(await findLostRace(flaky, tree, W)).toBeNull();
  });

  test('walks up through our own unconfirmed mints to the one that lost', async () => {
    const { tree } = stuckTree();
    const X = pad('c0ffee');
    tree.record(`${W}.1`, 'wap', { txid: X, newDomain: 'wapx', childOutpoint: `${X}.1` });
    expect(await findLostRace(chain(dec12()), tree, X)).toEqual({ txid: W, parent: `${WA}.0`, by: FOREIGN });
  });
});

describe('OpnsTree.dropLost', () => {
  test('drops the dead mint and everything of ours built on it; the parent stays marked spent', () => {
    const { tree } = stuckTree();
    const X = pad('c0ffee');
    tree.record(`${W}.1`, 'wap', { txid: X, newDomain: 'wapx', childOutpoint: `${X}.1` });
    const B = pad('b0b0'); // unrelated live mint
    tree.record(`${pad('ab')}.0`, 'b', { txid: B, newDomain: 'bo', childOutpoint: `${B}.1` });
    const gone = tree.dropLost(W);
    expect(gone.txids.sort()).toEqual([W, X].sort());
    expect(gone.names.sort()).toEqual(['wap', 'wapx']);
    expect(tree.isOurs('wap')).toBe(false);
    expect(tree.isOurs('wapx')).toBe(false);
    expect(tree.best('war')).toBeNull();
    expect(tree.isSpent(`${WA}.0`)).toBe(true);
    expect(tree.isSpent(`${W}.1`)).toBe(false);
    expect(tree.isOurs('bo')).toBe(true);
  });

  test('cache files written before the fix (no txs) still trace the parent through the spent stamps', () => {
    const kv = memKV();
    kv.setItem('k', JSON.stringify({
      v: 1,
      nodes: { wa: { domain: 'wa', outpoint: `${W}.0`, txid: W, at: Date.now() }, wap: { domain: 'wap', outpoint: `${W}.1`, txid: W, at: Date.now() } },
      spent: { [`${WA}.0`]: Date.now() },
      names: { wap: Date.now() },
    }));
    // Stamps must match: rewrite with one shared `at`.
    const at = Date.now();
    const s = JSON.parse(kv.getItem('k')!);
    s.nodes.wa.at = s.nodes.wap.at = s.spent[`${WA}.0`] = s.names.wap = at;
    kv.setItem('k', JSON.stringify(s));
    const tree = new OpnsTree(kv, 'k');
    expect(tree.parentOf(W)).toBe(`${WA}.0`);
    expect(tree.dropLost(W).names).toEqual(['wap']);
    expect(tree.isOurs('wap')).toBe(false);
  });
});

describe('mineName after a lost race (12 Dec 2026, "wa*")', () => {
  test('drops our dead "wap" mint at once and builds "war" on the live node: no waiting', async () => {
    const { tree, tick, now } = stuckTree();
    tick(60_000); // young: the 30-minute ghost rule would still be waiting
    const events: LostRace[] = [];
    const minted: string[] = [];
    const mint = async (_c: unknown, n: ReturnType<typeof fakeNode>, ch: number) => {
      minted.push(n.outpoint);
      return { txid: R, newDomain: n.state.domain + String.fromCharCode(ch), childOutpoint: `${R}.1` };
    };
    const steps = await mineName(
      { ctx: {} as never, fetch: chain(dec12()), tree, now, mineChar: instantMiner, load: load as never, mint: mint as never, onLostRace: (e) => void events.push(e) },
      'war',
      new AbortController().signal,
      () => undefined,
    );
    expect(steps.map((s) => s.newDomain)).toEqual(['war']);
    expect(minted).toEqual([`${FOREIGN}.0`]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ txid: W, by: FOREIGN, names: ['wap'], txids: [W], own: false });
    expect(tree.isOurs('wap')).toBe(false);
  });

  test('a mint refused on our dead node: dropped, rebuilt on the live node, counted against the name', async () => {
    const { tree, now } = stuckTree();
    // The start check can't tell yet (WhatsOnChain busy), so we mine on W.0 and the wallet refuses it.
    // WhatsOnChain answers 503 until our first mint attempt.
    let busy = true;
    const base = chain(dec12());
    const f = (async (url: string) => (url.includes('/spent') && busy ? new Response('', { status: 503 }) : base(url))) as Fetch;
    const loadOurs = async (_c: unknown, op: string) => fakeNode(op, 'wa');
    const tries: string[] = [];
    const mint = async (_c: unknown, n: ReturnType<typeof fakeNode>, ch: number) => {
      tries.push(n.outpoint);
      busy = false;
      if (n.outpoint.startsWith(W)) throw new Error('Transaction rejected: missing inputs (double spend)');
      return { txid: R, newDomain: n.state.domain + String.fromCharCode(ch), childOutpoint: `${R}.1` };
    };
    const events: LostRace[] = [];
    const steps = await mineName(
      { ctx: {} as never, fetch: f, tree, now, mineChar: instantMiner, load: loadOurs as never, mint: mint as never, onLostRace: (e) => void events.push(e) },
      'war',
      new AbortController().signal,
      () => undefined,
    );
    expect(tries).toEqual([`${W}.0`, `${FOREIGN}.0`]);
    expect(steps.map((s) => s.txid)).toEqual([R]);
    expect(events.map((e) => [e.txid, e.own])).toEqual([[W, true]]);
  });

  test('gives up after maxLostRaces', async () => {
    const { tree, now } = stuckTree();
    // WhatsOnChain answers 503 until our first mint attempt.
    let busy = true;
    const base = chain(dec12());
    const f = (async (url: string) => (url.includes('/spent') && busy ? new Response('', { status: 503 }) : base(url))) as Fetch;
    const mint = async () => {
      busy = false;
      throw new Error('missing inputs');
    };
    await expect(
      mineName(
        { ctx: {} as never, fetch: f, tree, now, mineChar: instantMiner, load: (async (_c: unknown, op: string) => fakeNode(op, 'wa')) as never, mint: mint as never, maxLostRaces: 1 },
        'war',
        new AbortController().signal,
        () => undefined,
      ),
    ).rejects.toBeInstanceOf(LostRaceError);
  });

  test("someone else's node refused as spent counts as a lost race too", async () => {
    const tree = new OpnsTree(memKV(), 'k');
    const OTHER = pad('0712');
    const c: Chain = { spent: { [`${FOREIGN}.0`]: OTHER }, known: new Set([FOREIGN, OTHER]), mine: { war: { outpoint: `${FOREIGN}.0`, domain: 'wa' } } };
    // Indexer and WhatsOnChain see the node as live when we start, then the other miner gets there first.
    let start = true;
    const base = chain(c);
    const f = (async (url: string) => (start && url.includes('/spent') ? new Response('', { status: 404 }) : base(url))) as Fetch;
    const mint = async () => {
      start = false;
      throw new Error('DOUBLE_SPEND_ATTEMPTED');
    };
    const events: LostRace[] = [];
    await expect(
      mineName(
        { ctx: {} as never, fetch: f, tree, mineChar: instantMiner, load: (async (_c: unknown, op: string) => fakeNode(op, 'wa')) as never, mint: mint as never, maxLostRaces: 1, onLostRace: (e) => void events.push(e) },
        'war',
        new AbortController().signal,
        () => undefined,
      ),
    ).rejects.toThrow(/Gave up on "war" after 1 lost race/);
    expect(events[0]).toMatchObject({ parent: `${FOREIGN}.0`, by: OTHER, own: true, txids: [] });
  });
});

describe('batch: lost races never block the run', () => {
  const st = (names: string[]): State => newState('opns', buildQueue([names]), { budgetSats: 1e9 });
  const deps = (mine: MineFn, o: Partial<RunDeps> = {}): RunDeps => ({
    fetch: chain({ spent: {}, known: new Set() }),
    mine,
    list: async (n) => `${n}-list`,
    isListed: async () => false,
    rate: async () => 50,
    charsNeeded: async () => 1,
    isOurs: () => false,
    perCharSats: 1000,
    listFeeSats: 200,
    save: () => undefined,
    onUpdate: () => undefined,
    sleep: async () => undefined,
    ...o,
  });

  test('applyLostRace: "wap" goes back to pending, its spend and listing are taken back', () => {
    const s0 = st(['wap', 'war']);
    const s: State = {
      ...s0,
      spentSats: 1200,
      charsTotal: 1,
      items: [{ ...s0.items[0], status: 'done', txids: [W], chars: 1, listed: true, listTxid: 'L', priceSats: 9 }, s0.items[1]],
    };
    const r = applyLostRace(s, { txids: [W], names: ['wap'], by: FOREIGN, parent: `${WA}.0` }, { perCharSats: 1000, listFeeSats: 200 });
    expect(r.requeued).toEqual([0]);
    expect(r.state.items[0]).toMatchObject({ status: 'pending', txids: [], chars: 0, listed: undefined, listTxid: undefined, lostRaces: 1 });
    expect(r.state.items[0].note).toMatch(/Lost the race/);
    expect(r.state.spentSats).toBe(0);
    expect(r.state.charsTotal).toBe(0);
  });

  test('the dead "wap" is re-queued and mined again; the run finishes', async () => {
    const s0 = st(['wap', 'war']);
    const start: State = { ...s0, items: [{ ...s0.items[0], status: 'done', txids: [W], chars: 1, listed: false }, s0.items[1]] };
    const calls: string[] = [];
    const mine: MineFn = async (name, _l, _s, _p, opts) => {
      calls.push(name);
      if (name === 'war') await opts?.onLostRace?.({ name, txid: W, parent: `${WA}.0`, by: FOREIGN, txids: [W], names: ['wap'], own: false });
      return [{ txid: `${name}-tx2`, newDomain: name }];
    };
    const res = await runHeadless(deps(mine), start, new AbortController().signal);
    expect(res.stopped).toBe('finished');
    expect(calls).toEqual(['war', 'wap']);
    expect(res.state.items.map((i) => [i.name, i.status, i.txids])).toEqual([
      ['wap', 'done', ['wap-tx2']],
      ['war', 'done', ['war-tx2']],
    ]);
  });

  test('a name the other miner took after we lost it is skipped, not "ours"', async () => {
    const s0 = st(['wap']);
    const start: State = { ...s0, items: [{ ...s0.items[0], lostRaces: 1, note: 'Lost the race' }] };
    const mine: MineFn = async () => {
      throw new Error('should not mine a taken name');
    };
    const res = await runHeadless(
      deps(mine, { fetch: chain({ spent: {}, known: new Set(), taken: new Set(['wap']) }), takenOwner: async () => 'ours' }),
      start,
      new AbortController().signal,
    );
    expect(res.state.items[0]).toMatchObject({ status: 'skipped' });
    expect(res.state.items[0].note).toMatch(/another miner/);
  });

  test('LostRaceError gives the name up and moves on; later runs skip it', async () => {
    const calls: string[] = [];
    const mine: MineFn = async (name) => {
      calls.push(name);
      if (name === 'waehj') throw new LostRaceError(name, 3, FOREIGN);
      return [{ txid: `${name}-tx`, newDomain: name }];
    };
    const logs: string[] = [];
    const res = await runHeadless(deps(mine, { log: (m) => logs.push(m) }), st(['waehj', 'war']), new AbortController().signal);
    expect(res.stopped).toBe('finished');
    expect(res.state.items[0]).toMatchObject({ status: 'error', lostRaces: 3 });
    expect(gaveUp(res.state.items[0])).toBe(true);
    expect(res.state.items[1].status).toBe('done');
    expect(logs.some((l) => /Gave up on "waehj" after 3 lost races/.test(l))).toBe(true);
    calls.length = 0;
    const again = await runHeadless(deps(mine), res.state, new AbortController().signal);
    expect(calls).toEqual([]);
    expect(again.state.items[0].status).toBe('error');
  });

  test('own lost races are counted and the remaining allowance is passed to the miner', async () => {
    const seen: (number | undefined)[] = [];
    const mine: MineFn = async (name, _l, _s, _p, opts) => {
      seen.push(opts?.maxLostRaces);
      await opts?.onLostRace?.({ name, parent: `${WA}.0`, by: FOREIGN, txids: [], names: [], own: true });
      return [{ txid: `${name}-tx`, newDomain: name }];
    };
    const res = await runHeadless(deps(mine, { maxLostRaces: 5 }), st(['war']), new AbortController().signal);
    expect(seen).toEqual([5]);
    expect(res.state.items[0]).toMatchObject({ status: 'done', lostRaces: 1 });
  });
});

// ---- the wallet ---------------------------------------------------------------------------------------------

type Row = Record<string, unknown>;
const fakeDb = (tables: Record<string, Row[]>): Db => (t: string) => ({
  where: (q: Row) => {
    const rows = () => (tables[t] ?? []).filter((r) => Object.entries(q).every(([k, v]) => r[k] === v));
    return {
      then: (res: (v: Row[]) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(rows()).then(res, rej),
      first: async () => rows()[0],
      update: async (u: Row) => {
        const hit = rows();
        for (const r of hit) Object.assign(r, u);
        return hit.length;
      },
    };
  },
});

describe('releaseDeadMints: no funds lost', () => {
  const L = pad('1157'); // our listing of "wap", built on W's outputs (also dead)
  const C1 = pad('c1');
  const C2 = pad('c2');
  const wallet = () => ({
    transactions: [
      { transactionId: 1, txid: C1, status: 'completed' },
      { transactionId: 2, txid: C2, status: 'completed' },
      { transactionId: 10, txid: W, status: 'unproven' },
      { transactionId: 11, txid: L, status: 'sending' },
      { transactionId: 3, txid: WA, status: 'completed' },
    ],
    proven_tx_reqs: [
      { txid: W, status: 'unmined' },
      { txid: L, status: 'sending' },
    ] as Row[],
    outputs: [
      // W's funding coin, and the "wa" tree node W spent (the other miner's tx holds it now)
      { outputId: 100, transactionId: 1, txid: C1, vout: 0, satoshis: 5000, spendable: false, spentBy: 10 },
      { outputId: 101, transactionId: 3, txid: WA, vout: 0, satoshis: 1, spendable: false, spentBy: 10 },
      // W's outputs: restated node, child, inscription, change (the change and inscription spent by the listing L)
      { outputId: 110, transactionId: 10, txid: W, vout: 0, satoshis: 1, spendable: true, spentBy: null },
      { outputId: 111, transactionId: 10, txid: W, vout: 1, satoshis: 1, spendable: true, spentBy: null },
      { outputId: 112, transactionId: 10, txid: W, vout: 2, satoshis: 1, spendable: false, spentBy: 11 },
      { outputId: 113, transactionId: 10, txid: W, vout: 3, satoshis: 3000, spendable: false, spentBy: 11 },
      // L's extra funding coin and its own outputs
      { outputId: 102, transactionId: 2, txid: C2, vout: 1, satoshis: 700, spendable: false, spentBy: 11 },
      { outputId: 120, transactionId: 11, txid: L, vout: 0, satoshis: 1, spendable: true, spentBy: null },
      { outputId: 121, transactionId: 11, txid: L, vout: 1, satoshis: 2900, spendable: true, spentBy: null },
    ] as Row[],
  });
  const unknownToChain = { getTx: async () => null, isUnspent: async (txid: string) => (txid === WA ? false : true) };

  test('the dead mint and the listing built on it fail; their coins come back; their outputs are voided', async () => {
    const t = wallet();
    const r = await releaseDeadMints(fakeDb(t), [W], unknownToChain);
    expect(r.kept).toEqual([]);
    expect(r.failed.sort()).toEqual([W, L].sort());
    expect(r.freed.sort((a, b) => a.satoshis - b.satoshis)).toEqual([
      { outpoint: `${C2}.1`, satoshis: 700 },
      { outpoint: `${C1}.0`, satoshis: 5000 },
    ]);
    const out = (id: number) => t.outputs.find((o) => o.outputId === id)!;
    expect(out(100)).toMatchObject({ spendable: true, spentBy: null });
    expect(out(102)).toMatchObject({ spendable: true, spentBy: null });
    expect(out(101)).toMatchObject({ spendable: false, spentBy: null }); // the tree node: spent on chain by the other miner
    for (const id of [110, 111, 112, 113, 120, 121]) expect(out(id)).toMatchObject({ spendable: false, spentBy: null });
    expect(t.transactions.find((x) => x.txid === W)!.status).toBe('failed');
    expect(t.transactions.find((x) => x.txid === L)!.status).toBe('failed');
    expect(t.proven_tx_reqs.map((x) => x.status)).toEqual(['doubleSpend', 'doubleSpend']);
    expect(r.voided).toHaveLength(6);
  });

  test('never touches a tx the chain knows, a mined one, or one this wallet never had', async () => {
    const t = wallet();
    const before = JSON.stringify(t);
    const known = await releaseDeadMints(fakeDb(t), [W], { ...unknownToChain, getTx: async () => ({ vin: [] }) });
    expect(known.kept[0].reason).toMatch(/WhatsOnChain has it/);
    const flaky = await releaseDeadMints(fakeDb(t), [W], { ...unknownToChain, getTx: async () => Promise.reject(new Error('429')) });
    expect(flaky.kept[0].reason).toMatch(/run again later/);
    const mined = await releaseDeadMints(fakeDb(t), [C1], unknownToChain);
    expect(mined.kept[0].reason).toMatch(/mined/);
    const none = await releaseDeadMints(fakeDb(t), [pad('99')], unknownToChain);
    expect(none.kept[0].reason).toMatch(/not in this wallet/);
    expect(JSON.stringify(t)).toBe(before);
  });

  test('a mined child means it was not dead after all: nothing changes', async () => {
    const t = wallet();
    t.transactions.find((x) => x.txid === L)!.status = 'completed';
    const before = JSON.stringify(t);
    const r = await releaseDeadMints(fakeDb(t), [W], unknownToChain);
    expect(r.kept[0].reason).toMatch(/not dead after all/);
    expect(JSON.stringify(t)).toBe(before);
  });
});

describe('ledger retraction', () => {
  test('a !name line takes a name back out until it is added again', () => {
    expect([...ledgerSet('wap\nwar\n!wap  # lost race\n')]).toEqual(['war']);
    expect([...ledgerSet('wap\n!wap\nwap\n')]).toEqual(['wap']);
    const dir = mkdtempSync(join(tmpdir(), 'bwx-ledger-'));
    appendLedger(dir, ['wap', 'war']);
    retractLedger(dir, ['wap'], 'lost race');
    expect([...ledgerNames(dir)].sort()).toEqual(['war']);
  });
});

// ---- opns repair on a stuck account (the 12 Dec files) -------------------------------------------------------

describe('opns repair', () => {
  const prevHome = process.env.BWALLETX_HOME;
  afterEach(() => {
    if (prevHome === undefined) delete process.env.BWALLETX_HOME;
    else process.env.BWALLETX_HOME = prevHome;
  });

  test('clears the stuck "wa" batch: dead mint dropped, "wap" re-queued, wait cleared', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bwx-repair-'));
    process.env.BWALLETX_HOME = dir;
    const { opnsRepair, statePath, treePath } = await import('./headless.js');
    // The tree cache as 0.6.3 left it (no txs map).
    const at = Date.now() - 3600_000;
    writeFileSync(
      treePath('opns'),
      JSON.stringify({
        v: 1,
        nodes: { wa: { domain: 'wa', outpoint: `${W}.0`, txid: W, at }, wap: { domain: 'wap', outpoint: `${W}.1`, txid: W, at } },
        spent: { [`${WA}.0`]: at },
        names: { wap: at },
      }),
    );
    const s0 = newState('opns', buildQueue([['wap', 'war']]), { budgetSats: 1e9 });
    const stuck: State = {
      ...s0,
      spentSats: 1950,
      charsTotal: 1,
      items: [{ ...s0.items[0], status: 'done', txids: [W], chars: 1 }, { ...s0.items[1], status: 'pending', note: 'Waiting for confirmations: … still catching up' }],
      waiting: { name: 'war', since: at, until: at + 480_000, reason: 'still catching up' },
    };
    writeFileSync(statePath('opns'), JSON.stringify(stuck));

    const dry = await opnsRepair({ account: 'opns', dryRun: true, fetch: chain(dec12()) });
    expect(dry.races.map((r) => r.txid)).toEqual([W]);
    expect(JSON.parse(readFileSync(statePath('opns'), 'utf8')).waiting).toBeTruthy(); // dry run: unchanged

    const r = await opnsRepair({ account: 'opns', fetch: chain(dec12()) });
    expect(r.races).toEqual([{ txid: W, parent: `${WA}.0`, by: FOREIGN, txids: [W], names: ['wap'] }]);
    expect(r.requeued).toEqual(['wap']);
    expect(r.clearedWait).toBe('war');
    expect(r.walletError).toBeTruthy(); // no such account here: the wallet part is reported, not faked
    const after = JSON.parse(readFileSync(statePath('opns'), 'utf8')) as State;
    expect(after.waiting).toBeUndefined();
    expect(after.items[0]).toMatchObject({ name: 'wap', status: 'pending', txids: [], lostRaces: 1 });
    expect(after.spentSats).toBe(0);
    const tree = new OpnsTree({ getItem: () => readFileSync(treePath('opns'), 'utf8'), setItem: () => undefined }, 'k');
    expect(tree.isOurs('wap')).toBe(false);
    expect(tree.best('war')).toBeNull();
    // Running it again finds nothing.
    expect((await opnsRepair({ account: 'opns', fetch: chain(dec12()) })).races).toEqual([]);
  });
});
