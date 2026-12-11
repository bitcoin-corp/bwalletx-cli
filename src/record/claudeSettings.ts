/**
 * Turn recording on or off in Claude Code: adds (or removes) one Stop hook in the user's Claude Code settings,
 * ~/.claude/settings.json (CLAUDE_CONFIG_DIR moves it). Everything else in the file is kept as it was; a copy of
 * the old file is saved next to it first. Our hook is the one whose command contains HOOK_MARK.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const HOOK_MARK = 'bwalletx-record-hook';

type HookCmd = { type?: string; command?: string; timeout?: number };
type HookGroup = { matcher?: string; hooks?: HookCmd[] };
type Settings = { hooks?: Record<string, HookGroup[] | undefined>; [k: string]: unknown };

export const claudeSettingsPath = (env: Record<string, string | undefined> = process.env) =>
  join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json');

const q = (s: string) => `"${s.replace(/(["\\$`])/g, '\\$1')}"`;
/** The hook command: this Node running this install's hook script. The mark is passed as an argument so we can find it again. */
export const hookCommand = (nodePath: string, scriptPath: string) => `${q(nodePath)} ${q(scriptPath)} ${HOOK_MARK}`;

const isOurs = (h: HookCmd) => typeof h?.command === 'string' && h.command.includes(HOOK_MARK);

function read(file: string): Settings {
  if (!existsSync(file)) return {};
  const text = readFileSync(file, 'utf8');
  if (!text.trim()) return {};
  try {
    const s = JSON.parse(text) as unknown;
    if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error('not an object');
    return s as Settings;
  } catch {
    throw new Error(`${file} is not valid JSON, so it was left alone. Fix it, then run this again.`);
  }
}

function write(file: string, s: Settings, now = new Date()) {
  mkdirSync(dirname(file), { recursive: true });
  if (existsSync(file)) copyFileSync(file, `${file}.bwalletx-backup-${now.toISOString().replace(/[:.]/g, '-')}`);
  writeFileSync(file, JSON.stringify(s, null, 2) + '\n');
}

/** Remove our hook from a settings object (in place). Returns how many were removed. */
function strip(s: Settings): number {
  let removed = 0;
  for (const [event, groups] of Object.entries(s.hooks ?? {})) {
    if (!Array.isArray(groups)) continue;
    const kept: HookGroup[] = [];
    for (const g of groups) {
      const hooks = Array.isArray(g?.hooks) ? g.hooks : [];
      const left = hooks.filter((h) => !isOurs(h));
      removed += hooks.length - left.length;
      if (left.length || !hooks.length) kept.push(left.length === hooks.length ? g : { ...g, hooks: left });
    }
    if (kept.length) s.hooks![event] = kept;
    else delete s.hooks![event];
  }
  if (s.hooks && !Object.keys(s.hooks).length) delete s.hooks;
  return removed;
}

export function isInstalled(file = claudeSettingsPath()): boolean {
  try {
    const s = read(file);
    return Object.values(s.hooks ?? {}).some((gs) => Array.isArray(gs) && gs.some((g) => (g?.hooks ?? []).some(isOurs)));
  } catch {
    return false;
  }
}

/** Add our Stop hook (replacing an older one of ours). */
export function install(command: string, file = claudeSettingsPath(), now = new Date()) {
  const s = read(file);
  strip(s);
  s.hooks ??= {};
  const stop = Array.isArray(s.hooks.Stop) ? s.hooks.Stop : [];
  stop.push({ hooks: [{ type: 'command', command, timeout: 15 }] });
  s.hooks.Stop = stop;
  write(file, s, now);
}

/** Remove our hook. Returns false when there was none (the file is then left untouched). */
export function uninstall(file = claudeSettingsPath(), now = new Date()): boolean {
  if (!existsSync(file)) return false;
  const s = read(file);
  if (!strip(s)) return false;
  write(file, s, now);
  return true;
}
