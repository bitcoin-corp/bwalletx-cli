/**
 * The kill switch fails closed, and STOP / the account's stop flag / the cap are read again right before every
 * broadcast, not only at the start of a spend. Throwaway keys and fake wallets, a fake network: nothing is broadcast.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { OrdLockV2 } from '@1sat/templates';
import { P2PKH, PrivateKey, Transaction } from '@bsv/sdk';
import { viaFetch } from '../test/viaFetch';
import { setPublicTransport } from './publicFetch.js';

setPublicTransport(viaFetch); // the fake paymail host below is a stubbed fetch

const ROOT = mkdtempSync(join(tmpdir(), 'bwx-stopclosed-'));
let n = 0;
/** A fresh BWALLETX_HOME per test: STOP, config and logs never leak between tests. */
const freshHome = () => {
  const d = join(ROOT, `h${n++}`);
  mkdirSync(d, { recursive: true });
  process.env.BWALLETX_HOME = d;
  return d;
};
freshHome();
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const { allStopped, appendLog, readLog, setAllStopped, writeConfig, setLoaded } = await import('./store');
const { gateAction, preBroadcastCheck, StoppedBeforeSending } = await import('./gate');
const { withdrawFrom } = await import('./brc100Actions');
const { buyListing, setSellDeps } = await import('./sell');
const { serve, holdSendsWhileStopped } = await import('./brc100');
const { issueToken } = await import('./servePairing');
const { exampleStrategy } = await import('./strategy');
type AccountConfig = import('./store').AccountConfig;

const NOW = Date.now();
const acct = (name: string, p: Partial<AccountConfig> = {}): AccountConfig => ({
  name, identityAddress: '1Id', payAddress: '1Pay', ordAddress: '1Ord', dailyCapUsd: null, stopped: false, importedAt: NOW - 1e7, ...p,
});
const useAccount = (name: string, p: Partial<AccountConfig> = {}) => writeConfig({ accounts: { [name]: acct(name, p) }, defaultAccount: name });
const to = PrivateKey.fromRandom().toAddress(); // fresh key: never a real wallet
const fakeWallet = () => {
  const createAction = vi.fn(async () => ({ txid: 'ab'.repeat(32) }));
  return { w: { wallet: { createAction } as never, sendWaiting: vi.fn(async () => undefined) }, createAction };
};

afterEach(() => {
  setSellDeps(null);
  vi.unstubAllGlobals();
});

