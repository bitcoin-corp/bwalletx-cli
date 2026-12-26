/** A mint the phone never answered is not asked for a second time until the owner says how the first one ended. */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { progressPathFor, readProgress, runMint, unansweredOf, type CollectionChoice, type RunOpts } from './mint';
import { PhoneSession } from './paired';
import { settleSpend } from './spend';
import { spentToday } from './strategy';
import { readLog, writeConfig } from './store';

const TXID = 'ab'.repeat(32);
let dir: string;
let asked: string[];
let answer: (name: string) => unknown;
const opts = (o: Partial<RunOpts> = {}): RunOpts => ({ account: 't', collection: { kind: 'none' }, out: () => {}, ...o });
const items = (...t: string[]) => t.map((title) => ({ title, file: join(dir, `${title}.txt`) }));
const progressPath = () => progressPathFor(join(dir, 'm.json'));
const lost = () => {
  throw new Error('No answer from your phone');
};

beforeEach(() => {
  dir = process.env.BWALLETX_HOME = mkdtempSync(join(tmpdir(), 'bwx-again-'));
  for (const t of ['A', 'B']) writeFileSync(join(dir, `${t}.txt`), `file ${t}`);
  writeConfig({ accounts: { t: { name: 't', kind: 'paired', identityAddress: '1', payAddress: '', ordAddress: '', dailyCapUsd: 10, stopped: false, importedAt: 1 } }, defaultAccount: 't' });
  asked = [];
  answer = () => ({ txid: TXID, outpoint: `${TXID}_0`, origin: '', sats: 5, usd: 0.01, mint: { itemsLeft: 8, usdLeft: 8 } });
  vi.spyOn(PhoneSession, 'open').mockResolvedValue({
    close: () => undefined,
    call: async (action: string, p: { name: string }) => {
      if (action === 'info') return { scopes: ['mint'], mint: { itemsLeft: 9, usdLeft: 9 } };
      if (action === 'mint_quote') return { satsPerKb: 100, bsvUsd: 50 };
      asked.push(p.name);
      return answer(p.name);
    },
  } as never);
});
afterEach(() => vi.restoreAllMocks());

describe.each([['a manifest', true], ['single files', false]])('%s', (_n, manifest) => {
  const run = (o: Partial<RunOpts> = {}) => runMint(items('A', 'B'), opts({ ...(manifest && { progressPath: progressPath() }), ...o }));

  test('no answer, then a rerun: it stops and asks, and the phone is not asked again', async () => {
    answer = lost;
    await expect(run()).rejects.toThrow('No answer');
    answer = () => ({ txid: TXID, outpoint: `${TXID}_0`, origin: '', sats: 5, usd: 0.01, mint: { itemsLeft: 8, usdLeft: 8 } });
    await expect(run()).rejects.toThrow(/never answered about "A".*--already-minted.*--not-minted/);
    expect(asked).toEqual(['A']);
  });

  test('--already-minted skips it and mints the rest; --not-minted mints it', async () => {
    answer = (n) => (n === 'A' ? lost() : { txid: TXID, outpoint: `${TXID}_0`, origin: '', sats: 5, usd: 0.01, mint: { itemsLeft: 8, usdLeft: 8 } });
    await expect(run()).rejects.toThrow('No answer');
    const r = await run({ unanswered: 'minted' });
    expect(r.skipped).toEqual(['A']);
    expect(asked).toEqual(['A', 'B']);
    expect(readLog('t').find((e) => e.action === 'mint')!.state).toBe('sent');
    if (manifest) expect(Object.keys(readProgress(progressPath()).minted)).toEqual(['A', 'B']);
  });

  test('--not-minted mints it, and the next run is not stopped', async () => {
    const ok = answer;
    answer = lost;
    await expect(run()).rejects.toThrow('No answer');
    answer = ok;
    expect((await run({ unanswered: 'not-minted' })).minted.map((m) => m.title)).toEqual(['A', 'B']);
    await run();
    expect(asked).toEqual(manifest ? ['A', 'A', 'B'] : ['A', 'A', 'B', 'A', 'B']); // no progress file: minted again, as asked
  });

  test('a plain refusal, or one the owner took off the limits, is simply minted on the next run', async () => {
    const ok = answer;
    answer = () => {
      throw Object.assign(new Error('Over budget'), { code: 'BUDGET' });
    };
    await expect(run()).rejects.toThrow('Over budget');
    expect(spentToday(readLog('t'))).toBe(0);
    answer = lost;
    await expect(run()).rejects.toThrow('No answer');
    settleSpend('t', readLog('t').at(-1)!.spend!, 'not-sent');
    answer = ok;
    expect((await run()).minted).toHaveLength(2);
  });
});

test('killed right after asking, with the log gone: the progress file alone still stops it', async () => {
  answer = lost;
  await expect(runMint(items('A'), opts({ progressPath: progressPath() }))).rejects.toThrow('No answer');
  process.env.BWALLETX_HOME = mkdtempSync(join(tmpdir(), 'bwx-again-'));
  writeConfig({ accounts: { t: { name: 't', kind: 'paired', identityAddress: '1', payAddress: '', ordAddress: '', dailyCapUsd: 10, stopped: false, importedAt: 1 } } });
  await expect(runMint(items('A'), opts({ progressPath: progressPath() }))).rejects.toThrow(/never answered/);
  expect(asked).toEqual(['A']);
});

test('the item that creates the collection: its id is needed before it can be skipped', async () => {
  const collection: CollectionChoice = { kind: 'new', name: 'C' };
  answer = () => {
    throw Object.assign(new Error('Stopped'), { code: 'STOPPED' }); // between the collection and the item
  };
  await expect(runMint(items('A', 'B'), opts({ progressPath: progressPath(), collection }))).rejects.toThrow('Stopped');
  await expect(runMint(items('A', 'B'), opts({ progressPath: progressPath(), collection, unanswered: 'minted' }))).rejects.toThrow(/--collection-id/);
  answer = () => ({ txid: TXID, outpoint: `${TXID}_0`, origin: '', sats: 5, usd: 0.01, mint: { itemsLeft: 8, usdLeft: 8 } });
  const r = await runMint(items('A', 'B'), opts({ progressPath: progressPath(), collection: { kind: 'existing', id: `${TXID}_0` }, unanswered: 'minted' }));
  expect(r.minted.map((m) => m.title)).toEqual(['B']);
  expect(asked).toEqual(['A', 'B']);
});

test('the two answers exclude each other', () => {
  expect(() => unansweredOf({ alreadyMinted: true, notMinted: true })).toThrow(/not both/);
});
