/**
 * The Cursor and Codex hooks: each hands us a turn in two halves.
 *
 *   Cursor (~/.cursor/hooks.json, JSON on stdin)
 *     beforeSubmitPrompt   { conversation_id, generation_id, prompt, model, workspace_roots, … }
 *     afterAgentResponse   { conversation_id, generation_id, text, model, workspace_roots, … }
 *   Codex ($CODEX_HOME/hooks.json, JSON on stdin)
 *     UserPromptSubmit     { session_id, turn_id, prompt, cwd, model, … }
 *     Stop                 { session_id, turn_id, last_assistant_message, cwd, model, … }
 *
 * The prompt half is scrubbed and kept (store.ts: pending/) until the answer half arrives; then both are scrubbed,
 * sealed and saved exactly like a Claude Code turn. Same rules as the Claude Code hook: nothing on stdout but the
 * small reply each tool expects, always exit 0, give up after a few seconds, failures go to records/errors.log.
 */
import { writeSync } from 'node:fs';
import { basename } from 'node:path';
import { seal, type RecordBody } from './seal.js';
import { scrub } from './scrub.js';
import { readStdin } from './hook.js';
import { lockSession, logError, logRefused, readRecordConfig, saveRecord, savePending, takePending } from './store.js';

export type Source = 'cursor' | 'codex';
export const SOURCES: Source[] = ['cursor', 'codex'];
export const SOURCE_TOOL: Record<Source, string> = { cursor: 'Cursor', codex: 'Codex' };

/** One half of a turn, as read from a hook's input. */
export type Half = { kind: 'prompt' | 'answer'; session: string; turn: string; text: string; model?: string; project?: string };

const str = (v: unknown, max = 200) => (typeof v === 'string' && v ? v.slice(0, max) : undefined);
const projectOf = (dir: unknown) => (typeof dir === 'string' && dir ? basename(dir).slice(0, 120) || undefined : undefined);

export function parseCursor(i: Record<string, unknown>): Half | null {
  const event = i.hook_event_name;
  const session = str(i.conversation_id);
  if (!session) return null;
  const roots = Array.isArray(i.workspace_roots) ? i.workspace_roots : [];
  const base = { session, turn: str(i.generation_id) ?? '', model: str(i.model_id, 120) ?? str(i.model, 120), project: projectOf(roots[0]) };
  if (event === 'beforeSubmitPrompt') return { kind: 'prompt', text: typeof i.prompt === 'string' ? i.prompt : '', ...base };
  if (event === 'afterAgentResponse') return { kind: 'answer', text: typeof i.text === 'string' ? i.text : '', ...base };
  return null;
}

export function parseCodex(i: Record<string, unknown>): Half | null {
  const event = i.hook_event_name;
  const session = str(i.session_id);
  if (!session) return null;
  const base = { session, turn: str(i.turn_id) ?? '', model: str(i.model, 120), project: projectOf(i.cwd) };
  if (event === 'UserPromptSubmit') return { kind: 'prompt', text: typeof i.prompt === 'string' ? i.prompt : '', ...base };
  if (event === 'Stop') return { kind: 'answer', text: typeof i.last_assistant_message === 'string' ? i.last_assistant_message : '', ...base };
  return null;
}

export const parseHalf = (source: Source, input: Record<string, unknown>) => (source === 'cursor' ? parseCursor(input) : parseCodex(input));

const merge = (a: Record<string, number>, b: Record<string, number>) => {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = (out[k] ?? 0) + v;
  return out;
};

export type SourceResult = { recorded: number; refused: number; kept?: boolean; skipped?: string };

/** Handle one hook call from Cursor or Codex. */
export async function recordFromSource(source: Source, input: Record<string, unknown>, now = () => new Date()): Promise<SourceResult> {
  const cfg = readRecordConfig();
  if (!cfg) return { recorded: 0, refused: 0, skipped: 'not set up' };
  const half = parseHalf(source, input);
  if (!half) return { recorded: 0, refused: 0, skipped: 'not a turn' };
  const tool = SOURCE_TOOL[source];
  const key = `${source}\n${half.session}\n${half.turn}`;

  if (half.kind === 'prompt') {
    if (cfg.paused) {
      // Mark the turn, so an answer that comes after `resume` is not recorded either.
      savePending(key, { at: now().toISOString(), text: '', redacted: {}, paused: true });
      return { recorded: 0, refused: 0, skipped: 'paused' };
    }
    const s = scrub(half.text);
    savePending(key, { at: now().toISOString(), text: s.refused ? '' : s.text, redacted: s.redacted, ...(s.refused ? { refused: s.refused } : {}) });
    return { recorded: 0, refused: 0, kept: true };
  }

  const release = lockSession(key);
  if (!release) return { recorded: 0, refused: 0, skipped: 'busy' };
  try {
    const asked = takePending(key); // taken even when paused, so a prompt from before the pause never turns up later
    if (cfg.paused || asked?.paused) return { recorded: 0, refused: 0, skipped: 'paused' };
    if (!asked && !half.text.trim()) return { recorded: 0, refused: 0, skipped: 'empty' };
    const b = scrub(half.text);
    const why = asked?.refused ?? b.refused;
    if (why) {
      logRefused(`contained ${why}`, tool, now());
      return { recorded: 0, refused: 1 };
    }
    const redacted = merge(asked?.redacted ?? {}, b.redacted);
    const body: RecordBody = {
      v: 1,
      tool,
      asked: asked ? asked.text : '[carried on from the turn before]',
      answered: b.text,
      at: now().toISOString(),
      ...(half.model ? { model: half.model } : {}),
      ...(half.project ? { project: half.project } : {}),
      session: half.session,
      ...(Object.keys(redacted).length ? { redacted } : {}),
    };
    saveRecord(await seal(cfg.owner, body, now()), tool);
    return { recorded: 1, refused: 0 };
  } finally {
    release();
  }
}

/**
 * What each tool should read on stdout. Cursor: beforeSubmitPrompt goes ahead on {"continue": true}; other events
 * take an empty object. Codex: Stop expects JSON ({} changes nothing); UserPromptSubmit treats any text as extra
 * context for the model, so it gets nothing at all.
 */
export function replyFor(source: Source, event: unknown): string {
  if (source === 'cursor') return event === 'afterAgentResponse' ? '{}\n' : '{"continue":true}\n';
  return event === 'Stop' ? '{}\n' : '';
}

/** Entry point for the hook process: prints only the reply, never throws, always exits 0. */
export async function sourceHookMain(source: Source, budgetMs = 10_000) {
  const timer = setTimeout(() => process.exit(0), budgetMs);
  let replied = false;
  const reply = (event: unknown) => {
    if (replied) return;
    replied = true;
    const r = replyFor(source, event);
    if (r) writeSync(1, r);
  };
  try {
    const raw = await readStdin();
    let input: Record<string, unknown>;
    try {
      input = JSON.parse(raw || '{}') as Record<string, unknown>;
    } catch {
      // Not the parser's message: it quotes the input, and the input holds the prompt.
      throw new Error(`${SOURCE_TOOL[source]} hook: the input was not JSON`);
    }
    reply(input?.hook_event_name);
    await recordFromSource(source, input && typeof input === 'object' ? input : {});
  } catch (e) {
    logError(e); // `bwalletx record status` shows it
  } finally {
    try {
      reply(undefined);
    } catch {
      // stdout closed: nothing to tell
    }
    clearTimeout(timer);
    process.exitCode = 0;
  }
}
