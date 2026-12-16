/**
 * STOP that can't be read (EACCES on stat) must read as stopped. existsSync swallowed such errors and said "not
 * there", so an unreadable STOP let spends through. node:fs is mocked only for the STOP path, only while `deny` is on.
 */
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';

const state = vi.hoisted(() => ({ deny: false }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const statSync = ((p: Parameters<typeof fs.statSync>[0], ...rest: unknown[]) => {
    if (state.deny && /[\\/]STOP$/.test(String(p))) throw Object.assign(new Error(`EACCES: permission denied, stat '${String(p)}'`), { code: 'EACCES' });
    return (fs.statSync as (...a: unknown[]) => unknown)(p, ...rest);
  }) as typeof fs.statSync;
  return { ...fs, default: { ...fs, statSync }, statSync };
});

const { mkdtempSync, rmSync } = await import('node:fs');
const { tmpdir } = await import('node:os');
const { join } = await import('node:path');
const { PrivateKey } = await import('@bsv/sdk');

const dir = mkdtempSync(join(tmpdir(), 'bwx-stop-eacces-'));
process.env.BWALLETX_HOME = dir;
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const { allStopped, readLog, writeConfig } = await import('./store');
const { preBroadcastCheck } = await import('./gate');
const { withdrawFrom } = await import('./brc100Actions');

describe('STOP unreadable (EACCES)', () => {
  beforeEach(() => {
    state.deny = false;
    writeConfig({ accounts: { t: { name: 't', identityAddress: '1Id', payAddress: '1Pay', ordAddress: '1Ord', dailyCapUsd: null, stopped: false, importedAt: Date.now() - 1e7 } }, defaultAccount: 't' });
  });

  test('reads as stopped', () => {
    expect(allStopped()).toBe(false);
    state.deny = true;
    expect(allStopped()).toBe(true);
  });

  test('a spend is refused at the gate and never signed', async () => {
    state.deny = true;
    const createAction = vi.fn(async () => ({ txid: 'ab'.repeat(32) }));
    const w = { wallet: { createAction } as never, sendWaiting: vi.fn(async () => undefined) };
    await expect(withdrawFrom('t', w, { amount: 1, address: PrivateKey.fromRandom().toAddress(), have: 10_000_000, rate: 50 })).rejects.toThrow(/Refused: All agents are stopped/);
    expect(createAction).not.toHaveBeenCalled();
  });

  test('the last check before a broadcast refuses too, and logs stop-effective', () => {
    state.deny = true;
    expect(() => preBroadcastCheck('t', 1, 'send to x')).toThrow(/Stopped before sending: .*all agents are stopped/);
    expect(readLog('t').at(-1)).toMatchObject({ action: 'stop-effective', rule: 'stop' });
  });
});
