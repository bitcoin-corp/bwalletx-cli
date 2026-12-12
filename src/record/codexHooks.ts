/**
 * Turn recording on or off in the OpenAI Codex CLI, through Codex lifecycle hooks in $CODEX_HOME/hooks.json
 * (~/.codex/hooks.json), the same shape as Claude Code's: { "hooks": { "Event": [ { "hooks": [ { "type",
 * "command", "timeout" } ] } ] } }.
 *
 * UserPromptSubmit gives the prompt (kept, scrubbed, until the answer comes); Stop gives last_assistant_message and
 * seals the pair. Codex's single `notify` setting in config.toml is never touched, so a notifier you already have
 * keeps working. Codex runs a new or changed hook only after you trust it once in `/hooks`.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { addGrouped, editHookFile, groupedIsEmpty, hasGrouped, hasOurHook, stripGrouped, stripHookFile } from './hookFiles.js';

export const CODEX_EVENTS = ['UserPromptSubmit', 'Stop'];

export const codexDir = (env: Record<string, string | undefined> = process.env) => env.CODEX_HOME || join(homedir(), '.codex');
export const codexHooksPath = (env: Record<string, string | undefined> = process.env) => join(codexDir(env), 'hooks.json');

export const isInstalled = (file = codexHooksPath()): boolean => hasOurHook(file, hasGrouped);

export function install(command: string, file = codexHooksPath(), now = new Date()) {
  editHookFile(file, addGrouped(CODEX_EVENTS, command, 15), hasGrouped, now);
}

export const uninstall = (file = codexHooksPath(), now = new Date()): boolean => stripHookFile(file, stripGrouped, groupedIsEmpty, now);

/**
 * Does config.toml switch hooks off (`hooks = false`, or the older `codex_hooks = false`, under [features])?
 * Read only, line by line: we never write config.toml.
 */
export function hooksDisabled(configFile = join(codexDir(), 'config.toml')): boolean {
  if (!existsSync(configFile)) return false;
  let table = '';
  for (const raw of readFileSync(configFile, 'utf8').split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '').trim();
    const t = /^\[\s*([^\]]+?)\s*\]$/.exec(line);
    if (t) {
      table = t[1];
      continue;
    }
    if (table === 'features' && /^(?:codex_)?hooks\s*=\s*false$/.test(line)) return true;
    if (table === '' && /^features\.(?:codex_)?hooks\s*=\s*false$/.test(line)) return true;
  }
  return false;
}
