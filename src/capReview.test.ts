/**
 * Independent review of PR #30 (Dec 2026): two spends at once never both pass a cap that covers one; a failed or
 * cancelled spend gives its reservation back; every OpNS mint/transfer command passes the gate. Everything is
 * stubbed: no wallet, no network, nothing broadcast.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PrivateKey, Transaction } from '@bsv/sdk';
import { OrdLockV2 } from '@1sat/templates';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const h = vi.hoisted(() => ({
  /** Runs once, right after the gate's first read of the log or the reservations. */
  betweenReads: null as null | (() => void),
  opened: 0,
  names: [] as { outpoint: string; tags: string[] }[],
  send: vi.fn(),
}));

vi.mock('./store', async (orig) => {
  const real = await orig<typeof import('./store')>();
  const then = <T>(v: T) => {
    const f = h.betweenReads;
    h.betweenReads = null;
    f?.();
    return v;
  };
  return { ...real, readLog: (n: string) => then(real.readLog(n)), readReservations: (n: string) => then(real.readReservations(n)) };
});
vi.mock('./brc100Actions', () => ({
  withdrawFrom: vi.fn(),
  brc100Account: async () => {
    h.opened++;
    const key = PrivateKey.fromRandom().toWif();
    return { name: 't', keys: { ordPk: key, payPk: key }, b: { walletBalance: async () => 0 }, w: { wallet: {}, startMonitor: () => undefined, sendWaiting: async () => undefined, close: async () => undefined } };
  },
}));
vi.mock('@1sat/actions', async (orig) => ({
  ...(await orig<typeof import('@1sat/actions')>()),
  listOpns: { execute: async () => ({ outputs: h.names, totalOutputs: h.names.length }) },
  sendOpns: { execute: h.send },
}));

const { gateAction, reserveSpend } = await import('./gate');
const store = await import('./store');
const { mintGate, nameMove, opnsMint, opnsSend, opnsSweep } = await import('./opns/headless');
const { buyListing, listForSale, setSellDeps, unlist } = await import('./sell');

const acct = (p: Partial<import('./store').AccountConfig> = {}): import('./store').AccountConfig => ({
  name: 't', identityAddress: '1Id', payAddress: '1Pay', ordAddress: '1Ord', dailyCapUsd: 3, stopped: false, importedAt: 1, ...p,
});
/** vite is vitest's dependency, not ours: resolve it from there. */
const vitePath = () => createRequire(realpathSync('node_modules/vitest/package.json')).resolve('vite');
const send = (usd: number) => ({ kind: 'send' as const, token: 'BSV', usd, to: '1Dest' });
const config = (p: Partial<import('./store').AccountConfig> = {}) => store.writeConfig({ accounts: { t: acct(p) }, defaultAccount: 't' });
const spentLog = () => store.readLog('t').filter((e) => e.usd > 0);
let home = '';
beforeEach(() => {
  home = process.env.BWALLETX_HOME = mkdtempSync(join(tmpdir(), 'bwx-review-'));
  config();
  h.betweenReads = null;
  h.opened = 0;
  h.names = [];
  h.send.mockReset();
});
afterEach(() => setSellDeps(null));

