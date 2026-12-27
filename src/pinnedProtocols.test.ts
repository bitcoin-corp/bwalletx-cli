/** A protocol pinned to one of our sites is refused to every other paired site, in local and paired mode. Fake wallet. */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { serve } from './brc100';
import { issueToken } from './servePairing';
import { writeConfig } from './store';

const PINNED: [[number, string], string][] = [
  [[2, 'bmintx archive'], 'www.bmintx.com'],
  [[2, 'bvideox records'], 'bvideox.com'],
  [[2, 'bjobsx records'], 'bjobsx.com'],
  [[2, 'bdrivex records'], 'bdrivex.com'],
  [[2, 'bcalx records'], 'bcalx.com'],
  [[2, 'bchatx chat key'], 'www.bchatx.com'],
  [[2, 'bchatx room sig'], 'chat.bwalletx.com'],
  [[2, 'bchatx room owner'], 'bchatx.com'],
  [[2, 'scammers battle'], 'scammerscartel.com'],
  [[1, 'scam city dm'], 'www.scammerscartel.com'],
];
const servers: Server[] = [];
afterAll(async () => {
  for (const s of servers) await new Promise((r) => s.close(r));
});
beforeEach(() => writeConfig({ accounts: { main: { name: 'main', identityAddress: '1x', payAddress: '', ordAddress: '', dailyCapUsd: null, stopped: false, importedAt: 1 } }, defaultAccount: 'main' }));

async function start(paired: boolean) {
  const calls: string[] = [];
  const origins = ['other.example', 'localhost:3000', ...PINNED.map(([, h]) => h)];
  const server = await serve({ paired, call: async (m) => (calls.push(m), { plaintext: [1] }), close: async () => undefined }, { account: 'main', origins, port: 0 });
  servers.push(server);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (method: string, body: unknown, origin: string) =>
    (await fetch(`${url}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, Authorization: `Bearer ${issueToken(new URL(origin).host)}` }, body: JSON.stringify(body) })).status;
  return { post, calls };
}

describe('pinned protocols', () => {
  it.each(PINNED)('%s: refused to other sites, answered for its own', async (protocolID, home) => {
    const { post, calls } = await start(false);
    const args = { protocolID, keyID: '1', counterparty: 'self', ciphertext: [1], data: [1] };
    for (const m of ['decrypt', 'encrypt', 'createSignature', 'createHmac', 'getPublicKey', 'verifyHmac']) expect(await post(m, args, 'https://other.example'), m).toBe(400);
    expect(await post('decrypt', { ...args, protocolID: [protocolID[0], ` ${protocolID[1].toUpperCase()} `] }, 'https://other.example')).toBe(400);
    expect(await post('decrypt', args, 'http://localhost:3000')).toBe(400);
    expect(calls).toEqual([]);
    expect(await post('decrypt', args, `https://${home}`)).toBe(200);
  });

  it('paired mode refuses too, before the phone is asked; other protocols are untouched', async () => {
    const { post, calls } = await start(true);
    const args = { protocolID: PINNED[0]![0], keyID: '1' };
    expect(await post('getPublicKey', args, 'https://other.example')).toBe(400);
    expect(calls).toEqual([]);
    expect(await post('getPublicKey', { ...args, protocolID: [2, 'my own notes'] }, 'https://other.example')).toBe(200);
  });
});