describe('kill switch fails closed', () => {
  beforeEach(() => {
    freshHome();
    useAccount('t');
  });

  test('no STOP file: not stopped; a STOP file: stopped', () => {
    expect(allStopped()).toBe(false);
    setAllStopped(true);
    expect(allStopped()).toBe(true);
    setAllStopped(false);
    expect(allStopped()).toBe(false);
  });

  test('a STOP that cannot be checked (here a symlink loop, ELOOP) reads as stopped, and the spend is refused', async () => {
    symlinkSync('STOP', join(process.env.BWALLETX_HOME!, 'STOP')); // STOP -> STOP: stat fails with ELOOP, existsSync says false
    expect(allStopped()).toBe(true);
    const { w, createAction } = fakeWallet();
    await expect(withdrawFrom('t', w, { amount: 1, address: to, have: 10_000_000, rate: 50 })).rejects.toThrow(/Refused: All agents are stopped/);
    expect(createAction).not.toHaveBeenCalled();
  });

  test('an activity log that is there but cannot be read refuses the spend (the cap never reads it as $0 spent)', async () => {
    mkdirSync(join(process.env.BWALLETX_HOME!, 'log', 't.jsonl'), { recursive: true }); // a directory: read fails with EISDIR
    expect(() => readLog('t')).toThrow(/Can't read the activity log/);
    const { w, createAction } = fakeWallet();
    await expect(withdrawFrom('t', w, { amount: 1, address: to, have: 10_000_000, rate: 50 })).rejects.toThrow(/activity log/);
    expect(createAction).not.toHaveBeenCalled();
  });

  test('a loaded strategy that is there but broken refuses the spend instead of reading as "no strategy"', () => {
    mkdirSync(join(process.env.BWALLETX_HOME!, 'strategies'), { recursive: true });
    writeFileSync(join(process.env.BWALLETX_HOME!, 'strategies', 't.json'), '{ not json');
    expect(() => gateAction('t', { kind: 'send', token: 'BSV', usd: 1, to })).toThrow(/not valid JSON/);
  });

  test('an unknown or unreadable account is refused by the gate and at the last check', () => {
    expect(gateAction('nobody', { kind: 'send', token: 'BSV', usd: 1, to })).toMatchObject({ ok: false, reason: 'Not an agent account' });
    expect(() => preBroadcastCheck('nobody', 1)).toThrow(StoppedBeforeSending);
  });
});

describe('preBroadcastCheck', () => {
  beforeEach(() => freshHome());

  test('passes when nothing changed; STOP and the stop flag refuse and are logged as stop-effective', () => {
    useAccount('t');
    expect(() => preBroadcastCheck('t', 1, 'send to x')).not.toThrow();
    setAllStopped(true);
    expect(() => preBroadcastCheck('t', 1, 'send to x')).toThrow(/^Stopped before sending: send to x \(\$1\.00\) was not broadcast: all agents are stopped$/);
    setAllStopped(false);
    useAccount('t', { stopped: true });
    expect(() => preBroadcastCheck('t', 1, 'send to x')).toThrow(/this agent account is stopped/);
    const log = readLog('t');
    expect(log.map((e) => [e.action, e.rule, e.usd])).toEqual([
      ['stop-effective', 'stop', 0],
      ['stop-effective', 'stop', 0],
    ]);
  });

  test('the cap counts only earlier spends: the spend being checked is not counted twice', () => {
    useAccount('t', { dailyCapUsd: 1 });
    appendLog('t', { at: Date.now(), action: 'send', detail: 'earlier', usd: 0.6 });
    // gateAction passes $0.40 (exactly what is left) and logs nothing; the last check must pass it too.
    expect(gateAction('t', { kind: 'send', token: 'BSV', usd: 0.4, to })).toEqual({ ok: true, paper: false });
    expect(() => preBroadcastCheck('t', 0.4)).not.toThrow();
    // Another spend landed meanwhile (another process): now this one is over the cap.
    appendLog('t', { at: Date.now(), action: 'send', detail: 'meanwhile', usd: 0.1 });
    let err: unknown;
    try {
      preBroadcastCheck('t', 0.4);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(StoppedBeforeSending);
    expect((err as InstanceType<typeof StoppedBeforeSending>).rule).toBe('dailyCap');
    expect(readLog('t').at(-1)).toMatchObject({ action: 'refused', rule: 'dailyCap', usd: 0 });
  });
});

describe('STOP set after the gate passed but before the broadcast', () => {
  beforeEach(() => freshHome());

  test('send() to a paymail: STOP lands while the paymail resolves → nothing is handed to the payee or a broadcaster', async () => {
    const HOST = 'pay.example.test';
    const PASS = 'test-passphrase-1';
    const { newKey, send } = await import('./actions.js');
    const a = await newKey('racer', join(process.env.BWALLETX_HOME!, 'racer.agentkey.json'), PASS);
    const parent = new Transaction();
    parent.addOutput({ lockingScript: new P2PKH().lock(a.payAddress), satoshis: 50_000_000 });
    const pid = parent.id('hex');
    const posts: string[] = [];
    const script = new P2PKH().lock(PrivateKey.fromRandom().toAddress()).toHex();
    vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : String((input as Request).url);
      const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { 'content-type': 'application/json' } });
      if (url.endsWith('/exchangerate')) return json({ rate: 50 });
      if (url === `https://${HOST}/.well-known/bsvalias`)
        return json({ bsvalias: '1.0', capabilities: { '2a40af698840': `https://${HOST}/p2p/{alias}@{domain.tld}`, '5f1323cddf31': `https://${HOST}/receive/{alias}@{domain.tld}` } });
      if (url === `https://${HOST}/p2p/bob@${HOST}`) {
        // The gate has passed by now (the paymail is resolved after it). The owner hits stop.
        setAllStopped(true);
        const body = JSON.parse(String(init?.body)) as { satoshis: number };
        return json({ outputs: [{ script, satoshis: body.satoshis }], reference: 'ref-1' });
      }
      if (url.endsWith('/unspent')) return json([{ tx_hash: pid, tx_pos: 0, value: 50_000_000, height: 1 }]);
      if (url.endsWith(`/tx/${pid}/hex`)) return new Response(parent.toHex());
      if ((init?.method ?? 'GET') === 'POST') {
        posts.push(url);
        return new Response('{}');
      }
      return new Response('not found', { status: 404 });
    });
    const r = await send(0.5, `bob@${HOST}`, 'racer', { passphrase: PASS });
    expect(r.ok).toBe(false);
    expect(r.txid).toBeUndefined();
    expect(r.text).toMatch(/^Stopped before sending: send to bob@pay\.example\.test \(\$0\.50\) was not broadcast: all agents are stopped/);
    expect(posts).toEqual([]); // no payee host, no ARC, no WhatsOnChain
    const last = readLog('racer').at(-1)!;
    expect(last).toMatchObject({ action: 'stop-effective', rule: 'stop', usd: 0 });
    expect(readLog('racer').some((e) => e.action === 'failed' || e.action === 'send')).toBe(false);
  });

  test('buy-listing: STOP lands during the confirm prompt → the purchase is never handed to the wallet', async () => {
    useAccount('agent');
    const listing = new Transaction();
    listing.addOutput({ lockingScript: OrdLockV2.lock(PrivateKey.fromRandom().toAddress(), PrivateKey.fromRandom().toAddress(), 10_000), satoshis: 1 });
    const exec = vi.fn(async () => ({ txid: 'f'.repeat(64) }));
    const sendWaiting = vi.fn(async () => undefined);
    // Real gate, real last check, real lock (all against this test's BWALLETX_HOME); fake wallet and network.
    setSellDeps({
      open: async () => ({ name: 'agent', ctx: { wallet: {} as never, chain: 'main', isBaseWallet: true }, sendWaiting, close: async () => undefined }),
      fetchTx: async () => listing,
      unspent: async () => true,
      rate: async () => 50,
      overlayFee: async () => null,
      actions: { buyOrdinal: { execute: exec }, buyBsv21: { execute: exec } } as never,
    });
    const r = await buyListing({
      outpoint: `${listing.id('hex')}_0`,
      confirm: async () => {
        setAllStopped(true);
        return true;
      },
    });
    expect(r.ok).toBe(false);
    expect(r.text).toMatch(/^Stopped before sending: buy ordinal .* was not broadcast: all agents are stopped/);
    expect(exec).not.toHaveBeenCalled();
    expect(sendWaiting).not.toHaveBeenCalled();
    expect(readLog('agent').at(-1)).toMatchObject({ action: 'stop-effective', rule: 'stop' });
  });
});