describe('two spends at once, a cap that covers one', () => {
  test('another process settling while the gate reads is never missed', () => {
    store.addReservation('t', { id: 'other', pid: process.ppid, at: Date.now(), action: 'reserved', detail: 'other process', usd: 2 });
    // The other process settles (log, then drop the reservation; no lock) between this gate's two reads.
    h.betweenReads = () => {
      store.appendLog('t', { at: Date.now(), action: 'send', detail: 'other process', usd: 2 });
      store.removeReservation('t', 'other');
    };
    expect(gateAction('t', send(2))).toMatchObject({ ok: false, rule: 'dailyCap' });
  });

  test('separate processes started together: exactly one reserves', async () => {
    // Each child is a real node process loading this source through vite.
    const script = join(home, 'spender.mjs');
    writeFileSync(
      script,
      `const { createServer } = await import(${JSON.stringify(pathToFileURL(vitePath()).href)});
const vite = await createServer({ root: ${JSON.stringify(process.cwd())}, configFile: false, logLevel: 'silent', server: { middlewareMode: true, hmr: false, ws: false, watch: null }, optimizeDeps: { noDiscovery: true, include: [] } });
const { reserveSpend } = await vite.ssrLoadModule('/src/gate.ts');
process.stdout.write('ready\\n');
await new Promise((r) => process.stdin.once('data', r));
const r = await reserveSpend('t', { kind: 'send', token: 'BSV', usd: 2, to: '1Dest' });
process.stdout.write((r.ok ? 'ok' : 'refused') + '\\n');
process.stdin.once('end', () => process.exit(0));
process.stdin.resume();
`,
    );
    const kids = Array.from({ length: 4 }, () => spawn(process.execPath, [script], { env: { ...process.env, BWALLETX_HOME: home }, stdio: ['pipe', 'pipe', 'inherit'] }));
    const line = (k: (typeof kids)[number], re: RegExp) =>
      new Promise<string>((res, rej) => {
        let buf = '';
        const on = (c: Buffer) => {
          buf += c.toString();
          const m = re.exec(buf);
          if (m) (k.stdout!.off('data', on), res(m[1]!));
        };
        k.stdout!.on('data', on);
        k.once('exit', (code) => rej(new Error(`spender exited ${code}`)));
      });
    try {
      await Promise.all(kids.map((k) => line(k, /(ready)\n/)));
      const answers = kids.map((k) => line(k, /(ok|refused)\n/));
      for (const k of kids) k.stdin!.write('go\n');
      expect((await Promise.all(answers)).sort()).toEqual(['ok', 'refused', 'refused', 'refused']);
      expect(store.readReservations('t')).toHaveLength(1);
    } finally {
      const gone = kids.map((k) => (k.exitCode === null ? new Promise((r) => k.once('exit', r)) : null));
      for (const k of kids) k.stdin!.end();
      await Promise.all(gone);
    }
    // The winner exited without settling (as a crash would): still counted.
    expect((await reserveSpend('t', send(2))).ok).toBe(false);
    expect(spentLog()).toEqual([expect.objectContaining({ action: 'failed', usd: 2 })]);
  }, 60_000);

  test('a send that signs under the spend lock and a reserved spend cannot both pass', async () => {
    const locked = () =>
      store.withSpendLock('t', async () => {
        const g = gateAction('t', send(2));
        if (!g.ok) return false;
        await new Promise((r) => setTimeout(r, 50)); // signing
        store.appendLog('t', { at: Date.now(), action: 'send', detail: 'sent', usd: 2 });
        return true;
      });
    const reserved = async () => (await reserveSpend('t', send(2))).ok;
    for (const order of [[locked, reserved], [reserved, locked]]) {
      home = process.env.BWALLETX_HOME = mkdtempSync(join(tmpdir(), 'bwx-review-'));
      config();
      expect((await Promise.all(order.map((f) => f()))).filter(Boolean)).toHaveLength(1);
    }
  });

  test('two cancels at once cannot both take the last place under the rate limit', async () => {
    config({ ratePerHour: 1 });
    const listed = { outpoint: `${'ab'.repeat(32)}.2`, satoshis: 1, spendable: true, tags: ['id:n1', 'name:alice', 'ordlock:v2'] };
    const execute = vi.fn(async () => ({ txid: 'cd'.repeat(32) }));
    setSellDeps({
      open: async () => ({ name: 't', ctx: { wallet: { listOutputs: async (a: { basket: string }) => ({ outputs: a.basket === 'opns' ? [listed] : [] }) } as never, chain: 'main', isBaseWallet: true }, sendWaiting: async () => undefined, close: async () => undefined }),
      reserve: (n, a) => reserveSpend(n, a),
      stopped: () => false,
      records: { load: () => [], save: () => undefined },
      actions: { cancelOpnsListing: { execute } } as never,
    });
    const both = await Promise.all([1, 2].map(() => unlist({ outpoint: `${'ab'.repeat(32)}_2` })));
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(store.readReservations('t')).toEqual([]);
  });

  test('two name moves at once: one passes', async () => {
    config({ dailyCapUsd: 15 });
    const both = await Promise.all([nameMove('t', 'alice', '1Owner'), nameMove('t', 'bobby', '1Owner')]);
    expect(both.filter((m) => !('refused' in m))).toHaveLength(1);
  });
});

