#!/usr/bin/env node
/**
 * The bRecordX Claude Code hook as its own small program, so each turn starts only the recorder, not the whole CLI.
 * `bwalletx record on` points Claude Code's Stop hook here. See src/record/hook.ts.
 */
import './quiet.js';
import { hookMain } from './record/hook.js';

await hookMain();
