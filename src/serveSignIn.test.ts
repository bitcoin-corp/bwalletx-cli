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
const { serve, signInBindingRefusal, loginText, insecureOrigin, hubProtocolRefusal, HUB_ORIGIN } = await import('./brc100');
const { issueToken } = await import('./servePairing');

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanups.splice(0)) await f();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const A = 'https://a.example';
const B = 'https://b.example';
const bytes = (s: string) => Array.from(Buffer.from(s, 'utf8'));
const EXP = new Date(Date.now() + 120_000).toISOString();
const msg = (origin: string, ...extra: string[]) => [loginText(origin, 'abcdefgh12', EXP), ...extra].join('\n');
const signIn = (text: string) => ({ protocolID: [2, 'bwallet sign in'], keyID: 'abcdefgh12', counterparty: 'anyone', data: bytes(text) });

/** bit-sign src/lib/b-service-rules.ts linkMessage. */
const linkMsg = (origin: string, label?: string) =>
  [
    'Link Shop to your bWalletX',
    ...(label ? [`Shop account: ${label}`] : []),
    '',
    'Shop may take its fees from your balance: at most $1 a charge and $20 a day.',
    'You can unlink it at any time.',
    '',
    'Service: shop',
    `Origin: ${origin}`,
    `Identity: 02${'ab'.repeat(32)}`,
    'Nonce: abcdefgh12',
    `Expires: ${EXP}`,
  ].join('\n');
const service = (text: string) => ({ ...signIn(text), protocolID: [2, 'bwallet service link'] });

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

  it('no Origin header, no sign-in: Originator is only the caller\'s word', async () => {
    const { post, calls, tokenLocal } = await setup();
    // Bare hosts carry no scheme: "localhost:3000" parses as a URL with the opaque origin "null".
    for (const [originator, token] of [['localhost:3000', tokenLocal], ['a.example', undefined]] as const) {
      const r = await post(signIn(msg('http://localhost:3000')), { Originator: originator }, token);
      expect(r.status).toBe(400);
      expect(String(r.body.message)).toMatch(/needs the Origin header/);
    }
    expect((await post(signIn(msg(A)), { Originator: A })).status).toBe(400);
    expect((await post(service(linkMsg(A)), { Originator: A })).status).toBe(400);
    expect(calls).toEqual([]);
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
  });

  it('signs only the whole known text, byte for byte, for exactly the asking origin', async () => {
    const { post, calls } = await setup();
    const texts = [
      msg(A, 'Pay 1 BSV'),
      `${msg(A)}\n`,
      ` ${msg(A)}`,
      `\ufeff${msg(A)}`,
      msg(A).replace(/\n/g, '\r\n'),
      msg(A).replace('It does not spend anything.', ''),
      msg(A).replace(`Origin: ${A}`, `Origin: ${A}/`),
      msg(A).replace(`Origin: ${A}`, 'Origin: https://A.example'),
      msg(A).replace(`Origin: ${A}`, `Origin: ${A}:443`),
      msg(A).replace('to a.example', 'to b.example'),
      msg(A).replace('Nonce: abcdefgh12', 'Nonce: abcdefgh13'),
      msg(A).replace(EXP, new Date(Date.now() - 1000).toISOString()),
      msg(A).replace(EXP, new Date(Date.now() + 86_400_000).toISOString()),
    ];
    for (const t of texts) expect((await post(signIn(t), { Origin: A })).status, JSON.stringify(t)).toBe(400);
    expect((await post({ ...signIn(msg(A)), counterparty: 'self' }, { Origin: A })).status).toBe(400);
    expect((await post({ ...signIn(msg(A)), hashToDirectlySign: [1] }, { Origin: A })).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('look-alike origins, other schemes and ports, and the names of this machine never stand in for each other', () => {
    const near = [
      A,
      'https://a.example.evil.example',
      'https://evil.example',
      'https://xn--a-0ga.example',
      'http://a.example',
      'https://a.example:8443',
      'https://a.example.',
      'https://www.a.example',
      'http://localhost:3000',
      'http://127.0.0.1:3000',
      'http://[::1]:3000',
      'https://localhost:3000',
      'http://localhost:3001',
    ];
    for (const page of near)
      for (const named of near) expect(signInBindingRefusal(signIn(msg(named)), page) === null, `${named} asked by ${page}`).toBe(named === page);
  });

  it('a service link: the whole known text, for exactly the asking origin', async () => {
    const { post, calls } = await setup();
    expect((await post(service(linkMsg(A)), { Origin: A })).status).toBe(200);
    expect((await post(service(linkMsg(A, 'My shop')), { Origin: A })).status).toBe(200);
    calls.length = 0;
    const bad = [
      linkMsg(B),
      linkMsg('https://shop.a.example'),
      linkMsg('https://example'),
      `${linkMsg(A)}\nPay`,
      linkMsg(A, `x\nOrigin: ${B}`),
      linkMsg(A).replace('$20 a day', 'anything a day'),
      linkMsg(A).replace('Nonce: abcdefgh12', 'Nonce: abcdefgh13'),
      msg(A),
    ];
    for (const t of bad) expect((await post(service(t), { Origin: A })).status, t).toBe(400);
    expect((await post({ ...service(linkMsg(B)), protocolID: [2, ' Bwallet Service Link '] }, { Origin: A })).status).toBe(400);
    expect((await post(signIn(linkMsg(A)), { Origin: A })).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('reads a text full of blank lines quickly', () => {
    const t = Date.now();
    const access = (text: string) => ({ ...signIn(text), protocolID: [2, 'bwalletx access'] });
    expect(signInBindingRefusal(access('\n'.repeat(60_000) + 'x'), A)).toMatch(/does not name/);
    expect(signInBindingRefusal(signIn('\n'.repeat(60_000) + 'x'), A)).toMatch(/could not be read/);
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
