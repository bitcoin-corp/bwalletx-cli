/** `bwalletx record …` and the MCP record tools: switch bRecordX recording on and off (Claude Code, Cursor, Codex), and report on it. */
import { fileURLToPath } from 'node:url';
import { listRecords, listRefused, readRecordConfig, recordsDir, setPaused, writeRecordConfig, type IndexEntry } from './store.js';
import * as claude from './claudeSettings.js';
import * as cursor from './cursorHooks.js';
import * as codex from './codexHooks.js';
import { hookCommand } from './hookFiles.js';
import { isIdentityKey } from './seal.js';
import { resolveAccount } from '../store.js';
import { readOwnerState } from '../owner.js';
import { OwnerRefused, type OwnerSession } from '../ownerGate.js';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const OPEN_URL = 'https://brecordx.com/#open';

/** The hook script of this install (dist/recordHook.js next to this file's folder). */
export const hookScriptPath = () => fileURLToPath(new URL('../recordHook.js', import.meta.url));

/** The AI tools bRecordX can record. */
export type ToolId = 'claude' | 'cursor' | 'codex';
export const TOOL_IDS: ToolId[] = ['claude', 'cursor', 'codex'];
export const TOOL_NAMES: Record<ToolId, string> = { claude: 'Claude Code', cursor: 'Cursor', codex: 'Codex' };
const ALIASES: Record<string, ToolId> = { claude: 'claude', 'claude-code': 'claude', claudecode: 'claude', cursor: 'cursor', codex: 'codex' };

/** Where each tool's hook file is (tests and overrides pass their own). */
export type ToolFiles = Partial<Record<ToolId, string>>;

const target = (t: ToolId, files: ToolFiles) => {
  switch (t) {
    case 'claude':
      return { file: files.claude ?? claude.claudeSettingsPath(), source: undefined, m: claude };
    case 'cursor':
      return { file: files.cursor ?? cursor.cursorHooksPath(), source: 'cursor', m: cursor };
    case 'codex':
      return { file: files.codex ?? codex.codexHooksPath(), source: 'codex', m: codex };
  }
};

/** Which tools look installed on this machine: their config folder exists. */
export const detectTools = (files: ToolFiles = {}): ToolId[] => TOOL_IDS.filter((t) => existsSync(dirname(target(t, files).file)));

/** `--for claude,cursor,codex` / `--all` → tool ids. Neither: Claude Code, as before. */
export function chooseTools(spec?: string, all?: boolean, files: ToolFiles = {}): ToolId[] {
  if (all) {
    const found = detectTools(files);
    if (!found.length) throw new Error('Found none of Claude Code (~/.claude), Cursor (~/.cursor) or Codex (~/.codex) on this machine. Name one with --for.');
    return found;
  }
  if (!spec?.trim()) return ['claude'];
  const out: ToolId[] = [];
  for (const raw of spec.split(',')) {
    const w = raw.trim().toLowerCase();
    if (!w) continue;
    const t = ALIASES[w];
    if (!t) throw new Error(`Unknown tool "${raw.trim()}". Use any of: claude, cursor, codex.`);
    if (!out.includes(t)) out.push(t);
  }
  if (!out.length) throw new Error('Say which tools: --for claude,cursor,codex (or --all).');
  return out;
}

const codexConfig = (files: ToolFiles) => join(dirname(target('codex', files).file), 'config.toml');

export type OnOptions = {
  to?: string;
  account?: string;
  /** The bRecordX Claude Code plugin already runs the hook: only set the key, leave settings.json alone. */
  plugin?: boolean;
  /** Which tools to record: "claude,cursor,codex". Default: Claude Code. */
  for?: string;
  /** Every tool found on this machine. */
  all?: boolean;
  /** Claude Code settings file (same as files.claude). */
  settingsFile?: string;
  files?: ToolFiles;
  nodePath?: string;
  scriptPath?: string;
};

/** The key `record on` would seal to: `--to`, or an imported account's identity key. */
function ownerKeyOf(o: OnOptions): string {
  let owner = o.to?.trim().toLowerCase();
  if (!owner && o.account) {
    const a = resolveAccount(o.account);
    if (!a.identityKey) throw new Error(`Account "${a.name}" has no identity key on record. Use --to <identity key> (brecordx.com shows yours).`);
    owner = a.identityKey;
  }
  if (!owner) throw new Error('Say whose key to seal to: --to <identity key> (connect on brecordx.com to see yours), or --account <name>.');
  if (!isIdentityKey(owner)) throw new Error('--to must be a bWalletX identity key: 66 hex characters starting 02 or 03.');
  return owner;
}

/**
 * Does setting this key need the owner PIN? Whoever holds the key can read every record made from then on, so changing it
 * always does, and so does the first one once this machine has an owner PIN. The key already in use never does.
 */
export const recordKeyNeedsOwner = (o: OnOptions): boolean => {
  const prev = readRecordConfig();
  return prev ? prev.owner !== ownerKeyOf(o) : readOwnerState().state !== 'unset';
};

