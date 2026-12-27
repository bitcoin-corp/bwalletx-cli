import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

let dir = '';
const REPO = resolve('.');
const DIST = join(REPO, 'node_modules', '.cache', 'bwx-lock-test');
/** Takes the lock at the given moment and writes when it is in and out. */
const CHILD = `
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const { withSpendLock } = await import(pathToFileURL(process.env.STORE).href);
while (Date.now() < Number(process.argv[1])) {}
await withSpendLock('race', async () => {
  appendFileSync(process.env.OUT, 'in\\n');
  await new Promise((r) => setTimeout(r, 30));
  appendFileSync(process.env.OUT, 'out\\n');
});
process.exit(0);
`;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'bwx-lock-'));
  process.env.BWALLETX_HOME = dir;
  execFileSync(join(REPO, 'node_modules', '.bin', 'tsc'), ['-p', REPO, '--outDir', DIST, '--declaration', 'false']);
}, 120_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('withSpendLock', () => {
  it('runs spends on one account one at a time', async () => {
    const { withSpendLock } = await import('./store.js');
    let inside = 0;
    let most = 0;
    const job = () =>
      withSpendLock('a1', async () => {
        inside++;
        most = Math.max(most, inside);
        await new Promise((r) => setTimeout(r, 20));
        inside--;
      });
    await Promise.all([job(), job(), job()]);
    expect(most).toBe(1);
  });

  it('releases on error and lets other accounts run', async () => {
    const { withSpendLock } = await import('./store.js');
    await expect(withSpendLock('a2', async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await expect(withSpendLock('a2', async () => 7)).resolves.toBe(7);
  });

  it('waits for a lock held by another process, then gives up; takes over a stale one', async () => {
    const { withSpendLock } = await import('./store.js');
    const held = join(dir, 'locks', 'a3.spend');
    mkdirSync(held, { recursive: true });
    await expect(withSpendLock('a3', async () => 1, { waitMs: 300 })).rejects.toThrow(/still running/);
    const old = (Date.now() - 60 * 60_000) / 1000;
    utimesSync(held, old, old);
    await expect(withSpendLock('a3', async () => 2, { waitMs: 300 })).resolves.toBe(2);
  });

  it('takes over a lock whose owner process is dead, but not one held by a live process', async () => {
    const { withSpendLock } = await import('./store.js');
    const held = join(dir, 'locks', 'a4.spend');
    mkdirSync(held, { recursive: true });
    writeFileSync(join(held, 'pid'), String(process.ppid));
    await expect(withSpendLock('a4', async () => 1, { waitMs: 300 })).rejects.toThrow(/still running/);
    writeFileSync(join(held, 'pid'), '999999');
    await expect(withSpendLock('a4', async () => 2, { waitMs: 300 })).resolves.toBe(2);
  });

  it('keeps a long-running spend fresh so it is not taken over as stale', async () => {
    const { withSpendLock } = await import('./store.js');
    let inside = 0;
    let most = 0;
    const job = () =>
      withSpendLock(
        'a5',
        async () => {
          inside++;
          most = Math.max(most, inside);
          await new Promise((r) => setTimeout(r, 2500));
          inside--;
        },
        { staleMs: 1500, waitMs: 6000 },
      );
    // Second caller in a separate module instance would be another process; here the in-process chain
    // already serialises, so check the heartbeat directly: the lock's mtime stays fresh while held.
    const p1 = job();
    await new Promise((r) => setTimeout(r, 2000));
    const { statSync } = await import('node:fs');
    expect(Date.now() - statSync(join(dir, 'locks', 'a5.spend')).mtimeMs).toBeLessThan(1500);
    await p1;
    expect(most).toBe(1);
  }, 10_000);

  it('a dead lock found by several processes at the same moment is taken over by one of them', async () => {
    const out = join(dir, 'race.txt');
    for (let round = 0; round < 6; round++) {
      const held = join(dir, 'locks', 'race.spend');
      rmSync(held, { recursive: true, force: true });
      mkdirSync(held, { recursive: true });
      writeFileSync(join(held, 'pid'), '999999');
      writeFileSync(out, '');
      const at = Date.now() + 700;
      await Promise.all(
        Array.from({ length: 4 }, () => new Promise<void>((done, fail) => spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', CHILD, String(at)], { env: { ...process.env, BWALLETX_HOME: dir, OUT: out, STORE: join(DIST, 'store.js') }, stdio: 'inherit' }).on('exit', (c) => (c ? fail(new Error(`exit ${c}`)) : done())))),
      );
      const lines = readFileSync(out, 'utf8').trim().split('\n');
      expect(lines).toEqual(Array(4).fill(['in', 'out']).flat());
    }
     }, 60_000);
});
