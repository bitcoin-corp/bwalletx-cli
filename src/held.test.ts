/**
 * Coins held by a payment that was built and never sent (the process was killed in between): listed, and released by the
 * owner. A real toolbox wallet in a temp folder, with mocked services: nothing touches the network.
 */
import { beforeEach, describe, expect, test } from 'vitest';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { openWallet } from './brc100';
import { heldCoins, storedStatus, walletFile } from './held';
import { beginSpend } from './spend';
import { spentToday } from './strategy';
import { readLog, writeConfig } from './store';
import { checkUnconfirmed, markNotSent, releaseHeld } from './unconfirmed';

const require = createRequire(import.meta.url);
const sdk = require('@bsv/sdk');
const toolbox = require('@bsv/wallet-toolbox');
const { PrivateKey, KeyDeriver, P2PKH, Transaction, MerklePath, Beef, Utils } = sdk;
const owner = {} as never; // stands for a session opened with the PIN
const unseen = async () => false;

let keys: { payPk: string; ordPk: string; identityPk: string };
const services = {
  chain: 'main', getChainTracker: async () => ({ isValidRootForHeight: async () => true, currentHeight: async () => 900_000 }), getHeight: async () => 900_000,
  getHeaderForHeight: async () => new Array(80).fill(0), nLockTimeIsFinal: async () => true, getRawTx: async (txid: string) => ({ txid, name: 'mock' }),
  getStatusForTxids: async (t: string[]) => ({ name: 'mock', status: 'success', results: t.map((txid) => ({ txid, status: 'unknown' })) }),
  postBeef: async (_b: unknown, t: string[]) => [{ name: 'mock', status: 'success', txidResults: t.map((txid) => ({ txid, status: 'success' })) }],
};
async function walletWith(mode?: 'legacy') {
  const kd = new KeyDeriver(PrivateKey.fromWif(keys.payPk));
  const storage = new toolbox.WalletStorageManager(kd.identityKey);
  mkdirSync(dirname(walletFile('t')), { recursive: true });
  const knex = toolbox.Setup.createSQLiteKnex(walletFile('t'));
  const active = new toolbox.StorageKnex({ chain: 'main', knex, commissionSatoshis: 0, commissionPubKeyHex: undefined, feeModel: { model: 'sat/kb', value: 100 } });
  await active.migrate('t', kd.identityKey);
  await active.makeAvailable();
  await storage.addWalletStorageProvider(active);
  const wallet = new toolbox.Wallet({ chain: 'main', keyDeriver: kd, storage, services, ...(mode && { actionBatchMode: mode }) });
  return { wallet, knex };
}
async function fund(wallet: any) {
  const [derivationPrefix, derivationSuffix] = ['prefix01', 'suffix01'].map((s) => Utils.toBase64(Utils.toArray(s, 'utf8')));
  const senderIdentityKey = PrivateKey.fromRandom().toPublicKey().toString();
  const { publicKey } = await wallet.getPublicKey({ protocolID: [2, '3241645161d8'], keyID: `${derivationPrefix} ${derivationSuffix}`, counterparty: senderIdentityKey, forSelf: true });
  const t = new Transaction();
  t.addInput({ sourceTXID: 'ab'.repeat(32), sourceOutputIndex: 0, unlockingScript: new sdk.Script(), sequence: 1 });
  t.addOutput({ lockingScript: new P2PKH().lock(sdk.PublicKey.fromString(publicKey).toAddress()), satoshis: 5_000_000 });
  const txid = t.id('hex');
  t.merklePath = new MerklePath(800_000, [[{ offset: 0, hash: txid, txid: true }]]);
  const beef = new Beef();
  beef.mergeTransaction(t);
  await wallet.internalizeAction({ tx: beef.toBinaryAtomic(txid), description: 'fund the wallet', outputs: [{ outputIndex: 0, protocol: 'wallet payment', paymentRemittance: { derivationPrefix, derivationSuffix, senderIdentityKey } }] });
}
const build = async (wallet: any, options: object = { noSend: true }) =>
  (await wallet.createAction({ description: 'pay somebody', outputs: [{ lockingScript: new P2PKH().lock(PrivateKey.fromRandom().toAddress()).toHex(), satoshis: 1000, outputDescription: 'payment' }], options: { acceptDelayedBroadcast: false, ...options } })).txid as string;
const reopen = async () => ({ w: await openWallet('t', keys as never) });

