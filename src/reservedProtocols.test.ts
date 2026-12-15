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
});