describe('a failed or cancelled spend gives its reservation back', () => {
  const setup = (execute: (ctx: { wallet: { createAction: (a: unknown) => Promise<unknown> } }) => Promise<unknown>) => {
    config({ dailyCapUsd: 100 });
    const tx = new Transaction();
    tx.addOutput({ lockingScript: OrdLockV2.lock(PrivateKey.fromRandom().toAddress(), PrivateKey.fromRandom().toAddress(), 100_000), satoshis: 1 });
    const wallet = {
      listOutputs: async (a: { basket: string }) => ({ outputs: a.basket === 'opns' ? [{ outpoint: `${'ab'.repeat(32)}.2`, satoshis: 1, spendable: true, tags: ['id:n1', 'name:alice'] }] : [] }),
      createAction: async () => ({ txid: 'cd'.repeat(32) }),
    };
    setSellDeps({
      open: async () => ({ name: 't', ctx: { wallet: wallet as never, chain: 'main', isBaseWallet: true }, sendWaiting: async () => undefined, close: async () => undefined }),
      fetchTx: async () => tx,
      unspent: async () => true,
      rate: async () => 50,
      reserve: (n, a) => reserveSpend(n, a),
      stopped: () => false,
      actions: { buyOrdinal: { execute }, sellOpns: { execute } } as never,
    });
  };
  const outpoint = `${'ab'.repeat(32)}_0`;
  const name = `${'ab'.repeat(32)}_2`;
  const nothingHeld = () => {
    expect(store.readReservations('t')).toEqual([]);
    expect(spentLog()).toEqual([]);
  };

  test('cancelled at the prompt: buy-listing and list', async () => {
    const execute = vi.fn();
    setup(execute);
    expect((await buyListing({ outpoint, confirm: async () => false })).text).toMatch(/Not confirmed/);
    nothingHeld();
    expect((await listForSale({ outpoint: name, priceSats: 1, confirm: async () => false })).text).toMatch(/Not confirmed/);
    nothingHeld();
    expect(execute).not.toHaveBeenCalled();
  });

  test('the prompt itself throwing (Ctrl-C)', async () => {
    setup(vi.fn());
    await expect(buyListing({ outpoint, confirm: async () => Promise.reject(new Error('aborted')) })).rejects.toThrow('aborted');
    nothingHeld();
  });

  test('the builder throwing before the wallet is asked to sign: released', async () => {
    setup(async () => {
      throw new Error('BEEF fetch failed');
    });
    await expect(buyListing({ outpoint })).rejects.toThrow(/Purchase failed: BEEF fetch failed/);
    nothingHeld();
    await expect(listForSale({ outpoint: name, priceSats: 1 })).rejects.toThrow(/Listing failed: BEEF fetch failed/);
    nothingHeld();
  });

  test('the builder throwing after the wallet signed: counted', async () => {
    setup(async (ctx) => {
      await ctx.wallet.createAction({});
      throw new Error('socket hang up');
    });
    await expect(buyListing({ outpoint })).rejects.toThrow('socket hang up');
    expect(store.readReservations('t')).toEqual([]);
    expect(spentLog()).toEqual([expect.objectContaining({ action: 'failed' })]);
  });
});

