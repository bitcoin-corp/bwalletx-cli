/**
 * Turn recording on or off in Cursor: Cursor's user-level agent hooks live in ~/.cursor/hooks.json
 * ({ "version": 1, "hooks": { "<event>": [ { "command", "timeout" } ] } }; Cursor reloads the file when it changes).
 *
 * Two hooks make a turn: beforeSubmitPrompt gives the prompt you sent (kept, scrubbed, until the answer comes),
 * afterAgentResponse gives the agent's final text; that one seals the pair. Everything else in the file is kept.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { addFlat, editHookFile, flatIsEmpty, hasFlat, hasOurHook, stripFlat, stripHookFile } from './hookFiles.js';

export const CURSOR_EVENTS = ['beforeSubmitPrompt', 'afterAgentResponse'];

/** ~/.cursor (os.homedir follows HOME). */
export const cursorDir = () => join(homedir(), '.cursor');
export const cursorHooksPath = () => join(cursorDir(), 'hooks.json');

export const isInstalled = (file = cursorHooksPath()): boolean => hasOurHook(file, hasFlat);

export function install(command: string, file = cursorHooksPath(), now = new Date()) {
  editHookFile(file, addFlat(CURSOR_EVENTS, command, 15), hasFlat, now);
}

export const uninstall = (file = cursorHooksPath(), now = new Date()): boolean => stripHookFile(file, stripFlat, flatIsEmpty, now);
