/**
 * What a paired site may do with the wallet's records: only what the site made itself through serve, never the wallet's
 * own coins, tokens, history or special labels, and nothing that changes them while stopped.
 * A REAL toolbox wallet (SQLite in a temp dir) with mocked services, and the real localBackend; no network.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import type { Server } from 'node:http';
import { hasTokenOutputs, localBackend, serve } from './brc100';
import { withdrawFrom } from './brc100Actions';
import { madeBy } from './siteScope';
import { stampWith } from './stamp';
import { spentToday } from './strategy';
import { issueToken } from './servePairing';
import { appendLog, readLog, setAllStopped, writeConfig } from './store';

const require = createRequire(import.meta.url);
const sdk = require('@bsv/sdk');
const toolbox = require('@bsv/wallet-toolbox');
const { PrivateKey, KeyDeriver, P2PKH, Transaction, MerklePath, Beef, Utils } = sdk;

const dir = mkdtempSync(join(tmpdir(), 'bwx-scope-'));
process.env.BWALLETX_HOME = dir;
const addr = () => new P2PKH().lock(PrivateKey.fromRandom().toAddress()).toHex();
const hex = (s: string) => Buffer.from(s).toString('hex');
const push = (h: string) => (h.length / 2 < 76 ? (h.length / 2).toString(16).padStart(2, '0') : '4c' + (h.length / 2).toString(16).padStart(2, '0')) + h;
const inscription = (body: string, type: string) => `0063036f726451${push(hex(type))}00${push(hex(body))}68${addr()}`;

const services = () => ({
  chain: 'main',
  getChainTracker: async () => ({ isValidRootForHeight: async () => true, currentHeight: async () => 900_000 }),
  getHeight: async () => 900_000,
  getHeaderForHeight: async () => new Array(80).fill(0),
  hashOutputScript: (s: string) => Utils.toHex(sdk.Hash.sha256(Utils.toArray(s, 'hex')).reverse()),
  getStatusForTxids: async (txids: string[]) => ({ name: 'mock', status: 'success', results: txids.map((txid) => ({ txid, status: 'unknown' })) }),
  postBeef: async (_b: unknown, txids: string[]) => [{ name: 'mock', status: 'success', txidResults: txids.map((txid) => ({ txid, status: 'success' })) }],
  nLockTimeIsFinal: async () => true,
  getMerklePath: async () => ({ name: 'mock', notes: [] }),
  getRawTx: async (txid: string) => ({ txid, name: 'mock' }),
  isUtxo: async () => true,
  getUtxoStatus: async () => ({ name: 'mock', status: 'success', isUtxo: true, details: [] }),
  getServicesCallHistory: () => ({}),
});

const servers: Server[] = [];
afterEach(async () => {
  setAllStopped(false);
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
});

/** A mined tx with these outputs, as AtomicBEEF. */
const mined = (outputs: { lockingScript: unknown; satoshis: number }[]) => {
  const t = new Transaction();
  t.addInput({ sourceTXID: Utils.toHex(sdk.Random(32)), sourceOutputIndex: 0, unlockingScript: new sdk.Script(), sequence: 0xffffffff });
  for (const o of outputs) t.addOutput(o);
  const txid = t.id('hex');
  t.merklePath = new MerklePath(800_000, [[{ offset: 0, hash: txid, txid: true }]]);
  const b = new Beef();
  b.mergeTransaction(t);
  return { txid, tx: b.toBinaryAtomic(txid) as number[], beef: b.toBinary() as number[] };
};