describe('buy-listing runs under the spend lock', () => {
  beforeEach(() => freshHome());

  test('two concurrent buys on one account run one after the other: the second is gated only after the first is done', async () => {
    const events: string[] = [];
    const listing = (price: number) => {
      const t = new Transaction();
      t.addOutput({ lockingScript: OrdLockV2.lock(PrivateKey.fromRandom().toAddress(), PrivateKey.fromRandom().toAddress(), price), satoshis: 1 });
      return t;
    };
    const a = listing(10_000);
    const b = listing(20_000);
    const byId = new Map([
      [a.id('hex'), a],
      [b.id('hex'), b],
    ]);
    setSellDeps({
      open: async () => ({ name: 'agent', ctx: { wallet: {} as never, chain: 'main', isBaseWallet: true }, sendWaiting: async () => undefined, close: async () => undefined }),
      fetchTx: async (txid) => byId.get(txid)!,
      unspent: async () => true,
      rate: async () => 50,
      overlayFee: async () => null,
      gate: () => (events.push('gate'), { ok: true, paper: false }),
      preBroadcast: () => void events.push('check'),
      log: () => void events.push('log'),
      actions: {
        buyOrdinal: {
          execute: async () => {
            events.push('sign');
            await new Promise((r) => setTimeout(r, 50));
            events.push('sent');
            return { txid: 'f'.repeat(64) };
          },
        },
      } as never,
    });
    const rs = await Promise.all([buyListing({ outpoint: `${a.id('hex')}_0` }), buyListing({ outpoint: `${b.id('hex')}_0` })]);
    expect(rs.map((r) => r.ok)).toEqual([true, true]);
    // Each is logged twice: before it is sent (so it counts whatever happens next) and after, to settle it.
    expect(events).toEqual(['gate', 'check', 'log', 'sign', 'sent', 'log', 'gate', 'check', 'log', 'sign', 'sent', 'log']);
  });
});

