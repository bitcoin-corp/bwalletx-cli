/**
 * Reads Claude Code's session transcript (the JSONL file a hook gets as transcript_path) and turns it into
 * exchanges: what you typed, and the text Claude wrote back. Tool calls, tool output, thinking, hook messages,
 * subagents and compaction summaries are left out.
 *
 * Reading starts at a byte offset (the cursor kept per session), so each Stop reads only what is new, and a turn
 * is never recorded twice.
 */
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

export type Turn = {
  asked: string;
  answered: string;
  /** When the last answer text was written (ISO), or the prompt's time if there is no answer. */
  at: string;
  model?: string;
  /** True when the turn began before the cursor (Claude carried on after a Stop): `asked` is empty. */
  continued?: boolean;
};

/** First read of a session (no cursor yet) looks at most this far back, and records only its last turn. */
export const FIRST_READ_BYTES = 4 * 1024 * 1024;
/** Any later read takes at most this much new text at once; anything older is skipped, not recorded. */
export const MAX_READ_BYTES = 32 * 1024 * 1024;

type Block = { type?: string; text?: string };
type Line = {
  type?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  isCompactSummary?: boolean;
  origin?: { kind?: string } | null;
  timestamp?: string;
  message?: { role?: string; model?: string; content?: string | Block[] };
};

const textOf = (c: string | Block[] | undefined, withImages = false): string => {
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c
    .map((b) => (b?.type === 'text' && typeof b.text === 'string' ? b.text : withImages && b?.type === 'image' ? '[image]' : ''))
    .filter(Boolean)
    .join('\n\n');
};

/** Is this transcript line something the person typed (not a tool result, hook message or summary)? */
export function isHumanPrompt(o: Line): boolean {
  if (o.type !== 'user' || o.isSidechain || o.isMeta || o.isCompactSummary) return false;
  const c = o.message?.content;
  if (Array.isArray(c) && c.some((b) => b?.type === 'tool_result')) return false;
  if ('origin' in o && o.origin) return o.origin.kind === 'human';
  // Older Claude Code without `origin`: a plain user message with text.
  return textOf(c).trim().length > 0;
}

/** Split JSONL text (complete lines only) into turns. */
export function turnsFromLines(lines: string[], now = new Date()): Turn[] {
  const turns: Turn[] = [];
  let cur: Turn | null = null;
  for (const raw of lines) {
    if (!raw.trim()) continue;
    let o: Line;
    try {
      o = JSON.parse(raw) as Line;
    } catch {
      continue;
    }
    if (isHumanPrompt(o)) {
      cur = { asked: textOf(o.message?.content, true), answered: '', at: o.timestamp ?? now.toISOString() };
      turns.push(cur);
      continue;
    }
    if (o.type === 'assistant' && !o.isSidechain) {
      const t = textOf(o.message?.content);
      if (!t.trim()) continue;
      if (!cur) {
        cur = { asked: '', answered: '', at: o.timestamp ?? now.toISOString(), continued: true };
        turns.push(cur);
      }
      cur.answered = cur.answered ? `${cur.answered}\n\n${t}` : t;
      if (o.timestamp) cur.at = o.timestamp;
      if (o.message?.model && !o.message.model.startsWith('<')) cur.model = o.message.model;
    }
  }
  return turns;
}

/**
 * Read the turns after `offset`. Returns the turns and the new cursor (the end of the last complete line).
 * With offset null (first time for this session) only the last turn is returned.
 */
export function readTurns(path: string, offset: number | null, now = new Date()): { turns: Turn[]; end: number } {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    let from = offset ?? Math.max(0, size - FIRST_READ_BYTES);
    if (offset !== null && size < offset) return { turns: [], end: size }; // the file was replaced: start again from its end
    if (size - from > MAX_READ_BYTES) from = size - MAX_READ_BYTES;
    const len = size - from;
    if (len <= 0) return { turns: [], end: from };
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
      const n = readSync(fd, buf, got, len - got, from + got);
      if (n <= 0) break;
      got += n;
    }
    const lastNl = buf.lastIndexOf(0x0a, got - 1);
    if (lastNl < 0) return { turns: [], end: from };
    let text = buf.subarray(0, lastNl + 1).toString('utf8');
    // A read that starts mid-file starts mid-line: drop the partial first line.
    const midLine = (offset === null || from !== offset) && from > 0;
    if (midLine) text = text.slice(text.indexOf('\n') + 1);
    let turns = turnsFromLines(text.split('\n'), now);
    if (offset === null) {
      const last = [...turns].reverse().find((t) => !t.continued);
      turns = last ? [last] : [];
    }
    return { turns, end: from + lastNl + 1 };
  } finally {
    closeSync(fd);
  }
}
