/**
 * A payment is on record, and counts toward the caps, before anything leaves the machine; it stops counting only when it
 * is certain that nothing did. Killed processes and two payments at once run as real child processes (test/spendChild.mjs)
 * on a compiled copy of the code, with a stubbed wallet, Store, network and phone.
 */
import { beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PrivateKey } from '@bsv/sdk';
import type { AddressInfo } from 'node:net';
import { serve } from './brc100';
import { issueToken } from './servePairing';
import { newKey } from './actions';
import { withdrawFrom } from './brc100Actions';
import { gateAction } from './gate';
import { beginSpend, settleSpend } from './spend';
import { spentToday } from './strategy';
import { appendLog, readLog, setAllStopped, updateAccount, writeConfig, type AccountConfig } from './store';
import { checkUnconfirmed, markNotSent, settleAborted } from './unconfirmed';
import { StoppedBeforeSending } from './gate';
import { phoneProvesNotSent } from './spend';
import { watchSends } from './walletSend';
import { buyListing, setSellDeps } from './sell';
import { OrdLockV2 } from '@1sat/templates';
import { Transaction } from '@bsv/sdk';

const REPO = resolve('.');
const DIST = process.env.SPEND_TEST_DIST ?? join(REPO, 'node_modules', '.cache', 'bwx-spend-test');
const TXID = 'ab'.repeat(32);
const to = PrivateKey.fromRandom().toAddress();
const acct = (p: Partial<AccountConfig> = {}): AccountConfig => ({
  name: 't', identityAddress: '1Id', payAddress: '1Pay', ordAddress: '1Ord', dailyCapUsd: 10, stopped: false, importedAt: 1, ...p,
});
let dir: string;
let out: string;
const handed = () => (existsSync(out) ? readFileSync(out, 'utf8').trim().split('\n') : []);
const spent = () => spentToday(readLog('t'));

beforeAll(() => {
  if (!process.env.SPEND_TEST_DIST) execFileSync(join(REPO, 'node_modules', '.bin', 'tsc'), ['-p', REPO, '--outDir', DIST, '--declaration', 'false']);
}, 120_000);
beforeEach(() => {
  dir = process.env.BWALLETX_HOME = mkdtempSync(join(tmpdir(), 'bwx-spend-'));
  out = join(dir, 'handed-over.txt');
  writeConfig({ accounts: { t: acct() }, defaultAccount: 't' });
});