describe('serve: signAction is a spend too', () => {
  beforeEach(() => freshHome());

  async function start(paired: boolean) {
    writeConfig({ accounts: { main: acct('main', paired ? { kind: 'paired' } : {}) }, defaultAccount: 'main' });
    const calls: string[] = [];
    const w = {
      paired,
      call: async (m: string, args: { options?: { signAndProcess?: boolean } }) => {
        calls.push(m);
        if (m === 'createAction' && args.options?.signAndProcess === false) return { signableTransaction: { reference: 'ref-1', tx: [1] } };
        return { txid: 'ab'.repeat(32) };
      },
      owned: async () => new Set<string>(),
      close: async () => undefined,
    };
    const server = await serve(w, { account: 'main', origins: ['shop.example'], port: 0, arc: async () => undefined, usdPerBsv: async () => 50 });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const token = issueToken('shop.example');
    const post = async (method: string, body: unknown) => {
      const r = await fetch(`${url}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://shop.example', Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
      return { status: r.status, body: (await r.json()) as Record<string, unknown> };
    };
    return { post, calls, close: () => new Promise((r) => server.close(r)) };
  }

  test.each([
    ['paired (the phone would sign and send it)', true],
    ['local (the CLI wallet would sign and send it)', false],
  ])('%s: refused while STOP exists, never forwarded to the wallet, and logged', async (_label, paired) => {
    const s = await start(paired);
    try {
      const lock = new P2PKH().lock(PrivateKey.fromRandom().toAddress()).toHex();
      const c = await s.post('createAction', { description: 'pay the shop', outputs: [{ lockingScript: lock, satoshis: 1000, outputDescription: 'pay' }], options: { signAndProcess: false } });
      expect(c.status, JSON.stringify(c.body)).toBe(200);
      setAllStopped(true);
      const r = await s.post('signAction', { reference: 'ref-1', spends: {} });
      expect(r.status).toBe(400);
      expect(String(r.body.message)).toMatch(/All agents are stopped/);
      expect(s.calls).not.toContain('signAction');
      expect(readLog('main').at(-1)).toMatchObject({ action: 'refused', rule: 'stop', usd: 0 });
    } finally {
      await s.close();
    }
  });

  test('paired: signAction still goes through when nothing is stopped', async () => {
    const s = await start(true);
    try {
      const r = await s.post('signAction', { reference: 'ref-1', spends: {} });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(s.calls).toEqual(['signAction']);
    } finally {
      await s.close();
    }
  });

  test('a strategy that does not allow sends refuses signAction as it refuses createAction', async () => {
    const s = await start(true);
    try {
      setLoaded('main', { strategy: { ...exampleStrategy('ABC'), rules: { tokens: ['ABC'], actions: ['buy'], maxPerTradeUsd: 1 } }, mode: 'live', loadedAt: NOW - 1000 });
      const r = await s.post('signAction', { reference: 'ref-1', spends: {} });
      expect(r.status).toBe(400);
      expect(s.calls).not.toContain('signAction');
    } finally {
      await s.close();
    }
  });
});

describe('the wallet monitor sends nothing queued while STOP exists', () => {
  test('SendWaiting does not trigger while stopped; other tasks are untouched', () => {
    let stopped = false;
    const send = { name: 'SendWaiting', trigger: vi.fn(() => ({ run: true })) };
    const proofs = { name: 'CheckForProofs', trigger: vi.fn(() => ({ run: true })) };
    const monitor = { _tasks: [send, proofs] };
    holdSendsWhileStopped(monitor, () => stopped);
    expect(monitor._tasks[0]!.trigger(1)).toEqual({ run: true });
    stopped = true;
    expect(monitor._tasks[0]!.trigger(2)).toEqual({ run: false });
    expect(monitor._tasks[1]!.trigger(3)).toEqual({ run: true });
    stopped = false;
    expect(monitor._tasks[0]!.trigger(4)).toEqual({ run: true });
  });
});
