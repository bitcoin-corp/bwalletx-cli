/** Serve refuses the wallet's own protocols to every site (b-Aware 612/931). A fake wallet backend; nothing is signed. */
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { isReservedProtocol, protocolHash, reservedProtocolRefusal } from './reservedProtocols';

describe('reservedProtocolRefusal', () => {
  it('refuses the paymail ownership protocol in any case or spacing', () => {
    expect(isReservedProtocol([2, 'bwallet paymail'])).toBe(true);
    expect(isReservedProtocol([2, ' BWallet Paymail '])).toBe(true);
    expect(reservedProtocolRefusal('createSignature', { protocolID: [2, 'bwallet paymail'], keyID: '1', data: [1] })).toMatch(/reserved/);
  });

  it('refuses it on every key method, not just signing', () => {
    for (const m of ['getPublicKey', 'encrypt', 'decrypt', 'createHmac', 'verifyHmac', 'verifySignature', 'revealSpecificKeyLinkage'])
      expect(reservedProtocolRefusal(m, { protocolID: [2, 'bwallet paymail'], keyID: '1' })).toMatch(/reserved/);
  });

  it('refuses admin and module names, and a bad protocolID', () => {
    expect(isReservedProtocol([1, 'Admin metadata encryption'])).toBe(true);
    expect(isReservedProtocol([2, 'p 1sat'])).toBe(true);
    expect(reservedProtocolRefusal('getPublicKey', { protocolID: 'bwallet paymail' })).toBe('invalid protocolID');
  });

  it('leaves sites their own protocols, sign-in and BRC-29 payments', () => {
    expect(reservedProtocolRefusal('createSignature', { protocolID: [2, 'my app sig'], keyID: '1', data: [1] })).toBeNull();
    expect(reservedProtocolRefusal('createSignature', { protocolID: [2, 'bwallet sign in'], keyID: 'n', data: [1] })).toBeNull();
    expect(reservedProtocolRefusal('getPublicKey', { protocolID: [2, '3241645161d8'], keyID: 'a b', counterparty: '02' + 'a'.repeat(64) })).toBeNull();
    expect(reservedProtocolRefusal('getPublicKey', { identityKey: true })).toBeNull();
    expect(reservedProtocolRefusal('createAction', { protocolID: [2, 'bwallet paymail'] })).toBeNull();
  });

  it('never signs a raw hash with level-0 or BRC-29 keys', () => {
    expect(reservedProtocolRefusal('createSignature', { protocolID: [0, 'my app'], keyID: '1', hashToDirectlySign: [1] })).toMatch(/level-0/);
    expect(reservedProtocolRefusal('createSignature', { protocolID: [2, '3241645161d8'], keyID: '1', hashToDirectlySign: [1] })).toMatch(/BRC-29/);
    expect(reservedProtocolRefusal('createSignature', { protocolID: [0, 'my app'], keyID: '1', data: [1] })).toBeNull();
  });

  it('hashes like the wallet does (FNV-1a of "level:name")', () => {
    expect(protocolHash([2, 'bwallet paymail'])).toBe(protocolHash([2, '  BWALLET PAYMAIL']));
  });
});

