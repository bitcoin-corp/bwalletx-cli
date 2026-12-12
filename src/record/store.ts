/**
 * Where bRecordX records live on this machine, under ~/.bwalletx/records (BWALLETX_HOME moves it):
 *   config.json                  { owner, paused, since }: whose key records are sealed to
 *   YYYY-MM-DD/<time>-<id>.brx.json   one sealed record (mode 600); open it on brecordx.com with your wallet
 *   index.jsonl                  one line per record: file, time, size, tool. No text, no project, no prompt.
 *   refused.jsonl                turns not recorded and why (the kind of secret only, never the text)
 *   cursors/<session>.json       how far into each Claude Code transcript has been read
 *   pending/<hash>.json          a Cursor or Codex prompt (scrubbed) waiting for its answer; deleted once sealed
 *   hook-files/<hash>.json       which backup holds a tool's hook file as it was before ours (so `record off` can put it back)
 */
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { home } from '../limits.js';
import { isIdentityKey, type Envelope } from './seal.js';

/** plugin: the bRecordX Claude Code plugin runs the hook (so settings.json has none of ours). */
export type RecordConfig = { owner: string; paused?: boolean; since: string; plugin?: boolean };
export type IndexEntry = { file: string; at: string; bytes: number; tool: string };

export const recordsDir = () => join(home(), 'records');
const p = (...parts: string[]) => join(recordsDir(), ...parts);
const ensure = (dir: string) => mkdirSync(dir, { recursive: true, mode: 0o700 });

export function readRecordConfig(): RecordConfig | null {
  try {
    const c = JSON.parse(readFileSync(p('config.json'), 'utf8')) as RecordConfig;
    return c && isIdentityKey(c.owner) ? c : null;
  } catch {
    return null;
  }
}

export function writeRecordConfig(c: RecordConfig) {
  ensure(recordsDir());
  writeFileSync(p('config.json'), JSON.stringify(c, null, 2) + '\n', { mode: 0o600 });
}

export function setPaused(paused: boolean): RecordConfig {
  const c = readRecordConfig();
  if (!c) throw new Error('Recording is not set up. Run: bwalletx record on --to <your identity key>');
  const next = { ...c, paused };
  writeRecordConfig(next);
  return next;
}

/** Session ids come from Claude Code; hash them into a safe file name. */
const sessionName = (session: string) => createHash('sha256').update(session).digest('hex').slice(0, 32);
const cursorFile = (session: string) => p('cursors', sessionName(session) + '.json');

/**
 * One recorder per session at a time (two hooks, say the plugin and the settings hook, must not record a turn
 * twice). Returns a release function, or null when another recorder holds the session. A lock older than
 * `staleMs` is from a recorder that died and is taken over.
 */
export function lockSession(session: string, staleMs = 30_000, now = Date.now()): (() => void) | null {
  ensure(p('cursors'));
  const file = p('cursors', sessionName(session) + '.lock');
  const take = () => {
    closeSync(openSync(file, 'wx', 0o600));
    return () => rmSync(file, { force: true });
  };
  try {
    return take();
  } catch {
    try {
      if (now - statSync(file).mtimeMs < staleMs) return null;
      rmSync(file, { force: true });
      return take();
    } catch {
      return null;
    }
  }
}

export function readCursor(session: string, transcript: string): number | null {
  try {
    const c = JSON.parse(readFileSync(cursorFile(session), 'utf8')) as { path: string; offset: number };
    return c.path === transcript && Number.isSafeInteger(c.offset) && c.offset >= 0 ? c.offset : null;
  } catch {
    return null;
  }
}

export function writeCursor(session: string, transcript: string, offset: number) {
  ensure(p('cursors'));
  writeFileSync(cursorFile(session), JSON.stringify({ path: transcript, offset }), { mode: 0o600 });
}

/** Save a sealed record; returns its path. */
export function saveRecord(x: Envelope, tool: string): string {
  const day = x.sealedAt.slice(0, 10);
  ensure(p(day));
  const name = `${x.sealedAt.slice(11, 19).replace(/:/g, '')}-${x.keyID.slice(-8)}.brx.json`;
  const file = p(day, name);
  const text = JSON.stringify(x, null, 2) + '\n';
  writeFileSync(file, text, { mode: 0o600, flag: 'wx' });
  const entry: IndexEntry = { file: join(day, name), at: x.sealedAt, bytes: Buffer.byteLength(text), tool };
  appendFileSync(p('index.jsonl'), JSON.stringify(entry) + '\n', { mode: 0o600 });
  return file;
}

export function logRefused(reason: string, tool: string, now = new Date()) {
  ensure(recordsDir());
  appendFileSync(p('refused.jsonl'), JSON.stringify({ at: now.toISOString(), tool, reason }) + '\n', { mode: 0o600 });
}

const readLines = <T>(file: string): T[] => {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as T];
      } catch {
        return [];
      }
    });
};

export const listRecords = (): IndexEntry[] => readLines<IndexEntry>(p('index.jsonl'));
export const listRefused = (): { at: string; tool: string; reason: string }[] => readLines(p('refused.jsonl'));

/** Forget every cursor (records stay). */
export function clearCursors() {
  if (existsSync(p('cursors'))) for (const f of readdirSync(p('cursors'))) if (f.endsWith('.json')) rmSync(p('cursors', f), { force: true });
}

/** The hook stays silent in the session, so its failures go here (the message only, never record text). */
export function logError(e: unknown, now = new Date()) {
  try {
    ensure(recordsDir());
    const msg = (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').slice(0, 300);
    appendFileSync(p('errors.log'), `${now.toISOString()} ${msg}\n`, { mode: 0o600 });
  } catch {
    // nowhere left to report it
  }
}

/**
 * Cursor and Codex hand the recorder a turn in two halves: the prompt when you send it, the answer when the agent
 * is done. The prompt waits here, already scrubbed (a turn holding a wallet secret keeps only the reason, never the
 * text), in pending/<hash>.json (mode 600), until its answer arrives; then it is sealed with the answer and deleted.
 * Prompts left waiting longer than PENDING_MAX_MS (the answer never came) are deleted.
 */
/** paused: sent while recording was paused, so its answer is not recorded either. */
export type Pending = { at: string; text: string; redacted: Record<string, number>; refused?: string; paused?: boolean };
export const PENDING_MAX_MS = 24 * 60 * 60 * 1000;

const pendingFile = (key: string) => p('pending', sessionName(key) + '.json');

export function savePending(key: string, x: Pending, now = Date.now()) {
  ensure(p('pending'));
  for (const f of readdirSync(p('pending')))
    try {
      if (now - statSync(p('pending', f)).mtimeMs > PENDING_MAX_MS) rmSync(p('pending', f), { force: true });
    } catch {
      // gone already
    }
  writeFileSync(pendingFile(key), JSON.stringify(x), { mode: 0o600 });
}

/** Take (read and delete) the prompt waiting under `key`, if any. */
export function takePending(key: string): Pending | null {
  const f = pendingFile(key);
  try {
    const x = JSON.parse(readFileSync(f, 'utf8')) as Pending;
    return typeof x?.text === 'string' ? x : null;
  } catch {
    return null;
  } finally {
    rmSync(f, { force: true });
  }
}
