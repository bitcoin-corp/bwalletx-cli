/**
 * STOP covers every path that can move money, not only the gated spends: repair and fund (which re-send queued
 * payments), mints on the phone, the broadcasters themselves and the wallet the CLI opens.
 * Throwaway keys and a temp BWALLETX_HOME; fetch and the phone are stubs, so nothing leaves the machine.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import knexFactory from 'knex';
import { P2PKH, PrivateKey, Transaction } from '@bsv/sdk';
import { newKey, send } from './actions';
import { brc100Fund, brc100Repair } from './brc100Actions';
import { openWallet, relayToArc } from './brc100';
import * as paired from './paired';
import { runMint } from './mint';
import { postToArc, repairWallet } from './repair';
import { setAllStopped, updateAccount, writeConfig, type AccountConfig } from './store';
import { broadcast, notifyP2p } from './wallet';

const PASS = 'test-passphrase-1';
const acct = (p: Partial<AccountConfig> = {}): AccountConfig => ({
  name: 't', identityAddress: '1Id', payAddress: '1Pay', ordAddress: '1Ord', dailyCapUsd: null, stopped: false, importedAt: 1, ...p,
});
const tx = () => {
  const t = new Transaction();
  t.addOutput({ lockingScript: new P2PKH().lock(PrivateKey.fromRandom().toAddress()), satoshis: 1000 });
  return t;
};
let posts: string[] = [];

beforeEach(() => {
  process.env.BWALLETX_HOME = mkdtempSync(join(tmpdir(), 'bwx-stop-'));
  process.env.BWALLETX_PASSPHRASE = PASS;
  writeConfig({ accounts: { t: acct() }, defaultAccount: 't' });
  posts = [];
  vi.stubGlobal('fetch', async (u: unknown, init?: RequestInit) => {
    if (init?.method === 'POST') posts.push(String(u));
    return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
  });
});
afterEach(() => {
  delete process.env.BWALLETX_PASSPHRASE;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** The tables repair reads, with `n` queued transactions. */
