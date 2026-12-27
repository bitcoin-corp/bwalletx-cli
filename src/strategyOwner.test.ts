/** Taking a live strategy away (unload, or a paper one over it) loosens the rules the owner approved: owner PIN only. */
import { beforeEach, describe, expect, test } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as act from './actions';
import { gateAction } from './gate';
import * as og from './ownerGate';
import { exampleStrategy } from './strategy';
import { getLoaded, setAllStopped, writeConfig } from './store';

const PIN = 'correct horse battery';
const env = (answers: string[]): og.OwnerEnv => ({
  stdinTTY: true, stdoutTTY: true, underMcp: false, agentShell: null, prompt: async () => answers.shift() ?? '', confirm: async () => true, say: () => undefined, scrypt: { N: 1024, r: 8, p: 1 },
});
const owner = () => og.requireOwner('change the strategy', env([PIN]));
const send = (usd = 1) => gateAction('t', { kind: 'send', token: 'BSV', usd, to: '1X' });
let file: string;
let dir: string;

beforeEach(async () => {
  dir = process.env.BWALLETX_HOME = mkdtempSync(join(tmpdir(), 'bwx-strat-'));
  writeConfig({ accounts: { t: { name: 't', identityAddress: '1Id', payAddress: '1Pay', ordAddress: '1Ord', dailyCapUsd: 100, stopped: false, importedAt: 1 } }, defaultAccount: 't' });
  file = join(dir, 's.json');
  // The owner's rules: no sends at all.
  writeFileSync(file, JSON.stringify({ ...exampleStrategy('ABC'), rules: { tokens: ['ABC'], actions: ['buy'], maxPerTradeUsd: 1 } }));
  const s = await og.setupOwner(env([PIN, PIN]));
  await act.strategyLoad(file, 't', true, undefined, s);
  og.approveLiveStrategy(s, 't', env([]));
});

describe('a live strategy', () => {
  test("can't be unloaded, or replaced by a paper one, without the owner", async () => {
    expect(send().ok).toBe(false);
    expect(() => act.strategyUnload('t')).toThrow(/owner PIN/);
    await expect(act.strategyLoad(file, 't', false)).rejects.toThrow(/owner PIN/);
    expect(getLoaded('t')?.mode).toBe('live');
    expect(act.strategyNeedsOwner('t')).toBe(true);
  });

  test('removing or breaking its file by hand does not lift its rules', async () => {
    rmSync(join(dir, 'strategies', 't.json'));
    const r = send();
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toMatch(/strategy unload/);
    expect(() => act.strategyUnload('t')).toThrow(/owner PIN/);
    await expect(act.strategyLoad(file, 't', false)).rejects.toThrow(/owner PIN/);
  });

  test('a stop does not make it unloadable either', () => {
    setAllStopped(true);
    rmSync(join(dir, 'strategies', 't.json'));
    expect(() => act.strategyUnload('t')).toThrow(/owner PIN/);
  });

  test('with the owner it unloads, and spends pass again', async () => {
    expect(act.strategyUnload('t', await owner())).toBe(true);
    expect(getLoaded('t')).toBeNull();
    expect(send().ok).toBe(true);
    expect(act.strategyNeedsOwner('t')).toBe(false);
  });

  test('with the owner a paper one replaces it; the paper one then comes and goes freely', async () => {
    await act.strategyLoad(file, 't', false, undefined, await owner());
    expect(getLoaded('t')?.mode).toBe('paper');
    await act.strategyLoad(file, 't', false);
    expect(act.strategyUnload('t')).toBe(true);
    expect(act.strategyUnload('t')).toBe(false);
    expect(send().ok).toBe(true);
  });

  test("a paper strategy file that can't be read any more can still be unloaded", async () => {
    await act.strategyLoad(file, 't', false, undefined, await owner());
    writeFileSync(join(dir, 'strategies', 't.json'), '{"strategy":');
    expect(() => send()).toThrow(/unload it/);
    expect(act.strategyUnload('t')).toBe(true);
    expect(send().ok).toBe(true);
  });

  test('one that was live needs the owner for that too', async () => {
    writeFileSync(join(dir, 'strategies', 't.json'), '{"strategy":');
    expect(() => act.strategyUnload('t')).toThrow(/owner PIN/);
    expect(act.strategyUnload('t', await owner())).toBe(true);
    expect(send().ok).toBe(true);
  });
});
