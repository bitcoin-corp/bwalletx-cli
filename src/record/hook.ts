/**
 * The Claude Code Stop hook: after each turn, seal what you asked and what Claude answered.
 *
 * It must never get in the way of the session. It prints nothing, always exits 0, and gives up quietly on anything
 * unexpected (bad input, no transcript, recording paused or not set up). Nothing leaves this machine: records are
 * sealed to the owner's identity key and saved under ~/.bwalletx/records.
 */
import { basename } from 'node:path';
import { statSync } from 'node:fs';
import { seal, type RecordBody } from './seal.js';
import { scrub } from './scrub.js';
import { readTurns } from './transcript.js';
import { lockSession, logError, logRefused, readCursor, readRecordConfig, saveRecord, writeCursor } from './store.js';

export const TOOL = 'Claude Code';

export type HookInput = { session_id?: unknown; transcript_path?: unknown; cwd?: unknown; hook_event_name?: unknown };
export type HookResult = { recorded: number; refused: number; skipped?: string };

const merge = (a: Record<string, number>, b: Record<string, number>) => {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = (out[k] ?? 0) + v;
  return out;
};

export async function recordFromHook(input: HookInput, now = () => new Date()): Promise<HookResult> {
  const cfg = readRecordConfig();
  if (!cfg) return { recorded: 0, refused: 0, skipped: 'not set up' };
  const session = typeof input.session_id === 'string' && input.session_id ? input.session_id.slice(0, 200) : null;
  const transcript = typeof input.transcript_path === 'string' ? input.transcript_path : null;
  if (!session || !transcript || !transcript.endsWith('.jsonl')) return { recorded: 0, refused: 0, skipped: 'no transcript' };
  try {
    if (!statSync(transcript).isFile()) return { recorded: 0, refused: 0, skipped: 'no transcript' };
  } catch {
    return { recorded: 0, refused: 0, skipped: 'no transcript' };
  }

  const release = lockSession(session);
  if (!release) return { recorded: 0, refused: 0, skipped: 'busy' };
  try {
    return await recordTurns(cfg, session, transcript, input, now);
  } finally {
    release();
  }
}

async function recordTurns(cfg: { owner: string; paused?: boolean }, session: string, transcript: string, input: HookInput, now: () => Date): Promise<HookResult> {
  const { turns, end } = readTurns(transcript, readCursor(session, transcript), now());
  if (cfg.paused) {
    // Move past what was said while paused, so resuming never records it.
    writeCursor(session, transcript, end);
    return { recorded: 0, refused: 0, skipped: 'paused' };
  }
  const project = typeof input.cwd === 'string' && input.cwd ? basename(input.cwd).slice(0, 120) : undefined;
  let recorded = 0;
  let refused = 0;
  for (const t of turns) {
    if (!t.asked.trim() && !t.answered.trim()) continue;
    const a = scrub(t.asked);
    const b = scrub(t.answered);
    const why = a.refused ?? b.refused;
    if (why) {
      logRefused(`contained ${why}`, TOOL, now());
      refused++;
      continue;
    }
    const redacted = merge(a.redacted, b.redacted);
    const body: RecordBody = {
      v: 1,
      tool: TOOL,
      asked: t.continued ? '[carried on from the turn before]' : a.text,
      answered: b.text,
      at: t.at,
      ...(t.model ? { model: t.model } : {}),
      ...(project ? { project } : {}),
      session,
      ...(Object.keys(redacted).length ? { redacted } : {}),
    };
    saveRecord(await seal(cfg.owner, body, now()), TOOL);
    recorded++;
  }
  writeCursor(session, transcript, end);
  return { recorded, refused };
}

/** Read the hook's JSON from stdin (at most 1 MB, at most `ms`). */
export function readStdin(ms = 3000): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const done = () => {
      clearTimeout(t);
      process.stdin.removeAllListeners();
      process.stdin.pause();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const t = setTimeout(done, ms);
    process.stdin.on('data', (c: Buffer) => {
      size += c.length;
      if (size <= 1024 * 1024) chunks.push(c);
    });
    process.stdin.on('end', done);
    process.stdin.on('error', done);
  });
}

/** Entry point for the hook process: never throws, never prints, always exits 0. */
export async function hookMain(budgetMs = 10_000) {
  const timer = setTimeout(() => process.exit(0), budgetMs);
  try {
    const raw = await readStdin();
    let input: HookInput;
    try {
      input = JSON.parse(raw || '{}') as HookInput;
    } catch {
      throw new Error('Claude Code hook: the input was not JSON'); // not the parser's message: it quotes the input
    }
    await recordFromHook(input);
  } catch (e) {
    logError(e); // never in the way of the session: `bwalletx record status` shows it
  } finally {
    clearTimeout(timer);
    process.exitCode = 0;
  }
}
