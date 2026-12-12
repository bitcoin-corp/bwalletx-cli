/**
 * Adding and removing our hook entries in another tool's JSON hook file (Claude Code settings.json, Cursor
 * hooks.json, Codex hooks.json) without disturbing anything else in it.
 *
 * - Our entries are the ones whose command contains HOOK_MARK; nothing else is ever changed or removed.
 * - The file is written back with its own indentation and final newline, and a copy of the old file is saved next
 *   to it first (`<file>.bwalletx-backup-<time>`).
 * - On removal, when what is left is exactly what the file held before we added ours, the old text is put back
 *   byte for byte; when we created the file and nothing else was added to it since, it is deleted again.
 * - A file that is not valid JSON is left alone and the user is told.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { home } from '../limits.js';

export const HOOK_MARK = 'bwalletx-record-hook';

const q = (s: string) => `"${s.replace(/(["\\$`])/g, '\\$1')}"`;
/** The hook command: this Node running this install's hook script, then the mark (so we can find it again), then the source. */
export const hookCommand = (nodePath: string, scriptPath: string, source?: string) =>
  `${q(nodePath)} ${q(scriptPath)} ${HOOK_MARK}${source ? ` ${source}` : ''}`;

export const isOurCommand = (c: unknown) => typeof c === 'string' && c.includes(HOOK_MARK);

export type Json = Record<string, unknown>;

type Loaded = { obj: Json; text: string | null; indent: string; newline: boolean };

export function readJsonFile(file: string): Loaded {
  if (!existsSync(file)) return { obj: {}, text: null, indent: '  ', newline: true };
  const text = readFileSync(file, 'utf8');
  if (!text.trim()) return { obj: {}, text, indent: '  ', newline: true };
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch {
    obj = null;
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(`${file} is not valid JSON, so it was left alone. Fix it, then run this again.`);
  const m = /^\{\s*?\n([ \t]+)\S/.exec(text);
  return { obj: obj as Json, text, indent: m ? m[1] : '  ', newline: text.endsWith('\n') };
}

/**
 * What a hook file held before we first added to it, so removal can put it back exactly. Only a pointer to the
 * backup copy we made next to the file and its hash, never the text itself (settings files can hold secrets).
 */
const beforeFile = (file: string) => join(home(), 'records', 'hook-files', sha(file).slice(0, 32) + '.json');
type Before = { path: string; existed: boolean; backup?: string; sha256?: string };
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

function rememberBefore(file: string, b: Before, fresh: boolean) {
  const f = beforeFile(file);
  // While ours is in the file, keep the first memory (a re-install only replaces our own entry).
  if (!fresh && existsSync(f)) return;
  mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
  writeFileSync(f, JSON.stringify(b) + '\n', { mode: 0o600 });
}

function readBefore(file: string): Before | null {
  try {
    const b = JSON.parse(readFileSync(beforeFile(file), 'utf8')) as Before;
    return b.path === file ? b : null;
  } catch {
    return null;
  }
}

/** The text the file held before we touched it, if its backup is still there unchanged. */
function beforeText(b: Before | null): string | null {
  if (!b?.existed || !b.backup || !b.sha256) return null;
  try {
    const t = readFileSync(b.backup, 'utf8');
    return sha(t) === b.sha256 ? t : null;
  } catch {
    return null;
  }
}

const stamp = (now: Date) => now.toISOString().replace(/[:.]/g, '-');

/** Copy the file next to itself; returns the copy's path (null when there was no file). */
function backup(file: string, now: Date): string | null {
  if (!existsSync(file)) return null;
  let to = `${file}.bwalletx-backup-${stamp(now)}`;
  for (let i = 2; existsSync(to); i++) to = `${file}.bwalletx-backup-${stamp(now)}-${i}`;
  copyFileSync(file, to);
  return to;
}

const sameJson = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === (b as unknown[]).length && a.every((x, i) => sameJson(x, (b as unknown[])[i]));
  const ka = Object.keys(a as Json);
  const kb = Object.keys(b as Json);
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && sameJson((a as Json)[k], (b as Json)[k]));
};

const serialise = (obj: Json, l: Loaded) => JSON.stringify(obj, null, l.indent) + (l.newline ? '\n' : '');

/**
 * Change a hook file: `edit` changes the object in place and returns true when it changed something.
 * Returns false (and leaves the file untouched) when nothing changed.
 */
export function editHookFile(file: string, edit: (o: Json) => boolean, has: (o: Json) => boolean, now = new Date()): boolean {
  const l = readJsonFile(file);
  const fresh = !has(l.obj);
  if (!edit(l.obj)) return false;
  mkdirSync(dirname(file), { recursive: true });
  const copy = backup(file, now);
  rememberBefore(file, l.text === null ? { path: file, existed: false } : { path: file, existed: true, backup: copy!, sha256: sha(l.text) }, fresh);
  writeFileSync(file, serialise(l.obj, l));
  return true;
}

/**
 * Remove our entries with `strip` (returns how many). Puts the old text back when what is left is what the file held
 * before we touched it; deletes a file we created that now holds only `isEmpty` content.
 */
