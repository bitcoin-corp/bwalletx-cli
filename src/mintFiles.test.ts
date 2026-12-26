/** Over MCP, exactly the file that was checked inside the mint folder is minted: no hard links, no later swap. */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { confineItems, runMint, writeProgress } from './mint';
import * as paired from './paired';
import { writeConfig } from './store';

let inbox: string;
let outside: string;
beforeEach(() => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'bwx-mintfiles-')));
  process.env.BWALLETX_HOME = join(base, 'home');
  inbox = join(base, 'inbox');
  mkdirSync(inbox);
  outside = join(base, 'private.txt');
  writeFileSync(outside, 'private');
  writeConfig({ accounts: { p: { name: 'p', kind: 'paired', identityAddress: '1Id', payAddress: '', ordAddress: '', dailyCapUsd: null, stopped: false, importedAt: 1 } }, defaultAccount: 'p' });
});
afterEach(() => vi.restoreAllMocks());

const phone = (onQuote: () => void) => {
  const sent: string[] = [];
  const call = async (action: string, params: { base64Content?: string; data?: string } = {}) => {
    if (action === 'info') return { scopes: ['mint'], mint: { itemsLeft: 9, usdLeft: 9 } };
    if (action === 'mint_quote') return onQuote(), { satsPerKb: 1, bsvUsd: 50 };
    sent.push(Buffer.from(params.base64Content ?? params.data ?? '', 'base64').toString());
    return { txid: 'a', outpoint: 'a_0', sats: 1, usd: 0.01, mint: { itemsLeft: 8, usdLeft: 8 } };
  };
  vi.spyOn(paired.PhoneSession, 'open').mockResolvedValue({ call, close: () => undefined } as never);
  return sent;
};
const mint = (items: ReturnType<typeof confineItems>) => runMint(items, { account: 'p', collection: { kind: 'none' }, out: () => {} });

test('a hard link to a file elsewhere is refused', () => {
  linkSync(outside, join(inbox, 'a.txt'));
  expect(() => confineItems([{ file: 'a.txt', title: 'a' }], inbox)).toThrow(/link/);
});

test.each([
  ['before the mint starts', false],
  ['while the phone is being asked', true],
])('a file swapped for another %s is not sent', async (_w, late) => {
  const f = join(inbox, 'a.txt');
  writeFileSync(f, 'public');
  const items = confineItems([{ file: 'a.txt', title: 'a' }], inbox);
  const swap = () => (rmSync(f), symlinkSync(outside, f));
  const sent = phone(() => late && swap());
  if (!late) swap();
  await expect(mint(items)).rejects.toThrow(/changed|match/);
  expect(sent).toEqual([]);
});

test('an unchanged file is minted, and a manifest hash that does not match is refused', async () => {
  writeFileSync(join(inbox, 'a.txt'), 'public');
  const sent = phone(() => undefined);
  await mint(confineItems([{ file: 'a.txt', title: 'a' }], inbox));
  expect(sent).toEqual(['public']);
  expect(() => confineItems([{ file: 'a.txt', title: 'a', sha256: 'ab'.repeat(32) }], inbox)).toThrow(/match/);
});

test('saving progress never writes through a link left in the folder', () => {
  const p = join(inbox, 'm.progress.json');
  symlinkSync(outside, `${p}.tmp`);
  writeProgress(p, { format: 'bwalletx.mint-progress/1', minted: {} });
  expect(readFileSync(outside, 'utf8')).toBe('private');
  expect(JSON.parse(readFileSync(p, 'utf8')).minted).toEqual({});
});