/** Run the child; resolves with the signal or code it ended with. */
const child = (path: string, mode: 'kill' | 'ok', usd = 6, env: Record<string, string> = {}) =>
  new Promise<string | number | null>((done, fail) => {
    const p = spawn(process.execPath, ['--no-warnings', join(REPO, 'test', 'spendChild.mjs'), DIST, path, mode, String(usd)], { cwd: REPO, env: { ...process.env, BWALLETX_HOME: dir, OUT: out, ...env }, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (c) => (err += c));
    p.on('error', fail);
    p.on('exit', (code, signal) => (code && !signal ? fail(new Error(err)) : done(signal ?? code)));
  });

describe('the process is killed right after the payment was handed over', () => {
  const setup: Record<string, () => Promise<Record<string, string>> | Record<string, string>> = {
    send: async () => {
      await newKey('t2', join(dir, 'k.json'), 'test-passphrase-1');
      return {};
    },
    'phone-send': () => (writeConfig({ accounts: { t: acct({ kind: 'paired' }) }, defaultAccount: 't' }), {}),
    mint: () => {
      writeConfig({ accounts: { t: acct({ kind: 'paired' }) }, defaultAccount: 't' });
      writeFileSync(join(dir, 'a.txt'), 'x'.repeat(1000));
      return { FILE: join(dir, 'a.txt') };
    },
  };
  test.each(['withdraw', 'store', 'buy-listing', 'serve', 'serve-paired', 'phone-send', 'mint'])('%s: it still counts, and the owner is told', async (path) => {
    const env = (await setup[path]?.()) ?? {};
    expect(await child(path, 'kill', 6, env)).toBe('SIGKILL');
    expect(handed()).toHaveLength(1);
    const e = readLog('t').filter((x) => x.usd > 0);
    expect(e).toHaveLength(1);
    expect(e[0]!.state).toBe('pending');
    expect(spent()).toBeGreaterThan(path === 'mint' ? 0.5 : 5.99);
    // The next one sees it: a second $6 doesn't fit under $10.
    if (path !== 'mint') {
      const g = gateAction('t', { kind: 'send', token: 'BSV', usd: 6, to });
      expect(g.ok).toBe(false);
      expect(!g.ok && g.reason).toMatch(/not confirmed yet, see `bwalletx unconfirmed`/);
    }
  });

  test('send: it still counts', async () => {
    writeConfig({ accounts: {} });
    await newKey('t', join(dir, 'k.json'), 'test-passphrase-1');
    expect(await child('send', 'kill')).toBe('SIGKILL');
    expect(handed()).toEqual(['network']);
    expect(spent()).toBe(6);
    expect(readLog('t').find((x) => x.usd > 0)!.txid).toMatch(/^[0-9a-f]{64}$/);
  });

  test('run again after the restart: the same transaction is one payment', async () => {
    await child('withdraw', 'kill', 4);
    expect(await child('withdraw', 'ok', 4)).toBe(0);
    expect(handed()).toEqual(['wallet withdraw', 'wallet withdraw', 'paid']);
    expect(spent()).toBe(4);
    expect(readLog('t').filter((x) => x.usd > 0)).toHaveLength(1);
    expect(readLog('t').at(-1)!.state).toBe('sent');
  });
});

test('two payments at once, in two processes, near the cap: one goes out', async () => {
  await Promise.all([child('withdraw', 'ok', 6, { TXID: 'a1'.repeat(32) }), child('withdraw', 'ok', 6, { TXID: 'a2'.repeat(32) })]);
  expect(handed().filter((l) => l === 'paid')).toHaveLength(1);
  expect(handed().filter((l) => l.startsWith('wallet'))).toHaveLength(1);
  expect(handed().find((l) => l.startsWith('error'))).toMatch(/Over today's cap/);
  expect(spent()).toBe(6);
});

describe('withdraw', () => {
  type Opts = { build?: Error; send?: Error; aborted?: boolean; stored?: string[] };
  const wallet = (o: Opts = {}) => {
    const sent: string[] = [];
    const createAction = vi.fn(async (a: { options?: { noSend?: boolean; sendWith?: string[] } }) => {
      if (a.options?.sendWith) {
        sent.push(...a.options.sendWith);
        if (o.send) throw o.send;
        return { sendWithResults: a.options.sendWith.map((txid) => ({ txid, status: 'unproven' })) };
      }
      if (o.build) throw o.build;
      if (!a.options?.noSend) sent.push(TXID); // the wallet sends as it builds
      if (!a.options?.noSend && o.send) throw o.send;
      return { txid: TXID, tx: [1] };
    });
    const abortAction = vi.fn(async () => ({ aborted: !!o.aborted }));
    const storage = { findProvenTxReqs: async () => (o.stored ?? []).map((status) => ({ status })) };
    return { sent, createAction, w: { wallet: { createAction, abortAction, storage } as never, sendWaiting: async () => undefined } };
  };
  const go = (w: ReturnType<typeof wallet>, amount = 6) => withdrawFrom('t', w.w, { amount, address: to, have: 1e9, rate: 50 });

  test('fails after sending: it counts, says so plainly, and a second one is refused', async () => {
    const w = wallet({ send: new Error('socket hang up'), stored: ['sending'] });
    await expect(go(w)).rejects.toThrow(/may have gone out, so it counts toward your limits.*bwalletx unconfirmed/);
    expect(w.sent).toEqual([TXID]);
    expect(spent()).toBe(6);
    expect(readLog('t').at(-1)).toMatchObject({ state: 'unknown', txid: TXID });
    await expect(go(wallet())).rejects.toThrow(/Over today's cap/);
  });

  test('an abort that only says yes, while storage has the payment, is not proof', async () => {
    await expect(go(wallet({ send: new Error('lost answer'), aborted: true, stored: ['unmined'] }))).rejects.toThrow(/may have gone out/);
    expect(spent()).toBe(6);
  });

  test('fails before sending, or is proven unsent: nothing counts', async () => {
    await expect(go(wallet({ build: new Error('no coins') }))).rejects.toThrow('no coins');
    expect(spent()).toBe(0);
    await expect(go(wallet({ send: new Error('storage down'), aborted: true }))).rejects.toThrow(/^Not sent: storage down/);
    await expect(go(wallet({ send: Object.assign(new Error('review'), { reviewActionResults: [{ txid: TXID, status: 'doubleSpend' }] }) }))).rejects.toThrow(/the network refused it/);
    expect(spent()).toBe(0);
    await go(wallet());
    expect(spent()).toBe(6);
  });

  test("a stop between building and sending: taken back, never sent, doesn't count", async () => {
    const w = wallet({ aborted: true });
    const real = w.createAction.getMockImplementation()!;
    w.createAction.mockImplementation(async (a) => {
      const r = await real(a);
      if (a.options?.noSend) setAllStopped(true);
      return r;
    });
    await expect(go(w)).rejects.toThrow(/stopped/);
    expect(w.sent).toEqual([]);
    expect(spent()).toBe(0);
  });

  test("a payment that can't be put on record is not sent", async () => {
    const w = wallet({ aborted: true });
    const real = w.createAction.getMockImplementation()!;
    w.createAction.mockImplementation(async (a) => {
      const r = await real(a);
      // Readable, so the caps can be checked, but not writable any more.
      if (a.options?.noSend) mkdirSync(join(dir, 'log'), { recursive: true }), writeFileSync(join(dir, 'log', 't.jsonl'), '', { mode: 0o444 });
      return r;
    });
    await expect(go(w)).rejects.toThrow(/EACCES|permission/);
    expect(w.sent).toEqual([]);
  });
});

describe('telling "nothing sent" from "maybe sent"', () => {
  test('buy-listing: a failure before the wallet is asked counts nothing; one after it counts', async () => {
    const listing = new Transaction();
    listing.addOutput({ lockingScript: OrdLockV2.lock(to, to, 12_000_000), satoshis: 1 });
    const buy = (execute: (ctx: { wallet: { createAction: (a: object) => Promise<unknown> } }) => Promise<unknown>, answer: () => Promise<unknown>) => {
      setSellDeps({
        open: async () => ({ name: 't', ctx: { wallet: { createAction: answer } }, sendWaiting: async () => undefined, close: async () => undefined }) as never,
        fetchTx: async () => listing, unspent: async () => true, rate: async () => 50, overlayFee: async () => null, actions: { buyOrdinal: { execute } } as never,
      });
      return buyListing({ outpoint: `${listing.id('hex')}_0` });
    };
    try {
      const ask = (c: { wallet: { createAction: (a: object) => Promise<unknown> } }) => c.wallet.createAction({ description: 'buy it' });
      await expect(buy(async () => { throw new Error('no such listing'); }, async () => ({}))).rejects.toThrow('no such listing');
      await expect(buy(ask, async () => { throw Object.assign(new Error('not enough'), { name: 'WERR_INSUFFICIENT_FUNDS' }); })).rejects.toThrow('not enough');
      expect(spent()).toBe(0);
      await expect(buy(ask, async () => { throw new Error('timeout'); })).rejects.toThrow(/may have gone out.*bwalletx unconfirmed/);
      expect(spent()).toBeGreaterThan(6);
    } finally {
      setSellDeps(null);
    }
  });

  test('an unsigned build is not a send; signing it is', async () => {
    const { wallet, seen } = watchSends({ createAction: async (_a: object) => ({ signableTransaction: { reference: 'r' } }), signAction: async (_a: object) => { throw new Error('gone'); } });
    await wallet.createAction({ options: { signAndProcess: false } });
    expect(seen.maybe).toBe(false);
    await wallet.signAction({ reference: 'r' }).catch(() => undefined);
    expect(seen.maybe).toBe(true);
  });

  test('the phone: only a refusal it makes before paying, or never having been asked, is proof', () => {
    const err = (m: string, p: object = {}) => Object.assign(new Error(m), p);
    for (const e of [err('x', { notAsked: true }), err('x', { code: 'STOPPED' }), err('x', { code: 'ERR_PERMISSION_DENIED' }), err('x', { code: 'WERR_INSUFFICIENT_FUNDS' }), err('x', { code: 'ERR_SPEND_NOT_COVERED' }), err('x', { code: 'BUDGET' }), err('Refused: over the cap', { code: 'REFUSED' }), new StoppedBeforeSending('x', 'stop')]) expect(phoneProvesNotSent(e)).toBe(true);
    for (const e of [err('No answer from your phone'), err('Send failed: timeout', { code: 'REFUSED' }), err('x', { code: 'SOMETHING_NEW' }), err('Request timed out', { code: 'REJECTED' }), err('x', { code: 'ERR_UNCERTAIN_DELIVERY' }), undefined]) expect(phoneProvesNotSent(e)).toBe(false);
    // A new collection is two transactions: a stop can land between them.
    expect(phoneProvesNotSent(err('x', { code: 'STOPPED' }), true)).toBe(false);
    expect(phoneProvesNotSent(err('x', { code: 'BUDGET' }), true)).toBe(true);
  });
});

test('serve on a paired account: a generic REJECTED still counts, a plain "not enough money" does not', async () => {
  let code = 'REJECTED';
  const call = async () => {
    throw Object.assign(new Error('Request timed out'), { code });
  };
  const lines: string[] = [];
  const server = await serve({ paired: true, call, close: async () => undefined } as never, { account: 't', origins: ['shop.example'], port: 0, usdPerBsv: async () => 50, maxUsdPerAction: 5, sessionBudgetUsd: 5, onEvent: (l) => lines.push(l) });
  const pay = () =>
    fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/createAction`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://shop.example', Authorization: `Bearer ${issueToken('shop.example')}` },
      body: JSON.stringify({ description: 'pay the shop', outputs: [{ lockingScript: '51', satoshis: 6_000_000, outputDescription: 'the price' }] }),
    }).then((r) => r.json() as Promise<{ message: string }>);
  try {
    code = 'WERR_INSUFFICIENT_FUNDS';
    await pay();
    expect(spent()).toBe(0);
    code = 'REJECTED';
    await pay();
    expect(spent()).toBe(3);
    expect((await pay()).message).toMatch(/budget is used/); // the session keeps it too
  } finally {
    server.close();
  }
});

describe('the record itself', () => {
  test('aborting a held payment settles it as never sent', () => {
    beginSpend('t', { action: 'buy', detail: 'x', usd: 3, txid: TXID });
    settleAborted('t', TXID);
    expect(spent()).toBe(0);
  });

  test('a retry that fails says nothing about the first try; what went out stays counted', () => {
    const e = { action: 'send', detail: 'Sending', usd: 3, txid: TXID };
    beginSpend('t', e).unknown();
    beginSpend('t', e).notSent();
    expect(spent()).toBe(3);
    beginSpend('t', e).sent();
    beginSpend('t', e).unknown({ usd: 99 });
    expect(spent()).toBe(3);
    expect(readLog('t')).toHaveLength(1);
    expect(readLog('t')[0]!.state).toBe('sent');
  });

  test('taken off as not sent, then answered after all: it counts again, for the full amount', () => {
    const s = beginSpend('t', { action: 'send', detail: 'Asked the phone', usd: 4 });
    settleSpend('t', s.id!, 'not-sent');
    expect(spent()).toBe(0);
    s.sent({ detail: 'Sent' });
    expect(spent()).toBe(4);
  });

  test('a damaged line that still parses is skipped, and the rest still counts', () => {
    beginSpend('t', { action: 'send', detail: 'one', usd: 1 });
    appendFileSync(join(dir, 'log', 't.jsonl'), 'null\n7\n"x"\n');
    expect(spent()).toBe(1);
    expect(gateAction('t', { kind: 'send', token: 'BSV', usd: 1, to }).ok).toBe(true);
  });

  test('a log from 0.10.0 reads the same, and one of its payments sent again counts once', () => {
    appendLog('t', { at: Date.now(), action: 'send', detail: 'Sent $3', usd: 3, txid: TXID });
    appendLog('t', { at: Date.now(), action: 'failed', detail: 'Send $2 failed (may have been broadcast)', usd: 2 });
    beginSpend('t', { action: 'send', detail: 'again', usd: 3, txid: TXID }).sent();
    expect(spent()).toBe(5);
    expect(readLog('t')).toHaveLength(2);
  });

  test('half a line left by a killed process does not swallow the next one', () => {
    beginSpend('t', { action: 'send', detail: 'one', usd: 1 });
    appendFileSync(join(dir, 'log', 't.jsonl'), '{"at":1,"action":"se');
    appendLog('t', { at: Date.now(), action: 'send', detail: 'two', usd: 2 });
    expect(spent()).toBe(3);
  });
});

describe('bwalletx unconfirmed', () => {
  const owner = {} as never; // stands for a session opened with the PIN
  const unknown = (txid?: string) => beginSpend('t', { action: 'send', detail: 'Sending $6 to bob', usd: 6, ...(txid && { txid }) }).unknown();

  test('found on the network: settled as sent, keeps counting, off the list', async () => {
    unknown(TXID);
    const [r] = await checkUnconfirmed('t', async () => true);
    expect(r).toMatchObject({ status: 'confirmed-sent', usd: 6, txid: TXID });
    expect(await checkUnconfirmed('t', async () => true)).toEqual([]);
    expect(spent()).toBe(6);
  });

  test('not found, or nothing to look up: keeps counting, and says what to do in plain words', async () => {
    unknown(TXID);
    unknown();
    const rows = await checkUnconfirmed('t', async () => false);
    expect(rows.map((r) => r.status)).toEqual(['not-seen', 'no-txid']);
    expect(rows[0]!.text).toMatch(/keeps counting\. If you are sure it was never sent, take it off with: bwalletx unconfirmed --not-sent <id>/);
    expect(spent()).toBe(12);
  });

  test('only the owner takes one off, and never one the network has or while it can’t be asked', async () => {
    unknown(TXID);
    const id = readLog('t')[0]!.spend!;
    expect(() => markNotSent('t', id, undefined)).toThrow(/owner PIN/);
    await expect(markNotSent('t', id, owner, async () => null)).rejects.toThrow(/could not be asked/);
    expect(spent()).toBe(6);
    expect(await markNotSent('t', id, owner, async () => false)).toMatch(/no longer counts/);
    expect(spent()).toBe(0);
    unknown('cd'.repeat(32));
    const second = readLog('t').at(-1)!.spend!;
    expect(await markNotSent('t', second, owner, async () => true)).toMatch(/keeps counting/);
    expect(spent()).toBe(6);
  });
});
