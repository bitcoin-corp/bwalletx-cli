/** Whose key work records are sealed to is the owner's choice: changing it takes the owner PIN. */
import { beforeEach, expect, test } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrivateKey } from '@bsv/sdk';
import * as og from '../ownerGate';
import { recordKeyNeedsOwner, recordOn } from './actions';
import { readRecordConfig, setPaused } from './store';

const key = () => PrivateKey.fromRandom().toPublicKey().toString();
const env = (answers: string[]): og.OwnerEnv => ({
  stdinTTY: true, stdoutTTY: true, underMcp: false, agentShell: null, prompt: async () => answers.shift() ?? '', confirm: async () => true, say: () => undefined, scrypt: { N: 1024, r: 8, p: 1 },
});
const PIN = 'correct horse battery';
beforeEach(() => void (process.env.BWALLETX_HOME = mkdtempSync(join(tmpdir(), 'bwx-rec-owner-'))));

test('the first key is set as before; another key needs the owner; the same key again does not', async () => {
  const mine = key();
  recordOn({ to: mine, plugin: true });
  const other = key();
  expect(() => recordOn({ to: other, plugin: true })).toThrow(/owner PIN/);
  expect(readRecordConfig()?.owner).toBe(mine);
  setPaused(true);
  recordOn({ to: mine.toUpperCase().toLowerCase(), plugin: true });
  expect(readRecordConfig()).toMatchObject({ owner: mine, paused: false });
  const s = await og.setupOwner(env([PIN, PIN]));
  recordOn({ to: other, plugin: true }, s);
  expect(readRecordConfig()?.owner).toBe(other);
});

test('once an owner PIN is set, the first key needs it too', async () => {
  await og.setupOwner(env([PIN, PIN]));
  const o = { to: key(), plugin: true };
  expect(recordKeyNeedsOwner(o)).toBe(true);
  expect(() => recordOn(o)).toThrow(/owner PIN/);
  expect(readRecordConfig()).toBeNull();
  recordOn(o, await og.requireOwner('set the key', env([PIN])));
  expect(readRecordConfig()?.owner).toBe(o.to);
  expect(recordKeyNeedsOwner(o)).toBe(false);
});
