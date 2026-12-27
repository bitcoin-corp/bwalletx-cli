/** The shared test setup (test/setup.ts): temp home for everyone, and touching the real one is caught. */
import { expect, test } from 'vitest';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { home } from './limits';

const taken = () => (globalThis as unknown as { __takeTouched: () => string[] }).__takeTouched();
const real = join(userInfo().homedir, '.bwalletx-test-guard-nothing-here');

test('home is a temp folder', () => {
  expect(home().startsWith(tmpdir())).toBe(true);
  expect(homedir().startsWith(tmpdir())).toBe(true);
  delete process.env.BWALLETX_HOME;
  expect(home().startsWith(tmpdir())).toBe(true); // a test that clears it still gets the temp one
});

test('the real home folder is caught, also when the error is swallowed', async () => {
  expect(() => readFileSync(real)).toThrow(/real home folder/);
  await expect((async () => readFile(real))()).rejects.toThrow(/real home folder/);
  for (const f of [existsSync, statSync]) {
    try {
      f(real);
    } catch {
      /* as code under test might */
    }
  }
  expect(taken()).toHaveLength(4); // reported after each test; taken here so this one passes
});
