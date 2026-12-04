/**
 * Review of H-1 (4 Dec 2026): can a page on origin A get `bwalletx serve` to sign a sign-in that verifies for
 * origin B? A real ProtoWallet with a throwaway key signs, so a signature that comes back can be verified.
 */
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { PrivateKey, ProtoWallet } from '@bsv/sdk';

const dir = mkdtempSync(join(tmpdir(), 'bwx-serve-signin-'));
process.env.BWALLETX_HOME = dir;
const { writeConfig } = await import('./store');
const { serve, signInBindingRefusal, insecureOrigin, hubProtocolRefusal, HUB_ORIGIN } = await import('./brc100');
const { issueToken } = await import('./servePairing');

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanups.splice(0)) await f();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const A = 'https://a.example';
const B = 'https://b.example';
const bytes = (s: string) => Array.from(Buffer.from(s, 'utf8'));
const msg = (origin: string, ...extra: string[]) =>
  [`Sign in to ${new URL(origin).host} with bWallet`, '', `Origin: ${origin}`, 'Nonce: abcdefgh12', ...extra].join('\n');
const signIn = (text: string) => ({ protocolID: [2, 'bwallet sign in'], keyID: 'abcdefgh12', counterparty: 'anyone', data: bytes(text) });

async function setup(origins = ['a.example', 'b.example', 'localhost:3000'], opts: { loginKeys?: string[] } = {}) {
  writeConfig({ accounts: { main: { name: 'main', kind: 'paired', identityAddress: '1x', payAddress: '', ordAddress: '', dailyCapUsd: null, stopped: false, importedAt: Date.now() } }, defaultAccount: 'main' } as never);
  const proto = new ProtoWallet(PrivateKey.fromRandom()) as unknown as Record<string, (a: unknown) => Promise<unknown>>;
  const calls: string[] = [];
  const w = {
    paired: false,
    call: async (m: string, a: unknown) => {
      calls.push(m);
      return proto[m](a);
    },
    close: async () => undefined,
  };
  const server = await serve(w, { account: 'main', origins, port: 0, ...opts });
  cleanups.push(() => new Promise((r) => server.close(r)));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const tokenA = issueToken('a.example');
  const tokenLocal = issueToken('localhost:3000');
  const post = async (body: unknown, headers: Record<string, string>, token = tokenA, method = 'createSignature') => {
    const r = await fetch(`${url}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...headers }, body: JSON.stringify(body) });
    return { status: r.status, acao: r.headers.get('access-control-allow-origin'), body: (await r.json()) as Record<string, unknown> };
  };
  return { url, post, calls, proto, tokenLocal };
}

describe('serve sign-in is bound to the requesting origin', () => {
  it('signs its own challenge with a signature that verifies', async () => {
    const { post, proto } = await setup();
    const r = await post(signIn(msg(A)), { Origin: A });
    expect(r.status).toBe(200);
    expect(r.acao).toBe(A);
    expect(await proto.verifySignature({ ...signIn(msg(A)), counterparty: 'anyone', forSelf: true, signature: r.body.signature })).toEqual({ valid: true });
  });

  it("A's token is no use under B's origin, and no Origin at all gets nothing", async () => {
    const { post, calls } = await setup();
    expect((await post(signIn(msg(B)), { Origin: B })).status).toBe(401);
    expect((await post(signIn(msg(B)), { Originator: B })).status).toBe(401);
    expect((await post(signIn(msg(A)), {})).status).toBe(403);
    expect((await post(signIn(msg(A)), { Origin: 'null' })).status).toBe(403);
    expect(calls).toEqual([]);
  });

  it('a page cannot override its Origin with an Originator header', async () => {
    const { post, calls } = await setup();
    const r = await post(signIn(msg(B)), { Origin: A, Originator: B });
    expect(r.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('CORS preflight answers only allowed sites', async () => {
    const { url } = await setup();
    const bad = await fetch(`${url}/createSignature`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
    expect(bad.status).toBe(403);
    expect(bad.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('a client with no Origin must name a full web origin to sign in', async () => {
    const { post, calls, tokenLocal } = await setup();
    // Bare hosts carry no scheme: "localhost:3000" parses as a URL with the opaque origin "null".
    for (const [originator, token] of [['localhost:3000', tokenLocal], ['a.example', undefined]] as const) {
      const r = await post(signIn(msg('http://localhost:3000')), { Originator: originator }, token);
      expect(r.status).toBe(400);
      expect(String(r.body.message)).toMatch(/no origin/);
    }
    expect(calls).toEqual([]);
    expect((await post(signIn(msg(A)), { Originator: A })).status).toBe(200);
  });

  it('refuses any Origin line that is not exactly the requesting origin', async () => {
    const { post, calls } = await setup();
    const texts = [
      msg(A, `Origin: ${B} (main site)`),
      msg(A, `Origin: ${B}, ${A}`),
      msg(A, `Origin : ${B}`),
      msg(A, 'Origin:'),
      msg(A).replace(`Origin: ${A}`, 'Origin: https://b.example@a.example'),
      msg(A).replace(`Origin: ${A}`, `Origin: ${A}/for/${B}`),
      msg(A).replace(`Origin: ${A}`, `Origin:\n${A}`),
      msg(A).replace(`Origin: ${A}`, 'Origin: http://a.example'),
    ];
    for (const t of texts) expect((await post(signIn(t), { Origin: A })).status, t).toBe(400);
    expect(calls).toEqual([]);
    expect(signInBindingRefusal({ data: bytes(msg(A).replace(/\n/g, '\r\n').replace(`Origin: ${A}`, `Origin: ${A}/`)) }, A)).toBeNull();
  });

  it('reads a text full of blank lines quickly', () => {
    const t = Date.now();
    expect(signInBindingRefusal({ data: bytes('\n'.repeat(60_000) + 'x') }, A)).toMatch(/does not name/);
    expect(Date.now() - t).toBeLessThan(500);
  });

  it('the wallet itself rejects a protocolID that is not a plain pair, so the name check cannot be dodged', async () => {
    const { post } = await setup();
    const r = await post({ ...signIn(msg(B)), protocolID: { 0: 2, 1: 'bwallet sign in' } }, { Origin: A });
    expect(r.status).toBe(400);
    expect(r.body.signature).toBeUndefined();
  });

  it('one allowed site gets a login signature only for a server key the owner listed', async () => {
    const mine = PrivateKey.fromRandom().toPublicKey().toString();
    const other = PrivateKey.fromRandom().toPublicKey().toString();
    const auth = (counterparty?: string) => ({ protocolID: [2, 'auth message signature'], keyID: 'nonce peer', counterparty, data: [1, 2] });
    const none = await setup(['a.example']);
    expect((await none.post(auth(other), { Origin: A })).status).toBe(400);
    const one = await setup(['a.example'], { loginKeys: [mine] });
    // a.example names another server, or nobody (publicly verifiable): refused before the wallet.
    for (const c of [other, 'anyone', 'self', undefined]) expect((await one.post(auth(c), { Origin: A })).status, String(c)).toBe(400);
    expect((await one.post({ protocolID: [2, 'server hmac'], keyID: 'abc', counterparty: other, data: [1] }, { Origin: A }, undefined, 'createHmac')).status).toBe(400);
    expect(one.calls).toEqual([]);
    expect((await one.post(auth(mine), { Origin: A })).status).toBe(200);
    // The client's own nonce is an HMAC to ourselves: needed by every login, usable by no other server.
    expect((await one.post({ protocolID: [2, 'server hmac'], keyID: 'abc', data: [1] }, { Origin: A }, undefined, 'createHmac')).status).toBe(200);
    await expect(setup(['a.example'], { loginKeys: ['nonsense'] })).rejects.toThrow(/identity key/);
  });

  it('a plain-http site cannot share an https site\'s pairing slot', async () => {
    const { url, post, calls } = await setup();
    expect((await post(signIn(msg('http://a.example')), { Origin: 'http://a.example' })).status).toBe(403);
    const pair = await fetch(`${url}/pair`, { method: 'POST', headers: { Origin: 'http://a.example' } });
    expect(pair.status).toBe(403);
    expect(calls).toEqual([]);
    expect(insecureOrigin('http://localhost:3000')).toBe(false);
    expect(insecureOrigin('http://127.0.0.1:3000')).toBe(false);
    expect(insecureOrigin('http://localhost.evil.example')).toBe(true);
  });
});

describe("the sign-on hub's protocol is the hub's alone", () => {
  const hubLine = 'Sign in to id.bwalletx.com · challenge abcdefgh12 · 2026-12-04T12:00:00.000Z';
  const hubSign = (text: string, name = 'bwalletx id sign in') => ({ protocolID: [2, name], keyID: 'abcdefgh12', counterparty: 'anyone', data: bytes(text) });

  it('site A asking for the hub protocol is refused, before the wallet is asked', async () => {
    const { post, calls } = await setup();
    for (const name of ['bwalletx id sign in', ' Bwalletx ID Sign In ']) {
      const r = await post(hubSign(hubLine, name), { Origin: A });
      expect(r.status).toBe(400);
      expect(String(r.body.message)).toMatch(/belongs to https:\/\/id\.bwalletx\.com only/);
    }
    // Every method under that protocol, not only signatures (a key read would let A build its own proof later).
    expect((await post({ protocolID: [2, 'bwalletx id sign in'], keyID: 'abcdefgh12', counterparty: 'anyone' }, { Origin: A }, undefined, 'getPublicKey')).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('from the hub itself: only the exact hub line, as text', () => {
    expect(hubProtocolRefusal('createSignature', hubSign(hubLine), HUB_ORIGIN)).toBeNull();
    expect(hubProtocolRefusal('getPublicKey', { protocolID: [2, 'bwalletx id sign in'] }, HUB_ORIGIN)).toBeNull();
    for (const t of [
      hubLine.replace('id.bwalletx.com', 'evil.example'),
      `${hubLine}\nPay`,
      'Sign in to id.bwalletx.com - challenge abcdefgh12 - 2026-12-04T12:00:00Z',
      msg(HUB_ORIGIN),
    ])
      expect(hubProtocolRefusal('createSignature', hubSign(t), HUB_ORIGIN), t).toMatch(/does not name/);
    expect(hubProtocolRefusal('createSignature', { ...hubSign(hubLine), hashToDirectlySign: [1] }, HUB_ORIGIN)).toMatch(/sign its text/);
    expect(hubProtocolRefusal('createHmac', hubSign(hubLine), HUB_ORIGIN)).toMatch(/sign its text/);
    // Look-alike origins are not the hub.
    for (const o of ['http://id.bwalletx.com', 'https://id.bwalletx.com.evil.example', 'https://bwalletx.com', A])
      expect(hubProtocolRefusal('createSignature', hubSign(hubLine), o), o).toMatch(/belongs to/);
    // Other protocols are untouched.
    expect(hubProtocolRefusal('createSignature', signIn(msg(A)), A)).toBeNull();
  });
});
