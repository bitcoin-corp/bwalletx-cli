/**
 * Directory-only tokens ($SCAMMERS: Holder Terms 8.3, RB 4 and 8 Dec 2026): `price`, `buy`, `list`, `buy-listing`
 * (CLI and MCP) and `agent run` refuse them before any price, listing or wallet is read; `balance` and `listings`
 * show no price for them; `send` and other tokens are untouched. The market module is mocked, so nothing here
 * reaches the network, and every refusal is checked to happen before a market read.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BSV21, OrdLockV2 } from '@1sat/templates';
import { BSV21_BASKET, buildBsv21CustomInstructions } from '@1sat/actions';
import { LockingScript, PrivateKey, Transaction, type WalletOutput } from '@bsv/sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const m = vi.hoisted(() => ({
  bsvUsd: vi.fn(async () => 50),
  bsvBalanceSats: vi.fn(async () => 1e8),
  tokenBalances: vi.fn(async () => [] as { id: string; sym: string | null; dec: number; amount: number }[]),
  tokenPrice: vi.fn(async (id: string) => ({ id, sym: 'X', floorSatsPerToken: 10, floorUsdPerToken: 0.5, bsvUsd: 50, listings: 1 })),
  listings: vi.fn(async () => ({ info: { id: '', sym: null, dec: 0 }, listings: [] })),
}));
vi.mock('./market', async (orig) => ({ ...(await orig<typeof import('./market')>()), ...m }));

const dir = mkdtempSync(join(tmpdir(), 'bwx-directory-only-'));
process.env.BWALLETX_HOME = dir;
const D = await import('./directoryOnly');
const act = await import('./actions');
const { agentTick } = await import('./agent');
const { buildPurchase } = await import('./buy');
const sell = await import('./sell');
const { writeConfig, setLoaded } = await import('./store');
const { parseStrategy } = await import('./strategy');
const { createMcpServer } = await import('./mcp');

const S = D.SCAMMERS_ID;
const SPELLINGS = [S, S.toUpperCase(), S.replace('_', '.'), ` ${S.replace('_', '.').toUpperCase()} `, `bsv21:${S}`];
const OTHER = `${'ab'.repeat(32)}_0`;
const addr = () => PrivateKey.fromRandom().toAddress();
const marketReads = () => Object.values(m).reduce((n, f) => n + f.mock.calls.length, 0);

let client: Client;
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
  return { ...(JSON.parse(r.content[0].text) as Record<string, unknown>), isError: !!r.isError };
};

beforeAll(async () => {
  writeConfig({
    accounts: { t: { name: 't', kind: 'key', identityAddress: '1Id', payAddress: '1Pay', ordAddress: '1Ord', dailyCapUsd: 10, stopped: false, importedAt: Date.now() - 1e7 } },
    defaultAccount: 't',
  });
  const server = createMcpServer('test');
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'test', version: '1' });
  await Promise.all([server.connect(b), client.connect(a)]);
});
afterEach(() => {
  vi.clearAllMocks();
  sell.setSellDeps(null);
});
afterAll(async () => {
  await client?.close();
  delete process.env.BWALLETX_UNDER_MCP;
  rmSync(dir, { recursive: true, force: true });
});

describe('the list (directoryOnly.ts)', () => {
  test('$SCAMMERS in any spelling of txid.vout and case; nothing else', () => {
    for (const s of SPELLINGS) expect(D.isDirectoryOnly(s)).toBe(true);
    expect(D.normDirectoryId(S.replace('_', '.').toUpperCase())).toBe(S);
    for (const s of [OTHER, S.slice(0, -1) + '1', 'SCAMMERS', '', null, 42]) expect(D.isDirectoryOnly(s)).toBe(false);
    expect([...D.DIRECTORY_ONLY_IDS]).toEqual([S]);
  });
  test('tickers', () => {
    for (const t of ['SCAMMERS', '$scammers', ' Scammers ']) expect(D.isDirectoryOnlyTicker(t)).toBe(true);
    for (const t of ['SCAM', 'BSV', '', undefined]) expect(D.isDirectoryOnlyTicker(t)).toBe(false);
  });
  test("the app's wording", () => {
    expect(D.DIRECTORY_ONLY_REFUSAL).toBe('This token is not offered in this app, or to the public.');
    expect(D.DIRECTORY_LINE).toBe('Issued by The Bitcoin Corporation Ltd. Not sold or priced by the issuer.');
    expect(D.NOT_PRICED_LABEL).toBe('Not priced');
    expect(D.notOffered()).toEqual({ ok: false, code: 'NOT_OFFERED', text: D.DIRECTORY_ONLY_REFUSAL });
    expect(() => D.assertNotDirectoryOnly(S)).toThrow(D.NotOfferedError);
    expect(() => D.assertNotDirectoryOnly(OTHER)).not.toThrow();
  });
});

describe('MCP tools refuse with NOT_OFFERED before reading anything', () => {
  test('price', async () => {
    for (const tokenId of SPELLINGS) expect(await call('price', { tokenId })).toMatchObject({ ok: false, code: 'NOT_OFFERED', text: D.DIRECTORY_ONLY_REFUSAL });
    expect(marketReads()).toBe(0);
  });
  test('buy (paper or live; refused before the per-call limit and the passphrase check)', async () => {
    for (const tokenId of SPELLINGS) expect(await call('buy', { tokenId, maxUsd: 1 })).toMatchObject({ ok: false, code: 'NOT_OFFERED', text: D.DIRECTORY_ONLY_REFUSAL });
    expect(await call('buy', { tokenId: S, maxUsd: 100 })).toMatchObject({ code: 'NOT_OFFERED' });
    expect(marketReads()).toBe(0);
  });
  test('another token still reaches the market', async () => {
    expect(await call('price', { tokenId: OTHER })).toMatchObject({ floorUsdPerToken: 0.5 });
    expect(m.tokenPrice).toHaveBeenCalledWith(OTHER);
  });
});

describe('actions, buy.ts and agent run', () => {
  test('act.price throws the refusal; act.buy returns it (dry run too)', async () => {
    expect(() => act.price(S)).toThrow(D.DIRECTORY_ONLY_REFUSAL);
    expect(await act.buy(S.replace('_', '.'), 1, 't')).toEqual(D.notOffered());
    expect(await act.buy(S, 1, 't', Date.now(), { dryRun: true })).toEqual(D.notOffered());
    expect(marketReads()).toBe(0);
  });
  test('buildPurchase refuses a directory-only token before decoding anything', async () => {
    await expect(buildPurchase({ listingTx: new Transaction(), listingVout: 0, tokenId: S, buyerOrdAddress: addr(), payWif: PrivateKey.fromRandom().toWif(), funding: [] })).rejects.toThrow(D.DIRECTORY_ONLY_REFUSAL);
  });
  test('balance: $SCAMMERS shows its amount, no price or USD value, and is never priced', async () => {
    m.tokenBalances.mockResolvedValueOnce([
      { id: S, sym: 'SCAMMERS', dec: 0, amount: 1000 },
      { id: OTHER, sym: 'X', dec: 0, amount: 10 },
    ]);
    const b = await act.balance('t');
    expect(b.tokens[0]).toMatchObject({ id: S, amount: 1000, priceUsd: null, valueUsd: null, note: D.DIRECTORY_LINE });
    expect(b.tokens[1]).toMatchObject({ id: OTHER, priceUsd: 0.5, valueUsd: 5 });
    expect(b.totalUsd).toBe(50 + 5);
    expect(m.tokenPrice).not.toHaveBeenCalledWith(S);
  });
  test('agent run skips $SCAMMERS without pricing it', async () => {
    const r = parseStrategy({ format: 'bwalletx.strategy/1', name: 'n', version: '1', goals: 'g', rules: { tokens: [S], actions: ['buy'], buyBelowUsd: 1, maxPerTradeUsd: 1 } });
    if (!r.ok) throw new Error(r.errors.join());
    setLoaded('t', { strategy: r.strategy, mode: 'paper', loadedAt: Date.now() });
    const lines = await agentTick('t');
    expect(lines.map((l) => l.text)).toEqual([`${S.slice(0, 8)}: ${D.DIRECTORY_ONLY_REFUSAL}`]);
    expect(marketReads()).toBe(0);
    setLoaded('t', null);
  });
});

describe('sell.ts: list, buy-listing, listings', () => {
  const tokenOut = (outpoint: string, id: string) =>
    ({ outpoint, satoshis: 1, spendable: true, tags: [`bsv21:${id}`, 'id:tok1'], customInstructions: buildBsv21CustomInstructions({ token: { id, amt: '5000', sym: 'SCAMMERS', dec: 0 } }) }) as WalletOutput;
  const deps = (over: Partial<sell.SellDeps> = {}) => {
    const rate = vi.fn(async () => 50);
    const gate = vi.fn(() => ({ ok: true as const, paper: false }));
    const close = vi.fn(async () => undefined);
    const listOutputs = vi.fn(async (a: { basket: string }) => {
      const outs = a.basket === BSV21_BASKET ? [tokenOut(`${'cd'.repeat(32)}.1`, S)] : [];
      return { totalOutputs: outs.length, outputs: outs };
    });
    sell.setSellDeps({
      open: async () => ({ name: 'agent', ctx: { wallet: { listOutputs } as never, chain: 'main', isBaseWallet: true }, sendWaiting: async () => undefined, close }),
      rate,
      gate,
      unspent: async () => true,
      overlayFee: vi.fn(async () => null),
      stopped: () => false,
      log: vi.fn(),
      records: { load: () => [], save: vi.fn() },
      ...over,
    });
    return { rate, gate, close };
  };

  test('the listing script builder refuses $SCAMMERS', () => {
    expect(() => sell.buildListingScript(S, 1n, addr(), addr(), 100)).toThrow(D.DIRECTORY_ONLY_REFUSAL);
    expect(() => sell.buildListingScript(OTHER, 1n, addr(), addr(), 100)).not.toThrow();
  });

  test('list: a $SCAMMERS output is refused before any price is read or the gate runs', async () => {
    const d = deps();
    for (const dryRun of [true, false]) expect(await sell.listForSale({ outpoint: `${'cd'.repeat(32)}_1`, priceSats: 1000, dryRun })).toEqual(D.notOffered());
    expect(d.rate).not.toHaveBeenCalled();
    expect(d.gate).not.toHaveBeenCalled();
    expect(d.close).toHaveBeenCalled();
  });

  test('buy-listing: a $SCAMMERS listing is refused before fees, price or the wallet', async () => {
    const tx = new Transaction();
    const lock = OrdLockV2.lock(addr(), addr(), 10_000);
    tx.addOutput({ lockingScript: BSV21.transfer(S, 42n).lock(new LockingScript(lock.chunks)), satoshis: 1 });
    const open = vi.fn();
    const overlayFee = vi.fn(async () => null);
    const d = deps({ fetchTx: async () => tx, open, overlayFee });
    expect(await sell.buyListing({ outpoint: `${'cd'.repeat(32)}_0` })).toEqual(D.notOffered());
    expect(await sell.buyListing({ outpoint: `${'cd'.repeat(32)}_0`, dryRun: true })).toEqual(D.notOffered());
    expect(d.rate).not.toHaveBeenCalled();
    expect(overlayFee).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  test('listings: an old $SCAMMERS listing still shows (to unlist it) with no price', async () => {
    const rec = { outpoint: `${'ee'.repeat(32)}_0`, tokenId: S, amount: '10', priceSats: 500, keyID: 'k', sym: 'SCAMMERS', createdAt: 1 };
    const other = { ...rec, outpoint: `${'ef'.repeat(32)}_0`, tokenId: OTHER, sym: 'X' };
    deps({ records: { load: () => [rec, other], save: vi.fn() } });
    const r = await sell.myListings();
    expect(r.listings).toEqual([
      expect.objectContaining({ outpoint: rec.outpoint, priceSats: null, priceUsd: null, status: 'live' }),
      expect.objectContaining({ outpoint: other.outpoint, priceSats: 500, priceUsd: (500 / 1e8) * 50 }),
    ]);
  });
});
