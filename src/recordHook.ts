#!/usr/bin/env node
/**
 * The bRecordX hook as its own small program, so each turn starts only the recorder, not the whole CLI.
 * `bwalletx record on` points Claude Code's Stop hook here (src/record/hook.ts), and Cursor's and Codex's hooks here
 * with `cursor` or `codex` after the mark (src/record/sources.ts).
 */
import './quiet.js';

const source = process.argv.slice(2).find((a) => a === 'cursor' || a === 'codex');
if (source) {
  const { sourceHookMain } = await import('./record/sources.js');
  await sourceHookMain(source);
} else {
  const { hookMain } = await import('./record/hook.js');
  await hookMain();
}