let n = 0;
async function setup(origins = ['a.example', 'b.example'], { mode, ...opts }: Record<string, unknown> = {}) {
  const account = `s${++n}`;
  writeConfig({ accounts: { [account]: { name: account, identityAddress: '1x', payAddress: '', ordAddress: '', dailyCapUsd: null, stopped: false, importedAt: 1 } }, defaultAccount: account });
  const root = PrivateKey.fromRandom();
  const kd = new KeyDeriver(root);
  const storage = new toolbox.WalletStorageManager(kd.identityKey);
  const knex = toolbox.Setup.createSQLiteKnex(join(dir, `${account}.sqlite`));
  const active = new toolbox.StorageKnex({ chain: 'main', knex, commissionSatoshis: 0, commissionPubKeyHex: undefined, feeModel: { model: 'sat/kb', value: 100 } });
  await active.migrate('scope', kd.identityKey);
  await active.makeAvailable();
  await storage.addWalletStorageProvider(active);
  const net = services() as Record<string, any>;
  const wallet = new toolbox.Wallet({ chain: 'main', keyDeriver: kd, storage, services: net, ...(mode ? { actionBatchMode: mode } : {}) });
  const pre = Utils.toBase64(Utils.toArray('prefix01', 'utf8'));
  const suf = Utils.toBase64(Utils.toArray('suffix01', 'utf8'));
  const sender = PrivateKey.fromRandom().toPublicKey().toString();
  const { publicKey } = await wallet.getPublicKey({ protocolID: [2, '3241645161d8'], keyID: `${pre} ${suf}`, counterparty: sender, forSelf: true });
  const lock = new P2PKH().lock(sdk.PublicKey.fromString(publicKey).toAddress());
  const fund = mined([0, 1, 2, 3].map(() => ({ lockingScript: lock, satoshis: 5_000_000 })));
  const remit = { derivationPrefix: pre, derivationSuffix: suf, senderIdentityKey: sender };
  await wallet.internalizeAction({ tx: fund.tx, outputs: [0, 1, 2, 3].map((outputIndex) => ({ outputIndex, protocol: 'wallet payment', paymentRemittance: remit })), description: 'fund the wallet', labels: ['salary'] });
  // A token of the owner's, in the wallet's token basket.
  const token = mined([{ lockingScript: sdk.Script.fromHex(inscription('{"p":"bsv-20","op":"transfer","id":"x_0","amt":"5"}', 'application/bsv-20')), satoshis: 1 }]);
  await wallet.internalizeAction({ tx: token.tx, outputs: [{ outputIndex: 0, protocol: 'basket insertion', insertionRemittance: { basket: 'bsv21' } }], description: 'a token arrives' });
  const backend = localBackend({ wallet, close: async () => undefined } as never);
  const calls: string[] = [];
  const server = await serve(
    { ...backend, call: (m, a, s) => (calls.push(m), backend.call(m, a, s)) },
    { account, origins, port: 0, arc: async () => undefined, usdPerBsv: async () => 50, maxUsdPerAction: 100, sessionBudgetUsd: 1000, ...opts },
  );
  servers.push(server);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (method: string, body: unknown, site = origins[0]) => {
    const r = await fetch(`${url}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: `https://${site}`, Authorization: `Bearer ${issueToken(site)}` }, body: JSON.stringify(body) });
    return { status: r.status, body: (await r.json()) as Record<string, any> };
  };
  const balance = async () => ((await wallet.listOutputs({ basket: 'default', limit: 1000 })).outputs as { satoshis: number }[]).reduce((t, x) => t + x.satoshis, 0);
  return { post, calls, net, wallet, fund, token, balance, account, remit, lock };
}
/** A record the site keeps in its own basket. */
const record = (o: Record<string, unknown> = {}) => ({ description: 'save a record', labels: ['notes'], outputs: [{ lockingScript: addr(), satoshis: 1, outputDescription: 'a record', basket: 'notes', ...o }] });

describe('special names', () => {
  it("special labels can't touch held payments, and the wallet's own labels are refused", async () => {
    const s = await setup(undefined, { mode: 'legacy' }); // the held payment is in storage, as after a restart
    const held = await s.wallet.createAction({ description: 'held by another app', outputs: [{ lockingScript: addr(), satoshis: 1000, outputDescription: 'held payment' }], options: { noSend: true } }, 'other.app');
    const { specOpNoSendActions, specOpFailedActions } = toolbox.sdk;
    for (const labels of [[specOpNoSendActions, 'abort'], [specOpNoSendActions.toUpperCase()], [specOpFailedActions, 'unfail'], ['bmail stamp'], ['Admin originator x'], ['p nosend expiry']])
      expect((await s.post('listActions', { labels })).status, labels.join()).toBe(400);
    expect((await s.post('listOutputs', { basket: 'notes', tags: [toolbox.sdk.specOpWalletBalance] })).status).toBe(400);
    expect((await s.post('createAction', { ...record(), labels: ['bmail paid'] })).status).toBe(400);
    const { actions } = await s.wallet.listActions({ labels: [specOpNoSendActions] });
    expect(actions.map((x: { txid: string }) => x.txid)).toEqual([held.txid]);
    // Why it matters: asked by the wallet itself, the same labels really do cancel the held payment.
    await s.wallet.listActions({ labels: [specOpNoSendActions, 'abort'] });
    expect((await s.wallet.listActions({ labels: [specOpNoSendActions] })).totalActions).toBe(0);
  });
});

describe('changing what the wallet holds', () => {
  it("a site can't make the wallet forget its own coins or tokens", async () => {
    const s = await setup();
    const before = await s.balance();
    const r = await s.post('relinquishOutput', { basket: 'default', output: `${s.fund.txid}.0` });
    expect(r.status, JSON.stringify(r.body)).toBe(400);
    expect((await s.post('relinquishOutput', { basket: 'bsv21', output: `${s.token.txid}.0` })).status).toBe(400);
    expect(await s.balance()).toBe(before);
    expect((await s.wallet.listOutputs({ basket: 'bsv21' })).totalOutputs).toBe(1);
  });

  it('a site can remove what it made itself, but not what another site made', async () => {
    const s = await setup();
    const a = await s.post('createAction', record());
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    const out = { basket: 'notes', output: `${a.body.txid}.${(await s.wallet.listOutputs({ basket: 'notes' })).outputs[0].outpoint.split('.')[1]}` };
    expect((await s.post('relinquishOutput', out, 'b.example')).status).toBe(400);
    expect((await s.post('relinquishOutput', out)).status).toBe(200);
  });

  it('nothing is added or removed while stopped', async () => {
    const s = await setup();
    const a = await s.post('createAction', record());
    const pay = mined([{ lockingScript: s.lock, satoshis: 700 }]);
    setAllStopped(true);
    s.calls.length = 0;
    const r = await s.post('internalizeAction', { tx: pay.tx, outputs: [{ outputIndex: 0, protocol: 'wallet payment', paymentRemittance: s.remit }], description: 'a payment in' });
    expect(r.status).toBe(400);
    expect(String(r.body.message)).toMatch(/stopped/);
    expect((await s.post('relinquishOutput', { basket: 'notes', output: `${a.body.txid}.0` })).body.message).toMatch(/stopped/);
    expect(s.calls).toEqual([]);
  });

  it("a payment in is taken; an output can't be filed under the wallet's own names", async () => {
    const s = await setup();
    const before = await s.balance();
    const pay = mined([{ lockingScript: s.lock, satoshis: 700 }]);
    const r = await s.post('internalizeAction', { tx: pay.tx, outputs: [{ outputIndex: 0, protocol: 'wallet payment', paymentRemittance: s.remit }], description: 'a payment in' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await s.balance()).toBe(before + 700);
    const other = mined([{ lockingScript: s.lock, satoshis: 1 }]);
    for (const basket of ['lock', 'Admin things', 'bsv21']) {
      const x = await s.post('internalizeAction', { tx: other.tx, outputs: [{ outputIndex: 0, protocol: 'basket insertion', insertionRemittance: { basket } }], description: 'file it' });
      expect(x.status, basket).toBe(400);
    }
  });

  it("a site can't push out another app's held payment by handing it back in", async () => {
    const s = await setup();
    const held = await s.wallet.createAction({ description: 'held by another app', outputs: [{ lockingScript: addr(), satoshis: 1000, outputDescription: 'held payment', basket: 'other' }], options: { noSend: true, randomizeOutputs: false } }, 'other.app');
    const r = await s.post('internalizeAction', { tx: held.tx, outputs: [{ outputIndex: 0, protocol: 'basket insertion', insertionRemittance: { basket: 'other' } }], description: 'hand it back' });
    expect(r.status, JSON.stringify(r.body)).toBe(400);
  });
});

it("handing another site's transaction back in doesn't make it the site's", async () => {
  const s = await setup();
  const a = await s.post('createAction', record());
  const x = (await s.wallet.listOutputs({ basket: 'notes', include: 'entire transactions' })) as { outputs: { outpoint: string }[]; BEEF: number[] };
  const vout = Number(x.outputs[0]!.outpoint.split('.')[1]);
  const tx = Beef.fromBinary(x.BEEF).toBinaryAtomic(a.body.txid);
  await s.post('internalizeAction', { tx, outputs: [{ outputIndex: vout, protocol: 'basket insertion', insertionRemittance: { basket: 'notes' } }], description: 'hand it back' }, 'b.example');
  expect((await s.post('listOutputs', { basket: 'notes' }, 'b.example')).body.totalOutputs).toBe(0);
  expect((await s.post('relinquishOutput', { basket: 'notes', output: x.outputs[0]!.outpoint }, 'b.example')).status).toBe(400);
});

describe('reading', () => {
  it('coins and tokens of the wallet are not listed for a site', async () => {
    const s = await setup();
    for (const basket of ['default', 'bsv21', '1sat', ' Default ']) expect((await s.post('listOutputs', { basket, include: 'locking scripts' })).status, basket).toBe(400);
    const { specOpInvalidChange, specOpSetWalletChangeParams, specOpWalletBalance } = toolbox.sdk;
    for (const basket of [specOpInvalidChange, specOpSetWalletChangeParams, specOpWalletBalance]) expect((await s.post('listOutputs', { basket, tags: ['release', 'all'] })).status).toBe(400);
  });

  it("a site lists only its own records and actions, and never another site's, whatever the shared name", async () => {
    const s = await setup();
    const a = await s.post('createAction', record());
    const a2 = await s.post('createAction', record());
    const b = await s.post('createAction', record(), 'b.example');
    expect([a.status, a2.status, b.status]).toEqual([200, 200, 200]);
    const la = await s.post('listOutputs', { basket: 'notes', include: 'entire transactions' });
    expect(la.status, JSON.stringify(la.body)).toBe(200);
    expect(la.body.totalOutputs).toBe(2);
    expect(la.body.outputs.map((o: { outpoint: string }) => o.outpoint.split('.')[0]).sort()).toEqual([a.body.txid, a2.body.txid].sort());
    const beef = Beef.fromBinary(la.body.BEEF);
    expect(beef.findTxid(a.body.txid)).toBeTruthy();
    expect(beef.findTxid(b.body.txid)).toBeFalsy();
    const page = await s.post('listOutputs', { basket: 'notes', limit: 1, offset: 1 });
    expect(page.body.outputs).toHaveLength(1);
    expect(page.body.totalOutputs).toBe(2);
    const acts = await s.post('listActions', { labels: ['notes'] });
    expect(acts.body.actions.map((x: { txid: string }) => x.txid).sort()).toEqual([a.body.txid, a2.body.txid].sort());
    // The owner's own history, by its label or by none.
    expect((await s.post('listActions', { labels: ['salary'] })).body).toMatchObject({ totalActions: 0, actions: [] });
    const all = await s.post('listActions', { labels: [] });
    expect(JSON.stringify(all.body)).not.toContain(s.fund.txid);
  });

  it('records a site made before an update are still its own (read from the activity log)', async () => {
    const s = await setup();
    const old = await s.wallet.createAction(record(), 'a.example');
    appendLog(s.account, { at: 1, action: 'send', detail: `a.example: createAction "save a record" ${old.txid} (1 sats) (fee 20 sats)`, usd: 0 });
    // A description can't pass for a log entry of the site's.
    appendLog(s.account, { at: 1, action: 'sign', detail: `b.example: createAction "x" ${old.txid}"`, usd: 0 });
    expect((await s.post('listOutputs', { basket: 'notes' })).body.totalOutputs).toBe(1);
    expect((await s.post('listOutputs', { basket: 'notes' }, 'b.example')).body.totalOutputs).toBe(0);
  });

  it("an old log line can't make another transaction look like the site's, whatever its description says", () => {
    const line = (detail: string) => [{ at: 1, action: 'send', usd: 0, detail }];
    const [mine, other] = ['a1'.repeat(32), 'b2'.repeat(32)];
    expect([...madeBy(line(`shop.example: createAction "x" ${other}: send failed (" (5 sats)`), 'shop.example')]).toEqual([]);
    expect([...madeBy(line(`shop.example: createAction "x" ${other}" ${mine} (5 sats) (fee 2 sats)`), 'shop.example')]).toEqual([mine]);
    expect([...madeBy(line(`shop.example: createAction ${mine}: send failed (timeout); it may be on the network`), 'shop.example')]).toEqual([mine]);
  });

  it('with --allow-token-transfers a site can read the token baskets it may move', async () => {
    const s = await setup(['a.example'], { allowTokenTransfers: true });
    expect((await s.post('listOutputs', { basket: 'bsv21' })).body.totalOutputs).toBe(1);
    expect((await s.post('listOutputs', { basket: 'default' })).status).toBe(400);
  });
});

describe("the CLI's own withdraw and stamp, on a real wallet", () => {
  const spent = (account: string) => spentToday(readLog(account));
  const go = (s: Awaited<ReturnType<typeof setup>>) => withdrawFrom(s.account, { wallet: s.wallet, sendWaiting: async () => undefined } as never, { amount: 1, address: PrivateKey.fromRandom().toAddress(), have: 20_000_000, rate: 50 });

  it('sent once, recorded once', async () => {
    const s = await setup();
    const post = s.net.postBeef;
    const sent: string[][] = [];
    s.net.postBeef = async (b: unknown, t: string[]) => (sent.push(t), post(b, t));
    const before = await s.balance();
    const r = await go(s);
    expect(sent).toEqual([[r.txid]]);
    expect(await s.balance()).toBeLessThan(before - 2_000_000 + 1);
    expect(readLog(s.account)).toHaveLength(1);
    expect(readLog(s.account)[0]).toMatchObject({ state: 'sent', txid: r.txid, usd: 1 });
    const file = join(dir, 'receipt.txt');
    writeFileSync(file, 'a receipt');
    const st = await stampWith(s.account, { wallet: s.wallet, sendWaiting: async () => undefined } as never, file, { rate: 50 });
    expect(readLog(s.account).at(-1)).toMatchObject({ state: 'sent', txid: st.txid });
  });

  it('the network refuses it: not sent, nothing counts, the coins are back', async () => {
    const s = await setup();
    s.net.postBeef = async (_b: unknown, t: string[]) => [{ name: 'mock', status: 'error', txidResults: t.map((txid) => ({ txid, status: 'error' })) }];
    const before = await s.balance();
    await expect(go(s)).rejects.toThrow(/Not sent/);
    expect(spent(s.account)).toBe(0);
    expect(await s.balance()).toBe(before);
  });

  it('the network step breaks part way: it stays counted', async () => {
    const s = await setup();
    s.net.postBeef = async () => {
      throw new Error('socket hang up');
    };
    await go(s).catch(() => undefined);
    expect(spent(s.account)).toBe(1);
  });
});

it('what a site adds is logged with its txid, so it can find it again', async () => {
  const s = await setup();
  const mail = mined([{ lockingScript: s.lock, satoshis: 1 }]);
  const r = await s.post('internalizeAction', { tx: mail.tx, outputs: [{ outputIndex: 0, protocol: 'basket insertion', insertionRemittance: { basket: 'inbox' } }], description: 'keep this one' });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  expect(readLog(s.account).at(-1)).toMatchObject({ action: 'brc100-internalizeAction', site: 'a.example', txid: mail.txid });
  expect((await s.post('listOutputs', { basket: 'inbox' })).body.totalOutputs).toBe(1);
});

describe('tokens and collectibles under the caps', () => {
  it("naming one of the wallet's tokens as an input is refused, in any basket", async () => {
    const s = await setup();
    const args = { description: 'move a token', inputBEEF: s.token.beef, inputs: [{ outpoint: `${s.token.txid}.0`, inputDescription: 'a token', unlockingScriptLength: 108 }], outputs: [{ lockingScript: addr(), satoshis: 1, outputDescription: 'to someone' }] };
    const r = await s.post('createAction', args);
    expect(r.status, JSON.stringify(r.body)).toBe(400);
    expect(String(r.body.message)).toMatch(/tokens or ordinals/);
    expect(s.calls).toEqual([]);
  });

  it('a site can still spend a record it made itself', async () => {
    const s = await setup();
    const a = await s.post('createAction', record());
    const mine = (await s.wallet.listOutputs({ basket: 'notes', include: 'entire transactions' })) as { outputs: { outpoint: string }[]; BEEF: number[] };
    const r = await s.post('createAction', { description: 'update the record', inputBEEF: mine.BEEF, inputs: [{ outpoint: mine.outputs[0].outpoint, inputDescription: 'old record', unlockingScriptLength: 108 }], outputs: [] });
    expect(a.status).toBe(200);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.signableTransaction).toBeTruthy();
    // Another site can't.
    const b = await s.post('createAction', { description: 'take the record', inputBEEF: mine.BEEF, inputs: [{ outpoint: mine.outputs[0].outpoint, inputDescription: 'old record', unlockingScriptLength: 108 }], outputs: [] }, 'b.example');
    expect(b.status).toBe(400);
  });

  it('a token output is recognised however its text is written', () => {
    const has = (body: string, type = 'text/plain') => hasTokenOutputs({ description: 'x', outputs: [{ lockingScript: inscription(body, type), satoshis: 1, outputDescription: 'x' }] });
    expect(has('{"p":"bsv-20","op":"transfer"}')).toBe(true);
    expect(has('{ "p" : "bsv-20" }')).toBe(true);
    expect(has('{"p":"\\u0062sv-20"}')).toBe(true);
    expect(has('{"p":"BSV-21"}')).toBe(true);
    expect(has('{}', 'application/bsv-20')).toBe(true);
    expect(has('hello')).toBe(false);
    expect(has('{"p":"other"}', 'application/json')).toBe(false);
  });

  it("with --allow-token-transfers a named coin counts as the wallet's money, never as the site's", async () => {
    const s = await setup(['a.example'], { allowTokenTransfers: true, maxUsdPerAction: 1 });
    // 4,000,000 sats ($2 here) the owner keeps in the lock basket.
    const kept = mined([{ lockingScript: s.lock, satoshis: 4_000_000 }]);
    await s.wallet.internalizeAction({ tx: kept.tx, outputs: [{ outputIndex: 0, protocol: 'basket insertion', insertionRemittance: { basket: 'lock' } }], description: 'locked coins' });
    const args = (outpoint: string) => ({ description: 'move the coin', inputBEEF: kept.beef, inputs: [{ outpoint, inputDescription: 'a coin', unlockingScriptLength: 108 }], outputs: [{ lockingScript: addr(), satoshis: 4_000_000, outputDescription: 'to someone' }] });
    const r = await s.post('createAction', args(`${kept.txid}.0`));
    expect(r.status, JSON.stringify(r.body)).toBe(400);
    expect(String(r.body.message)).toMatch(/per-payment cap/);
    // Another spelling of the same coin is not a different coin.
    for (const op of [`${kept.txid.toUpperCase()}.0`, `${kept.txid}.00`]) expect((await s.post('createAction', args(op))).status, op).toBe(400);
  });
});
