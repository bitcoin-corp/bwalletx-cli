/**
 * Where the bComputeX worker keeps its state, in ~/.bwalletx (BWALLETX_HOME moves it):
 *   compute.json   { v, api, machineId, token, name, pairedAt }: the machine token (mode 600). Not a wallet key:
 *                  it only lets this machine take jobs and report results. `bwalletx compute forget` deletes it.
 *   compute.pid    { pid, startedAt }: the running worker, so `bwalletx compute stop` can signal it.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { home } from '../limits.js';

/** `mode` 'sealed': paired as a Sealed machine (it sells only Sealed jobs). Missing = Open. */
export type ComputeConfig = { v: 1; api: string; machineId: string; token: string; name?: string; pairedAt: string; mode?: 'open' | 'sealed' };

export const computeConfigPath = () => join(home(), 'compute.json');
export const computePidPath = () => join(home(), 'compute.pid');

const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

export function readComputeConfig(): ComputeConfig | null {
  try {
    const c = JSON.parse(readFileSync(computeConfigPath(), 'utf8')) as ComputeConfig;
    return c && str(c.api) && str(c.machineId) && str(c.token) ? c : null;
  } catch {
    return null;
  }
}

/** Atomic and mode 600: a crash never leaves half a file, and no other user can read the token. */
export function writeComputeConfig(c: ComputeConfig) {
  mkdirSync(home(), { recursive: true, mode: 0o700 });
  const file = computeConfigPath();
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(c, null, 2) + '\n', { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

/** Delete the token file. With `onlyToken`, only if it still holds that token (a newer pairing is left alone). */
export function forgetComputeConfig(onlyToken?: string): boolean {
  const c = readComputeConfig();
  if (onlyToken && c && c.token !== onlyToken) return false;
  const had = existsSync(computeConfigPath());
  rmSync(computeConfigPath(), { force: true });
  return had;
}

// ---- pid file ----

export type PidInfo = { pid: number; startedAt: string };

export function writePid() {
  mkdirSync(home(), { recursive: true, mode: 0o700 });
  writeFileSync(computePidPath(), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + '\n', { mode: 0o600 });
}

export function readPid(): PidInfo | null {
  try {
    const v = JSON.parse(readFileSync(computePidPath(), 'utf8')) as PidInfo;
    return Number.isSafeInteger(v.pid) && v.pid > 1 ? v : null;
  } catch {
    return null;
  }
}

/** Remove the pid file if it is ours. */
export function clearPid() {
  if (readPid()?.pid === process.pid) rmSync(computePidPath(), { force: true });
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false; // ESRCH: gone; EPERM: another user's process, so not our worker either
  }
};

/** Is that pid still a `bwalletx compute` worker (and not a reused pid)? Where `ps` is missing, trust the pid. */
const looksLikeWorker = (pid: number) => {
  if (process.platform === 'win32') return true;
  try {
    const cmd = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 2000 });
    return /compute/.test(cmd);
  } catch {
    return false;
  }
};

/** The running worker, or null (a stale pid file is removed). */
export function runningWorker(check: (pid: number) => boolean = (pid) => alive(pid) && looksLikeWorker(pid)): PidInfo | null {
  const p = readPid();
  if (!p) return null;
  if (p.pid !== process.pid && check(p.pid)) return p;
  if (p.pid !== process.pid) rmSync(computePidPath(), { force: true });
  return null;
}