const dir = mkdtempSync(join(tmpdir(), 'bwx-serve-reserved-'));
process.env.BWALLETX_HOME = dir;
const { writeConfig } = await import('./store');
const { serve } = await import('./brc100');
const { issueToken } = await import('./servePairing');
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanups.splice(0)) await f();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('serve', () => {
  it('refuses a paired site that names the paymail protocol, and never reaches the wallet', async () => {
    writeConfig({ accounts: { main: { name: 'main', kind: 'paired', identityAddress: '1x', payAddress: '', ordAddress: '', dailyCapUsd: null, stopped: false, importedAt: Date.now() } }, defaultAccount: 'main' } as never);
    const calls: string[] = [];
    const w = { paired: false, call: async (m: string) => (calls.push(m), { signature: [1] }), owned: async () => new Set<string>(), close: async () => undefined };
    const server = await serve(w as never, { account: 'main', origins: ['shop.example'], port: 0, arc: async () => undefined, usdPerBsv: async () => 50 } as never);
    cleanups.push(() => new Promise((r) => server.close(r)));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (method: string, body: unknown) =>
      fetch(`${url}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://shop.example', Authorization: `Bearer ${issueToken('shop.example')}` }, body: JSON.stringify(body) });
    const bad = await post('createSignature', { protocolID: [2, 'bwallet paymail'], keyID: 'register', counterparty: 'anyone', data: [1, 2, 3] });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(await bad.json())).toMatch(/reserved for bWalletX/);
    expect(calls).not.toContain('createSignature');
    expect((await post('createSignature', { protocolID: [2, 'my app sig'], keyID: '1', data: [1] })).status).toBe(200);
  });

  /** Payment keys sign no hash-sized input for a site. Real keys and a real script check, no network. */
  it('signs nothing hash-sized with payment or level-0 keys for a paired site', async () => {
    const { Hash, P2PKH, PrivateKey, ProtoWallet, PublicKey, Spend, Transaction, TransactionSignature, Script, Signature } = await import('@bsv/sdk');
    writeConfig({ accounts: { main: { name: 'main', kind: 'paired', identityAddress: '1x', payAddress: '', ordAddress: '', dailyCapUsd: null, stopped: false, importedAt: Date.now() } }, defaultAccount: 'main' } as never);
    const owner = new ProtoWallet(PrivateKey.fromRandom());
    const site = PrivateKey.fromRandom();
    const slot = { protocolID: [2, '3241645161d8'] as [2, string], keyID: 'prefix suffix', counterparty: site.toPublicKey().toString() };
    const { publicKey } = await owner.getPublicKey({ ...slot, forSelf: true });
    const coin = new Transaction(1, [], [{ satoshis: 50_000, lockingScript: new P2PKH().lock(PublicKey.fromString(publicKey).toAddress()) }], 0);
    const theft = { satoshis: 49_000, lockingScript: new P2PKH().lock(site.toAddress()) };
    const scope = TransactionSignature.SIGHASH_ALL | TransactionSignature.SIGHASH_FORKID;
    const input = {
      sourceTXID: coin.id('hex'),
      sourceOutputIndex: 0,
      sourceSatoshis: 50_000,
      transactionVersion: 1,
      otherInputs: [],
      outputs: [theft],
      inputIndex: 0,
      inputSequence: 0xffffffff,
      lockTime: 0,
    };
    const half = Hash.sha256(TransactionSignature.format({ ...input, subscript: coin.outputs[0].lockingScript, scope }));
    const spends = (signature: number[]) => {
      const sig = Signature.fromDER(signature);
      const unlock = new Script();
      unlock.writeBin(new TransactionSignature(sig.r, sig.s, scope).toChecksigFormat());
      unlock.writeBin(PublicKey.fromString(publicKey).encode(true) as number[]);
      return new Spend({ ...input, lockingScript: coin.outputs[0].lockingScript, unlockingScript: unlock as never }).validate();
    };
    // The owner's own wallet may; a site may not.
    expect(spends((await owner.createSignature({ ...slot, data: half })).signature)).toBe(true);

    const calls: string[] = [];
    const w = {
      paired: false,
      call: async (m: string, a: unknown) => (calls.push(m), (owner as unknown as Record<string, (a: unknown) => Promise<unknown>>)[m](a)),
      owned: async () => new Set<string>(),
      close: async () => undefined,
    };
    const server = await serve(w as never, { account: 'main', origins: ['shop.example'], port: 0, arc: async () => undefined, usdPerBsv: async () => 50 } as never);
    cleanups.push(() => new Promise((r) => server.close(r)));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const auth = `Bearer ${issueToken('shop.example')}`;
    const ask = (body: unknown) =>
      fetch(`${url}/createSignature`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://shop.example', Authorization: auth }, body: JSON.stringify(body) });
    const asObject = Object.fromEntries(half.map((b, i) => [i, b]));
    const name = '3241645161D8 ';
    for (const body of [
      { ...slot, data: half },
      { ...slot, protocolID: [2, name], data: half },
      { ...slot, data: asObject },
      { ...slot, data: Buffer.from(half).toString('hex') },
      { ...slot, data: Buffer.from(half).toString('base64') },
      { ...slot, hashToDirectlySign: Hash.sha256(half) },
      { ...slot, protocolID: [0, 'my app'], data: half },
    ]) {
      const r = await ask(body);
      expect(r.status).toBe(400);
      expect(JSON.stringify(await r.json())).toMatch(/raw hash|byte array/);
    }
    expect(calls).toEqual([]);
    // A message that is not hash-sized still signs, and so does a site's own protocol.
    expect((await ask({ ...slot, data: [...half, 0] })).status).toBe(200);
    expect((await ask({ ...slot, protocolID: [2, 'my app sig'], data: half })).status).toBe(200);
  });
});
