/**
 * Turn recording on or off in Claude Code: adds (or removes) one Stop hook in the user's Claude Code settings,
 * ~/.claude/settings.json (CLAUDE_CONFIG_DIR moves it). Everything else in the file is kept as it was; a copy of
 * the old file is saved next to it first. Our hook is the one whose command contains HOOK_MARK.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { addGrouped, editHookFile, groupedIsEmpty, hasGrouped, hasOurHook, stripGrouped, stripHookFile } from './hookFiles.js';

export { HOOK_MARK, hookCommand } from './hookFiles.js';

export const claudeDir = (env: Record<string, string | undefined> = process.env) => env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
export const claudeSettingsPath = (env: Record<string, string | undefined> = process.env) => join(claudeDir(env), 'settings.json');

export const isInstalled = (file = claudeSettingsPath()): boolean => hasOurHook(file, hasGrouped);

/** Add our Stop hook (replacing an older one of ours). */
export function install(command: string, file = claudeSettingsPath(), now = new Date()) {
  editHookFile(file, addGrouped(['Stop'], command, 15), hasGrouped, now);
}

/** Remove our hook. Returns false when there was none (the file is then left untouched). */
export const uninstall = (file = claudeSettingsPath(), now = new Date()): boolean => stripHookFile(file, stripGrouped, groupedIsEmpty, now);
