/**
 * Runs before every test file. Two guarantees:
 *   1. HOME and BWALLETX_HOME are fresh temp folders, for this process and any child it starts;
 *   2. a test that touches the real home folder fails, even if the code under test swallows the error. The repo itself
 *      (which may live in the home folder) and package folders are fine.
 */
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir, userInfo } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach } from 'vitest';

const realHome = resolve(userInfo().homedir);
const temp = resolve(tmpdir());
const repo = resolve(process.cwd());
const base = fs.mkdtempSync(join(temp, 'bwx-test-'));
process.env.HOME = process.env.USERPROFILE = base;
process.env.BWALLETX_HOME = join(base, '.bwalletx');
for (const k of ['BWALLETX_PASSPHRASE', 'BWALLETX_YES', 'BWALLETX_UNDER_MCP', 'BWALLETX_MCP_MAX_USD', 'BWALLETX_STORE_API', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']) delete process.env[k];

const under = (dir: string, p: string) => p === dir || p.startsWith(dir + sep);
export const isRealHome = (v: unknown): boolean => {
  if (typeof v !== 'string' && !(v instanceof URL) && !Buffer.isBuffer(v)) return false;
  let p: string;
  try {
    p = resolve(v instanceof URL ? fileURLToPath(v) : String(v));
  } catch {
    return false;
  }
  return under(realHome, p) && !under(repo, p) && !under(temp, p) && !p.split(sep).includes('node_modules');
};

let touched: string[] = [];
const PATHS = [
  'access', 'appendFile', 'chmod', 'copyFile', 'cp', 'createReadStream', 'createWriteStream', 'exists', 'link', 'lstat', 'mkdir', 'mkdtemp', 'open', 'opendir', 'readdir', 'readFile', 'readlink', 'realpath', 'rename', 'rm', 'rmdir',
  'stat', 'symlink', 'truncate', 'unlink', 'utimes', 'writeFile',
];
type Fns = Record<string, ((...a: unknown[]) => unknown) | undefined>;
const guard = (o: Fns, name: string) => {
  const real = o[name];
  if (typeof real !== 'function') return;
  o[name] = Object.assign(function (this: unknown, ...a: unknown[]) {
    const bad = a.slice(0, 2).find(isRealHome);
    if (bad !== undefined) {
      touched.push(`${name} ${String(bad)}`);
      throw new Error(`Test touched the real home folder: ${name} ${String(bad)}`);
    }
    return real.apply(this, a);
  }, real); // keeps realpathSync.native and the like
};
for (const n of PATHS) {
  guard(fs as unknown as Fns, n);
  guard(fs as unknown as Fns, `${n}Sync`);
  guard(fs.promises as unknown as Fns, n);
}
syncBuiltinESMExports();

/** For setup.test.ts, which touches it on purpose. */
export const takeTouched = () => {
  const t = touched;
  touched = [];
  return t;
};
(globalThis as { __takeTouched?: typeof takeTouched }).__takeTouched = takeTouched;
const check = () => {
  const t = takeTouched();
  if (t.length) throw new Error(`Test touched the real home folder: ${t.join('; ')}`);
};
afterEach(check);
afterAll(() => {
  check();
  fs.rmSync(base, { recursive: true, force: true });
});