beforeEach(() => {
  process.env.BWALLETX_HOME = mkdtempSync(join(tmpdir(), 'bwx-held-'));
  writeConfig({ accounts: { t: { name: 't', identityAddress: '1Id', payAddress: '1Pay', ordAddress: '1Ord', dailyCapUsd: 10, stopped: false, importedAt: 1 } }, defaultAccount: 't' });
  keys = { payPk: PrivateKey.fromRandom().toWif(), ordPk: PrivateKey.fromRandom().toWif(), identityPk: PrivateKey.fromRandom().toWif() };
});

test('no wallet yet: nothing held', async () => {
  expect(heldCoins('t')).toEqual([]);
  expect(storedStatus('t', 'ab'.repeat(32))).toBeNull();
  expect(await checkUnconfirmed('t', unseen)).toEqual([]);
});

describe.each([undefined, 'legacy'] as const)('killed between building and recording (%s)', (mode) => {
  test('listed with its amount; only the owner releases it; then the coins can be spent', async () => {
    const { wallet } = await walletWith(mode);
    await fund(wallet);
    await build(wallet);
    // A new process on the same storage, as after a kill.
    const again = await walletWith(mode);
    if (!mode) await expect(build(again.wallet, {})).rejects.toThrow(/Insufficient funds/);
    const rows = await checkUnconfirmed('t', unseen);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'held', usd: 0 });
    expect(rows[0]!.text).toMatch(/1 coin \(5,000,000 sats\).*bwalletx unconfirmed --release <id>/);
    if (!mode) expect(rows[0]!.text).toMatch(/come back by themselves .* 20\d\d-/);
    expect(Math.abs(rows[0]!.at - Date.now())).toBeLessThan(60_000);
    expect(() => releaseHeld('t', rows[0]!.id, undefined)).toThrow(/owner PIN/);
    expect(await releaseHeld('t', rows[0]!.id, owner, { has: unseen, open: reopen })).toMatch(/^Released: 5,000,000 sats/);
    expect(await checkUnconfirmed('t', unseen)).toEqual([]);
    await expect(releaseHeld('t', rows[0]!.id, owner, { has: unseen, open: reopen })).rejects.toThrow(/Nothing is held/);
    await expect(build((await walletWith(mode)).wallet, {})).resolves.toMatch(/^[0-9a-f]{64}$/);
  });
});

test('a reservation nobody releases ends by itself, and is not listed after that', async () => {
  const { wallet } = await walletWith();
  await fund(wallet);
  await build(wallet);
  const { knex } = await walletWith();
  await knex('action_batches').update({ expiresAt: new Date(Date.now() - 1000).toISOString() });
  expect(heldCoins('t')).toEqual([]);
  await (await reopen()).w.close(); // opening the wallet for anything clears it
  expect(await knex('action_batch_outputs').select()).toEqual([]);
  await expect(build((await walletWith()).wallet, {})).resolves.toMatch(/^[0-9a-f]{64}$/);
});

describe('a payment on record that the wallet still has', () => {
  const recorded = async () => {
    const { wallet, knex } = await walletWith('legacy');
    await fund(wallet);
    const txid = await build(wallet);
    beginSpend('t', { action: 'send', detail: 'Sending', usd: 6, txid });
    return { txid, knex, id: readLog('t')[0]!.spend! };
  };

  test('held: one row; releasing it also stops it counting', async () => {
    const { txid, id } = await recorded();
    const rows = await checkUnconfirmed('t', unseen);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: txid, status: 'held', usd: 6 });
    await expect(markNotSent('t', id, owner, unseen)).rejects.toThrow(/--release/);
    await expect(releaseHeld('t', txid, owner, { has: async () => true, open: reopen })).rejects.toThrow(/the network has this payment/);
    await expect(releaseHeld('t', txid, owner, { has: async () => null, open: reopen })).rejects.toThrow(/could not be asked/);
    expect(spentToday(readLog('t'))).toBe(6);
    await releaseHeld('t', txid, owner, { has: unseen, open: reopen });
    expect(spentToday(readLog('t'))).toBe(0);
    expect(storedStatus('t', txid)).toBe('invalid');
  });

  test("queued: it can't be called never sent, because the wallet would still send it", async () => {
    const { txid, knex, id } = await recorded();
    await knex('proven_tx_reqs').where({ txid }).update({ status: 'sending' });
    await knex('transactions').where({ txid }).update({ status: 'sending' });
    await expect(markNotSent('t', id, owner, unseen)).rejects.toThrow(/still has this payment queued.*bwalletx repair/);
    expect(spentToday(readLog('t'))).toBe(6);
  });
});