/** Seal future turns to `to` (an identity key) or to an imported account's identity key, and add the hooks. */
export function recordOn(o: OnOptions, session?: OwnerSession) {
  const owner = ownerKeyOf(o);
  if (!session && recordKeyNeedsOwner(o)) throw new OwnerRefused('Refused: choosing whose key your records are sealed to needs the owner PIN. Run `bwalletx record on` yourself in your own terminal.');
  const files: ToolFiles = { ...o.files, ...(o.settingsFile ? { claude: o.settingsFile } : {}) };
  const tools = chooseTools(o.for, o.all, files);
  const hooked = tools.filter((t) => !(t === 'claude' && o.plugin));
  const script = o.scriptPath ?? hookScriptPath();
  if (hooked.length && !existsSync(script)) throw new Error(`The hook script is missing (${script}). Reinstall bwalletx.`);
  const prev = readRecordConfig();
  writeRecordConfig({ owner, paused: false, since: prev?.owner === owner ? prev.since : new Date().toISOString(), ...((tools.includes('claude') ? o.plugin : prev?.plugin) ? { plugin: true } : {}) });
  const node = o.nodePath ?? process.execPath;
  const done: { tool: string; file: string | null }[] = [];
  const notes: string[] = [];
  for (const t of tools) {
    const { file, source, m } = target(t, files);
    if (t === 'claude' && o.plugin) {
      done.push({ tool: TOOL_NAMES[t], file: null });
      continue;
    }
    m.install(hookCommand(node, script, source), file);
    done.push({ tool: TOOL_NAMES[t], file });
    if (t === 'claude') notes.push('Claude Code: takes effect in new sessions (or after /hooks in an open one).');
    if (t === 'cursor') notes.push('Cursor: picks up hooks.json by itself; restart Cursor if it does not.');
    if (t === 'codex') {
      notes.push('Codex: runs a new hook only after you trust it. Open Codex, run /hooks and trust the two bRecordX hooks.');
      if (codex.hooksDisabled(codexConfig(files))) notes.push(`Codex: hooks are switched off in ${codexConfig(files)} ([features] hooks = false). Nothing is recorded until they are on.`);
    }
  }
  const claudeDone = done.find((d) => d.tool === TOOL_NAMES.claude);
  return { on: true, owner, tools: done, notes, settings: claudeDone?.file ?? null, folder: recordsDir(), changedOwner: !!prev && prev.owner !== owner };
}

/** Remove our hooks from every tool (or the ones named). Records already made stay where they are. */
export function recordOff(o: { settingsFile?: string; files?: ToolFiles; for?: string } = {}) {
  const files: ToolFiles = { ...o.files, ...(o.settingsFile ? { claude: o.settingsFile } : {}) };
  const tools = o.for ? chooseTools(o.for, false, files) : TOOL_IDS;
  const out: { tool: string; file: string; removed: boolean; error?: string }[] = [];
  for (const t of tools) {
    const { file, m } = target(t, files);
    try {
      out.push({ tool: TOOL_NAMES[t], file, removed: m.uninstall(file) });
    } catch (e) {
      out.push({ tool: TOOL_NAMES[t], file, removed: false, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return { on: false, removed: out.some((r) => r.removed), tools: out, settings: target('claude', files).file, folder: recordsDir() };
}

export const recordPause = () => ({ paused: setPaused(true).paused === true });
export const recordResume = () => ({ paused: setPaused(false).paused === true });

const lastLine = (file: string) => {
  try {
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    return lines[lines.length - 1] || null;
  } catch {
    return null;
  }
};

export function recordStatus(o: { settingsFile?: string; files?: ToolFiles } = {}) {
  const files: ToolFiles = { ...o.files, ...(o.settingsFile ? { claude: o.settingsFile } : {}) };
  const cfg = readRecordConfig();
  const tools = TOOL_IDS.map((t) => {
    const { file, m } = target(t, files);
    return { tool: TOOL_NAMES[t], hookInstalled: m.isInstalled(file), file };
  });
  const records = listRecords();
  const refused = listRefused();
  return {
    setUp: !!cfg,
    /** Claude Code's settings hook (kept for older callers; see tools for every tool). */
    hookInstalled: tools[0].hookInstalled,
    tools,
    /** Tools recording now: hook in place (or the Claude Code plugin) and recording set up. */
    recording: cfg ? tools.filter((t) => t.hookInstalled || (t.tool === TOOL_NAMES.claude && !!cfg.plugin)).map((t) => t.tool) : [],
    codexHooksOff: tools[2].hookInstalled && codex.hooksDisabled(codexConfig(files)),
    plugin: !!cfg?.plugin,
    paused: !!cfg?.paused,
    owner: cfg?.owner ?? null,
    since: cfg?.since ?? null,
    records: records.length,
    lastRecordAt: records.length ? records[records.length - 1].at : null,
    notRecorded: refused.length,
    lastError: lastLine(join(recordsDir(), 'errors.log')),
    folder: recordsDir(),
    openAt: OPEN_URL,
  };
}

/** The newest `n` records, newest first, with their full paths. No record text: it is sealed. */
export function recordList(n = 20): (IndexEntry & { path: string })[] {
  return listRecords()
    .slice(-Math.max(1, Math.min(n, 500)))
    .reverse()
    .map((e) => ({ ...e, path: join(recordsDir(), e.file) }));
}