describe('opns send and sweep pass the gate', () => {
  const held = (name: string) => ({ outpoint: `${'ef'.repeat(32)}.0`, tags: [`name:${name}`, `id:${name}`] });
  const commands = {
    send: () => opnsSend({ account: 't', names: ['alice'], to: '1Owner' }),
    sweep: () => opnsSweep({ account: 't', to: '1Owner', namesOnly: true }),
  };
  for (const [what, run] of Object.entries(commands)) {
    test(`${what}: stopped or over the cap, the builder is never called`, async () => {
      h.names = [held('alice')];
      expect((await run()).names).toEqual([expect.objectContaining({ action: 'refused', error: expect.stringMatching(/Over today's cap/) })]);
      config({ dailyCapUsd: 100, stopped: true });
      expect((await run()).names).toEqual([expect.objectContaining({ action: 'refused', error: expect.stringMatching(/stopped/) })]);
      expect(h.send).not.toHaveBeenCalled();
      expect(store.readReservations('t')).toEqual([]);
    });

    test(`${what}: sent is counted at the tier; an early failure is released; a late one is counted`, async () => {
      h.names = [held('alice')];
      config({ dailyCapUsd: 100 });
      h.send.mockRejectedValueOnce(new Error('no BEEF'));
      expect((await run()).names[0]).toMatchObject({ action: 'failed' });
      expect(spentLog()).toEqual([]);
      h.send.mockResolvedValueOnce({ error: 'no funding' });
      await run();
      expect(spentLog()).toEqual([]);
      h.send.mockResolvedValueOnce({ txid: 'aa'.repeat(32) });
      expect((await run()).names[0]).toMatchObject({ action: 'sent' });
      expect(spentLog()).toEqual([expect.objectContaining({ action: `opns-${what}`, usd: 10 })]);
      h.send.mockResolvedValueOnce({ txid: 'bb'.repeat(32), error: 'broadcast timed out' });
      // A new day's log: without an owner PIN the cap is $10, one 5+ character name.
      home = process.env.BWALLETX_HOME = mkdtempSync(join(tmpdir(), 'bwx-review-'));
      config({ dailyCapUsd: 100 });
      expect((await run()).names[0]).toMatchObject({ action: 'failed' });
      expect(spentLog().at(-1)).toMatchObject({ action: 'failed', usd: 10 });
      expect(store.readReservations('t')).toEqual([]);
    });
  }
});

describe('opns mint passes the gate before it starts', () => {
  const paper = () => store.setLoaded('t', { mode: 'paper', loadedAt: Date.now(), strategy: { name: 'p', rules: { tokens: ['opns'], actions: ['list'] } } } as never);

  test('an ordinary account (even with the cap used up) passes and nothing is logged or reserved', () => {
    config({ dailyCapUsd: 1 });
    store.appendLog('t', { at: Date.now(), action: 'send', detail: 'spent before the cap was lowered', usd: 4 });
    mintGate('t');
    expect(store.readLog('t')).toHaveLength(1);
    expect(store.readReservations('t')).toEqual([]);
  });

  test('paper mode: refused before the wallet is opened', async () => {
    const names = join(home, 'names.txt');
    writeFileSync(names, 'alice\n');
    paper();
    await expect(opnsMint({ account: 't', files: [names], budgetSats: 1000, quiet: true })).rejects.toThrow(/Paper mode/);
    expect(h.opened).toBe(0);
  });

  test('the rate limit applies', () => {
    config({ ratePerHour: 1, dailyCapUsd: null });
    store.appendLog('t', { at: Date.now(), action: 'send', detail: 'one', usd: 1 });
    expect(() => mintGate('t')).toThrow(/Rate limit/);
  });

  test('a stopped account is left to the run, which reports it', () => {
    config({ stopped: true });
    expect(() => mintGate('t')).not.toThrow();
  });
});
