/** `bwalletx record …` and the MCP record tools: switch bRecordX recording on and off, and report on it. */
import { fileURLToPath } from 'node:url';
import { listRecords, listRefused, readRecordConfig, recordsDir, setPaused, writeRecordConfig, type IndexEntry } from './store.js';
import { claudeSettingsPath, hookCommand, install, isInstalled, uninstall } from './claudeSettings.js';
import { isIdentityKey } from './seal.js';
import { resolveAccount } from '../store.js';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const OPEN_URL = 'https://brecordx.com/#open';

/** The hook script of this install (dist/recordHook.js next to this file's folder). */
export const hookScriptPath = () => fileURLToPath(new URL('../recordHook.js', import.meta.url));

export type OnOptions = {
  to?: string;
  account?: string;
  /** The bRecordX Claude Code plugin already runs the hook: only set the key, leave settings.json alone. */
  plugin?: boolean;
  settingsFile?: string;
  nodePath?: string;
  scriptPath?: string;
};

/** Seal future Claude Code turns to `to` (an identity key) or to an imported account's identity key, and add the hook. */
export function recordOn(o: OnOptions) {
  let owner = o.to?.trim().toLowerCase();
  if (!owner && o.account) {
    const a = resolveAccount(o.account);
    if (!a.identityKey) throw new Error(`Account "${a.name}" has no identity key on record. Use --to <identity key> (brecordx.com shows yours).`);
    owner = a.identityKey;
  }
  if (!owner) throw new Error('Say whose key to seal to: --to <identity key> (connect on brecordx.com to see yours), or --account <name>.');
  if (!isIdentityKey(owner)) throw new Error('--to must be a bWalletX identity key: 66 hex characters starting 02 or 03.');
  const script = o.scriptPath ?? hookScriptPath();
  if (!o.plugin && !existsSync(script)) throw new Error(`The hook script is missing (${script}). Reinstall bwalletx.`);
  const prev = readRecordConfig();
  writeRecordConfig({ owner, paused: false, since: prev?.owner === owner ? prev.since : new Date().toISOString(), ...(o.plugin ? { plugin: true } : {}) });
  const file = o.settingsFile ?? claudeSettingsPath();
  if (!o.plugin) install(hookCommand(o.nodePath ?? process.execPath, script), file);
  return { on: true, owner, settings: o.plugin ? null : file, folder: recordsDir(), changedOwner: !!prev && prev.owner !== owner };
}

/** Remove the hook. Records already made stay where they are. */
export function recordOff(o: { settingsFile?: string } = {}) {
  const file = o.settingsFile ?? claudeSettingsPath();
  return { on: false, removed: uninstall(file), settings: file, folder: recordsDir() };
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

export function recordStatus(o: { settingsFile?: string } = {}) {
  const cfg = readRecordConfig();
  const records = listRecords();
  const refused = listRefused();
  return {
    setUp: !!cfg,
    hookInstalled: isInstalled(o.settingsFile ?? claudeSettingsPath()),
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
