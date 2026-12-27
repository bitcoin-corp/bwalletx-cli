/**
 * Local state under ~/.bwalletx (override with BWALLETX_HOME):
 *   config.json                    accounts (public addresses, daily caps) + defaults
 *   accounts/<name>.key.json       imported encrypted key files (mode 600)
 *   strategies/<name>.json         loaded strategy per account
 *   paper/<name>.json              paper book per account
 *   log/<name>.jsonl               activity log, one JSON entry per line (oldest first)
 *   STOP                           kill switch: while it exists every spending action is refused
 */
import { chmodSync, closeSync, existsSync, fstatSync, fsyncSync, openSync, readSync, writeSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { home } from './limits.js';
import { breakSealForStop, ownerForcesStop } from './owner.js';
import { foldSpends } from './spendLog.js';
import type { AgentLogEntry, Loaded, PaperBook } from './strategy.js';
import { PAPER_START_USD } from './strategy.js';

export type AccountConfig = {
  name: string;
  /** 'key' = imported key file (standalone); 'paired' = keys stay on the phone (bwalletx login). */
  kind?: 'key' | 'paired';
  identityAddress: string;
  payAddress: string;
  ordAddress: string;
  /** Per-account daily cap in USD; null = none (the balance is the limit). */
  dailyCapUsd: number | null;
  /** Spending actions per hour for this account: unset = default (30), 0 = no limit (set by the owner). */
  ratePerHour?: number | null;
  /**
   * Spends above this many USD are refused with rule "approval": the owner approves them in bAgents.
   * null/absent = no threshold (only the daily cap applies).
   */
  approveAboveUsd?: number | null;
  /** The account's BRC-100 identity public key (compressed hex), derived at import. Public, safe to print. */
  identityKey?: string;
  /** The pay key's public key (compressed hex), derived at import. Public; lets a site record the receive address as proven. */
  payPubkey?: string;
  stopped: boolean;
  importedAt: number;
};
export { DEFAULT_DAILY_CAP_USD } from './limits.js';

/** Most one MCP `send` / `brc100_withdraw` call may move, in USD, whatever the account caps say. */
export const mcpMaxUsdPerCall = (env: Record<string, string | undefined> = process.env) => {
  const v = Number(env.BWALLETX_MCP_MAX_USD);
  return env.BWALLETX_MCP_MAX_USD !== undefined && Number.isFinite(v) && v >= 0 ? v : 5;
};

export type Config = { defaultAccount?: string; accounts: Record<string, AccountConfig>; satsPerKb?: number };

export { home };
const p = (...parts: string[]) => join(home(), ...parts);
const ensure = (dir: string) => mkdirSync(dir, { recursive: true, mode: 0o700 });
const safe = (name: string) => {
  if (!/^[A-Za-z0-9._-]{1,40}$/.test(name) || name.startsWith('.')) throw new Error(`Bad account name "${name}"`);
  return name;
};

export const readJsonFile = <T>(file: string): T | null => readJson<T>(file);
export const writeJsonFile = (file: string, v: unknown, mode = 0o600) => writeJson(file, v, mode);
const readJson = <T>(file: string): T | null => {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
};
const writeJson = (file: string, v: unknown, mode = 0o600) => {
  ensure(join(file, '..'));
  writeFileSync(file, JSON.stringify(v, null, 2) + '\n', { mode });
  chmodSync(file, mode);
};

export const readConfig = (): Config => readJson<Config>(p('config.json')) ?? { accounts: {} };
export const writeConfig = (c: Config) => writeJson(p('config.json'), c);

export const keyFilePath = (name: string) => p('accounts', `${safe(name)}.key.json`);
export const saveKeyFile = (name: string, file: unknown) => writeJson(keyFilePath(name), file, 0o600);
export const readKeyFile = (name: string) => readJson<unknown>(keyFilePath(name));

/** Pick the account: explicit name, else the default, else the only one. */
export const resolveAccount = (name?: string): AccountConfig => {
  const c = readConfig();
  const names = Object.keys(c.accounts);
  const n = name ?? c.defaultAccount ?? (names.length === 1 ? names[0] : undefined);
  if (!n) throw new Error(names.length ? `Several accounts; pass --account (${names.join(', ')})` : 'No accounts yet. Run `bwalletx key import <file>`.');
  const a = c.accounts[n];
  if (!a) throw new Error(`No account "${n}". Known: ${names.join(', ') || 'none'}`);
  return a;
};

export const updateAccount = (name: string, patch: Partial<AccountConfig>) => {
  const c = readConfig();
  if (!c.accounts[name]) throw new Error(`No account "${name}"`);
  c.accounts[name] = { ...c.accounts[name], ...patch };
  writeConfig(c);
};

// ---- log ----
const logFile = (name: string) => p('log', `${safe(name)}.jsonl`);
export const appendLog = (name: string, e: AgentLogEntry) => {
  ensure(p('log'));
  const fd = openSync(logFile(name), 'a+', 0o600);
  try {
    // A process killed while writing leaves half a line: start a new one, so this entry isn't lost with it.
    const { size } = fstatSync(fd);
    const last = Buffer.alloc(1);
    const torn = size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 10;
    writeSync(fd, `${torn ? '\n' : ''}${JSON.stringify(e)}\n`);
    if (e.spend) fsyncSync(fd); // a payment must be on disk before it goes out
  } finally {
    closeSync(fd);
  }
};
/**
 * Entries oldest first, one per payment (spendLog.ts foldSpends). No log yet = no entries; a log that is there but can't be read throws, so the daily cap and
 * rate limit never read an unreadable log as "nothing spent today" (fails closed).
 */
export const readLog = (name: string): AgentLogEntry[] => {
  let text: string;
  try {
    text = readFileSync(logFile(name), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error(`Can't read the activity log for ${name}: ${(e as Error).message}`);
  }
  const raw = text
    .split('\n')
    .filter(Boolean)
    .flatMap((l) => {
      try {
        const e = JSON.parse(l) as AgentLogEntry | null;
        return e && typeof e === 'object' ? [e] : []; // a damaged line must not stop the rest from being read
      } catch {
        return [];
      }
    });
  return foldSpends(raw);
};

// ---- strategy + paper ----
export const getLoaded = (name: string) => readJson<Loaded>(p('strategies', `${safe(name)}.json`));
/**
 * The loaded strategy for the spending gate: none when there is no file, but a file that is there and can't be read
 * or parsed throws, so a broken strategy is never read as "no strategy" (which would drop its rules).
 */
export const getLoadedStrict = (name: string): Loaded | null => {
  const f = p('strategies', `${safe(name)}.json`);
  let text: string;
  try {
    text = readFileSync(f, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`Can't read the loaded strategy for ${name}: ${(e as Error).message}`);
  }
  try {
    return JSON.parse(text) as Loaded;
  } catch (e) {
    throw new Error(`The loaded strategy for ${name} is not valid JSON (${(e as Error).message}); unload it or load it again`);
  }
};
/** Is there a strategy file, readable or not? */
export const strategyFileThere = (name: string) => existsSync(p('strategies', `${safe(name)}.json`));
export const setLoaded = (name: string, l: Loaded | null) => {
  const f = p('strategies', `${safe(name)}.json`);
  if (l) writeJson(f, l);
  else rmSync(f, { force: true });
};
export const getPaper = (name: string): PaperBook =>
  readJson<PaperBook>(p('paper', `${safe(name)}.json`)) ?? { cashUsd: PAPER_START_USD, tokens: {}, spentUsd: 0 };
export const setPaper = (name: string, b: PaperBook | null) => {
  const f = p('paper', `${safe(name)}.json`);
  if (b) writeJson(f, b);
  else rmSync(f, { force: true });
};

// ---- kill switch ----
const stopFile = () => p('STOP');
/**
 * Is the STOP file there? Fails closed: only "no such file" means no. Any other error (permissions, I/O, a symlink
 * loop) reads as stopped. existsSync would say false for those, and an unreadable STOP would let spends through.
 */
const stopFilePresent = () => {
  try {
    statSync(stopFile());
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code !== 'ENOENT';
  }
};
/**
 * Stopped when the STOP file exists (or can't be checked), or when the owner-signed settings say so or can't be
 * verified (owner.ts: a missing or broken signature is the most restrictive state). Deleting STOP alone never resumes.
 * Anything that throws while checking reads as stopped.
 */
export const allStopped = () => {
  try {
    return stopFilePresent() || ownerForcesStop();
  } catch {
    return true;
  }
};
/**
 * Stopping is a tightening: anyone may do it (CLI, MCP, agent), no PIN. It also breaks the owner signature,
 * so removing the STOP file by hand does not resume anything. Turning it off (`on = false`) only removes the
 * file: `bwalletx resume` (ownerGate.ts) re-signs the settings with the owner PIN first.
 */
export const setAllStopped = (on: boolean, by = 'stop') => {
  if (on) {
    ensure(home());
    writeFileSync(stopFile(), `stopped at ${new Date().toISOString()}\n`, { mode: 0o600 });
    breakSealForStop(by);
  } else rmSync(stopFile(), { force: true });
};

// ---- spend lock ----
/**
 * One spend at a time per account, across processes (CLI, `agent run`, MCP, `serve`). The gate reads the
 * log and the spend is logged only after it is signed, so without this two processes (or two parallel
 * `serve` requests) both pass the daily cap before either is logged (18 Oct 2026 review).
 * mkdir is atomic. The holder writes its pid and touches the lock every staleMs/4, so a long spend
 * (e.g. a buy waiting on a confirm prompt) is never taken over; a lock whose owner pid is dead, or that
 * has not been touched for staleMs (a crashed or frozen process), is.
 */
const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};
const lockStale = (dir: string, staleMs: number) => {
  let age: number;
  try {
    age = Date.now() - statSync(dir).mtimeMs;
  } catch {
    return false; // gone: just retry mkdir
  }
  if (age > staleMs) return true;
  try {
    const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'));
    return pid > 0 && pid !== process.pid && !pidAlive(pid);
  } catch {
    return false; // pid not written yet (holder between mkdir and write): not stale
  }
};
/**
 * Clear a lock left by a dead process. Two processes can find it dead at the same moment, and the slower one would then
 * delete the lock the faster one has just taken, so both would hold it. Only the one that makes the `.clear` folder looks
 * again and deletes; the other goes back to waiting.
 */
const clearStale = (dir: string, staleMs: number) => {
  const mine = `${dir}.clear`;
  try {
    mkdirSync(mine, { mode: 0o700 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    // Clearing takes a moment; one this old was left by a process killed in the middle of it.
    if (lockAge(mine) > 30_000) rmSync(mine, { recursive: true, force: true });
    return false;
  }
  try {
    if (lockStale(dir, staleMs)) rmSync(dir, { recursive: true, force: true });
  } finally {
    rmSync(mine, { recursive: true, force: true });
  }
  return true;
};
const lockAge = (dir: string) => {
  try {
    return Date.now() - statSync(dir).mtimeMs;
  } catch {
    return 0; // gone
  }
};
const held = new Map<string, Promise<unknown>>();
export async function withSpendLock<T>(name: string, fn: () => Promise<T>, o: { staleMs?: number; waitMs?: number } = {}): Promise<T> {
  const staleMs = o.staleMs ?? 10 * 60_000;
  const deadline = Date.now() + (o.waitMs ?? 3 * 60_000);
  // In-process: chain behind any spend already running here (serve's parallel requests).
  const prev = held.get(name) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => (release = r));
  const chained = prev.then(() => mine);
  held.set(name, chained);
  await prev.catch(() => undefined);
  const dir = p('locks', `${safe(name)}.spend`);
  ensure(p('locks'));
  try {
    for (;;) {
      try {
        mkdirSync(dir, { mode: 0o700 });
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        if (lockStale(dir, staleMs) && clearStale(dir, staleMs)) continue;
        if (Date.now() > deadline) throw new Error(`Another spend on ${name} is still running (lock ${dir}); try again`);
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    writeFileSync(join(dir, 'pid'), String(process.pid), { mode: 0o600 });
    const beat = setInterval(() => {
      try {
        const t = new Date();
        utimesSync(dir, t, t);
      } catch {
        /* lock dir gone; nothing to refresh */
      }
    }, Math.max(1000, staleMs / 4));
    beat.unref();
    try {
      return await fn();
    } finally {
      clearInterval(beat);
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    release();
    if (held.get(name) === chained) held.delete(name);
  }
}