async function queued(n: number) {
  const db = knexFactory({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  await db.schema.createTable('proven_tx_reqs', (t) => (t.increments('provenTxReqId'), t.string('status'), t.string('txid'), t.binary('rawTx'), t.binary('inputBEEF')));
  await db.schema.createTable('transactions', (t) => (t.increments('transactionId'), t.string('status'), t.string('txid')));
  await db.schema.createTable('outputs', (t) => (t.increments('outputId'), t.integer('transactionId'), t.boolean('spendable'), t.integer('spentBy'), t.integer('satoshis'), t.string('txid'), t.integer('vout')));
  for (let i = 0; i < n; i++) {
    const x = tx();
    await db('proven_tx_reqs').insert({ status: 'unsent', txid: x.id('hex'), rawTx: Buffer.from(x.toBinary()) });
  }
  return db;
}
const quiet = { isUnspent: async () => undefined, getTx: async () => null };

describe('repair and fund', () => {
  test('repair sends nothing queued while stopped, and leaves it queued', async () => {
    const db = await queued(2);
    setAllStopped(true);
    const post = vi.fn(async () => ({ ok: true, status: 200 }));
    const r = await repairWallet(db, { ...quiet, post });
    expect(post).not.toHaveBeenCalled();
    expect(r.rebroadcast.map((x) => x.ok)).toEqual([false, false]);
    expect(r.rebroadcast[0]!.detail).toMatch(/stopped/);
    expect((await db('proven_tx_reqs')).map((x: { status: string }) => x.status)).toEqual(['unsent', 'unsent']);
    await db.destroy();
  });

  test('a stop that lands part way through repair holds the rest', async () => {
    const db = await queued(3);
    const post = vi.fn(async () => (setAllStopped(true), { ok: true, status: 200 }));
    await repairWallet(db, { ...quiet, post });
    expect(post).toHaveBeenCalledTimes(1);
    await db.destroy();
  });

  test('repair holds the queue of an account that is stopped on its own', async () => {
    const db = await queued(1);
    updateAccount('t', { stopped: true });
    const post = vi.fn(async () => ({ ok: true, status: 200 }));
    await repairWallet(db, { ...quiet, post, account: 't' });
    expect(post).not.toHaveBeenCalled();
    await db.destroy();
  });

  test('repair still sends when nothing is stopped', async () => {
    const db = await queued(1);
    const post = vi.fn(async () => ({ ok: true, status: 200 }));
    expect((await repairWallet(db, { ...quiet, post, account: 't' })).rebroadcast[0]!.ok).toBe(true);
    await db.destroy();
  });

  test('brc100 fund is refused while stopped; brc100 repair posts nothing', async () => {
    await newKey('f', join(process.env.BWALLETX_HOME!, 'f.json'), PASS);
    setAllStopped(true);
    await expect(brc100Fund('f')).rejects.toThrow(/all agents are stopped/);
    await brc100Repair('f');
    expect(posts).toEqual([]);
  });
});

describe('the last step itself refuses', () => {
  test('broadcast, the paymail hand-over and both ARC posts', async () => {
    setAllStopped(true);
    const t = tx();
    await expect(broadcast(t)).rejects.toThrow(/stopped/);
    await expect(notifyP2p({ url: 'https://pay.example.test/r', reference: 'r' }, t, 'me')).rejects.toThrow(/stopped/);
    await expect(postToArc(t.toHex())).rejects.toThrow(/stopped/);
    await expect(relayToArc({ tx: t.toAtomicBEEF(true) })).rejects.toThrow(/stopped/);
    expect(posts).toEqual([]);
  });

  test('the wallet the CLI opens: no createAction, signAction or network post while stopped', async () => {
    const a = await newKey('w', join(process.env.BWALLETX_HOME!, 'w.json'), PASS);
    const keys = await (await import('./actions')).unlock(a.name, PASS);
    const w = await openWallet('w', keys);
    try {
      setAllStopped(true);
      const out = { description: 'pay someone', outputs: [{ lockingScript: tx().outputs[0]!.lockingScript.toHex(), satoshis: 1, outputDescription: 'pay' }] };
      await expect(w.wallet.createAction(out)).rejects.toThrow(/stopped/);
      await expect(w.wallet.signAction({ reference: 'cmVm', spends: {} })).rejects.toThrow(/stopped/);
      const services = w.wallet.services as unknown as { postBeef: (b: unknown, t: string[]) => Promise<unknown> };
      await expect(services.postBeef({}, [])).rejects.toThrow(/stopped/);
      expect(posts).toEqual([]);
    } finally {
      await w.close();
    }
  });
});

describe('the paired phone', () => {
  const phone = () => {
    const call = vi.fn(async (action: string) => (action === 'info' ? { scopes: ['mint'], mint: { itemsLeft: 9, usdLeft: 9 } } : action === 'mint_quote' ? { satsPerKb: 1, bsvUsd: 50 } : { txid: 'a', outpoint: 'a_0', sats: 1, usd: 0.01, mint: { itemsLeft: 8, usdLeft: 8 } }));
    vi.spyOn(paired.PhoneSession, 'open').mockResolvedValue({ call, close: () => undefined } as never);
    return call;
  };
  const files = () =>
    ['a', 'b'].map((n) => {
      const file = join(process.env.BWALLETX_HOME!, `${n}.txt`);
      writeFileSync(file, n);
      return { file, title: n };
    });

  test('mint is refused while stopped, and a stop part way holds the rest', async () => {
    writeConfig({ accounts: { p: acct({ name: 'p', kind: 'paired' }) }, defaultAccount: 'p' });
    const call = phone();
    setAllStopped(true);
    await expect(runMint(files(), { account: 'p', collection: { kind: 'none' }, out: () => {} })).rejects.toThrow(/stopped/);
    expect(call).not.toHaveBeenCalled();
    setAllStopped(false);
    call.mockImplementation(async (action: string) => {
      if (action === 'mint') setAllStopped(true);
      return (action === 'info' ? { scopes: ['mint'], mint: { itemsLeft: 9, usdLeft: 9 } } : action === 'mint_quote' ? { satsPerKb: 1, bsvUsd: 50 } : { txid: 'a', outpoint: 'a_0', sats: 1, usd: 0.01, mint: { itemsLeft: 8, usdLeft: 8 } }) as never;
    });
    await expect(runMint(files(), { account: 'p', collection: { kind: 'none' }, out: () => {} })).rejects.toThrow(/stopped/);
    expect(call.mock.calls.filter((c) => c[0] === 'mint')).toHaveLength(1);
  });

  test("a paired account's own stop flag refuses a send before the phone is asked", async () => {
    writeConfig({ accounts: { p: acct({ name: 'p', kind: 'paired', stopped: true }) }, defaultAccount: 'p' });
    const call = phone();
    const r = await send(1, '1X', 'p');
    expect(r).toMatchObject({ ok: false });
    expect(r.text).toMatch(/stopped/);
    expect(call).not.toHaveBeenCalled();
  });

  test('a request that waited its turn is not sent to the phone after a stop; reads still are', async () => {
    const ws = { send: vi.fn() };
    const s = Object.assign(Object.create(paired.PhoneSession.prototype), {
      name: 't', closed: false, lastSend: 0, waiting: new Map(), p: { account: 't' }, ws, sealer: { seal: async (m: unknown) => m }, persist: () => undefined,
    }) as paired.PhoneSession;
    setAllStopped(true);
    for (const [action, params] of [['send', {}], ['buy', {}], ['mint', {}], ['brc100', { method: 'createAction' }], ['brc100', { method: 'signAction' }]] as const) {
      Object.assign(s, { lastSend: 0 });
      await expect(s.call(action, params, 50)).rejects.toThrow(/stopped/);
    }
    expect(ws.send).not.toHaveBeenCalled();
    Object.assign(s, { lastSend: 0 });
    await expect(s.call('balance', {}, 20)).rejects.toThrow(/No answer/);
    expect(ws.send).toHaveBeenCalledTimes(1);
  });
});