export function stripHookFile(file: string, strip: (o: Json) => number, isEmpty: (o: Json) => boolean, now = new Date()): boolean {
  if (!existsSync(file)) return false;
  const l = readJsonFile(file);
  if (!strip(l.obj)) return false;
  const before = readBefore(file);
  const old = beforeText(before);
  // We made this file and only our entries were ever in it: delete it, leaving no copy behind.
  if (before && !before.existed && isEmpty(l.obj)) rmSync(file);
  else {
    backup(file, now);
    writeFileSync(file, old !== null && sameJson(safeParse(old), l.obj) ? old : serialise(l.obj, l));
  }
  rmSync(beforeFile(file), { force: true });
  return true;
}

const safeParse = (t: string): unknown => {
  try {
    return t.trim() ? JSON.parse(t) : {};
  } catch {
    return undefined;
  }
};

export function hasOurHook(file: string, find: (o: Json) => boolean): boolean {
  try {
    return existsSync(file) && find(readJsonFile(file).obj);
  } catch {
    return false;
  }
}

// ---- The Claude Code / Codex shape: { hooks: { Event: [ { matcher?, hooks: [ { type, command, timeout } ] } ] } }

type HookCmd = { type?: string; command?: string; timeout?: number };
type HookGroup = { matcher?: string; hooks?: HookCmd[] };
type Grouped = { hooks?: Record<string, HookGroup[] | undefined> };

export function stripGrouped(o: Json): number {
  const s = o as Grouped;
  if (!s.hooks || typeof s.hooks !== 'object' || Array.isArray(s.hooks)) return 0;
  let removed = 0;
  for (const [event, groups] of Object.entries(s.hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept: HookGroup[] = [];
    let changed = false;
    for (const g of groups) {
      const hooks = Array.isArray(g?.hooks) ? g.hooks : [];
      const left = hooks.filter((h) => !isOurCommand(h?.command));
      removed += hooks.length - left.length;
      if (left.length !== hooks.length) changed = true;
      if (left.length || !hooks.length) kept.push(left.length === hooks.length ? g : { ...g, hooks: left });
    }
    if (!changed) continue;
    if (kept.length) s.hooks[event] = kept;
    else delete s.hooks[event];
  }
  if (removed && !Object.keys(s.hooks).length) delete s.hooks;
  return removed;
}

export const hasGrouped = (o: Json) =>
  Object.values((o as Grouped).hooks ?? {}).some((gs) => Array.isArray(gs) && gs.some((g) => (g?.hooks ?? []).some((h) => isOurCommand(h?.command))));

/** Add one group with our command to each event (after removing older ones of ours). */
export const addGrouped = (events: string[], command: string, timeout: number) => (o: Json) => {
  stripGrouped(o);
  const s = o as Grouped;
  if (!s.hooks || typeof s.hooks !== 'object' || Array.isArray(s.hooks)) s.hooks = {};
  for (const e of events) {
    const list = Array.isArray(s.hooks[e]) ? s.hooks[e]! : [];
    list.push({ hooks: [{ type: 'command', command, timeout }] });
    s.hooks[e] = list;
  }
  return true;
};

// ---- The Cursor shape: { version: 1, hooks: { event: [ { command, timeout, ... } ] } }

type FlatHook = { command?: string; [k: string]: unknown };
type Flat = { version?: unknown; hooks?: Record<string, FlatHook[] | undefined> };

export function stripFlat(o: Json): number {
  const s = o as Flat;
  if (!s.hooks || typeof s.hooks !== 'object' || Array.isArray(s.hooks)) return 0;
  let removed = 0;
  for (const [event, list] of Object.entries(s.hooks)) {
    if (!Array.isArray(list)) continue;
    const left = list.filter((h) => !isOurCommand(h?.command));
    if (left.length === list.length) continue;
    removed += list.length - left.length;
    if (left.length) s.hooks[event] = left;
    else delete s.hooks[event];
  }
  return removed;
}

export const hasFlat = (o: Json) => Object.values((o as Flat).hooks ?? {}).some((l) => Array.isArray(l) && l.some((h) => isOurCommand(h?.command)));

export const addFlat = (events: string[], command: string, timeout: number) => (o: Json) => {
  stripFlat(o);
  const s = o as Flat;
  if (s.version === undefined) {
    // version first, as Cursor's own examples write it
    const rest = { ...s };
    for (const k of Object.keys(s)) delete (s as Json)[k];
    Object.assign(s, { version: 1 }, rest);
  }
  if (!s.hooks || typeof s.hooks !== 'object' || Array.isArray(s.hooks)) s.hooks = {};
  for (const e of events) {
    const list = Array.isArray(s.hooks[e]) ? s.hooks[e]! : [];
    list.push({ command, timeout });
    s.hooks[e] = list;
  }
  return true;
};

/** A Cursor hooks file holding nothing but an empty skeleton (what we create when there was no file). */
export const flatIsEmpty = (o: Json) =>
  Object.keys(o).every((k) => k === 'version' || k === 'hooks') && !Object.keys((o as Flat).hooks ?? {}).length;
export const groupedIsEmpty = (o: Json) => !Object.keys(o).length;
