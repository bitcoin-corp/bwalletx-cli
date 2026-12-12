/**
 * A job from the bComputeX API is untrusted data. It is checked here, field by field, before Ollama is called:
 * only an allowlisted model this machine has, only plain chat messages, within the size and token limits.
 * Anything else is refused and reported to the API as failed, without ever reaching Ollama.
 */
import { JOB_LIMITS, ROLES, isAllowedModel } from './allowlist.js';

export type Role = (typeof ROLES)[number];
export type Message = { role: Role; content: string };
export type Job = { id: string; kind: 'llm.chat'; model: string; messages: Message[]; maxTokens: number; temperature?: number; seed?: number };
export type Checked = { ok: true; job: Job } | { ok: false; id: string | null; reason: string };

/** Job ids go into URL paths, so they must be plain. */
export const JOB_ID = /^[A-Za-z0-9_-]{1,128}$/;

const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const INT32 = 2 ** 31;

export function validateJob(raw: unknown, localModels: readonly string[]): Checked {
  if (!plain(raw)) return { ok: false, id: null, reason: 'job is not an object' };
  const id = typeof raw.id === 'string' && JOB_ID.test(raw.id) ? raw.id : null;
  const no = (reason: string): Checked => ({ ok: false, id, reason });
  if (!id) return no('job id missing or not plain');
  if (raw.kind !== 'llm.chat') return no(`unsupported kind: ${String(raw.kind).slice(0, 40)}`);
  if (typeof raw.model !== 'string') return no('model missing');
  if (!isAllowedModel(raw.model)) return no(`model not on the allowlist: ${raw.model.slice(0, 60)}`);
  if (!localModels.includes(raw.model)) return no(`model not on this machine: ${raw.model}`);
  const maxTokens = raw.maxTokens;
  if (typeof maxTokens !== 'number' || !Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > JOB_LIMITS.maxTokens)
    return no(`maxTokens must be a whole number from 1 to ${JOB_LIMITS.maxTokens}`);
  const input = raw.input;
  if (!plain(input)) return no('input missing');
  const msgs = input.messages;
  if (!Array.isArray(msgs) || msgs.length < 1) return no('input.messages must be a non-empty array');
  if (msgs.length > JOB_LIMITS.maxMessages) return no(`too many messages (most ${JOB_LIMITS.maxMessages})`);
  const messages: Message[] = [];
  for (const m of msgs) {
    if (!plain(m)) return no('each message must be an object');
    for (const k of Object.keys(m)) if (k !== 'role' && k !== 'content') return no(`message field not allowed: ${k.slice(0, 40)}`);
    if (typeof m.role !== 'string' || !(ROLES as readonly string[]).includes(m.role)) return no('message role must be system, user or assistant');
    if (typeof m.content !== 'string') return no('message content must be text');
    messages.push({ role: m.role as Role, content: m.content });
  }
  if (Buffer.byteLength(JSON.stringify(messages)) > JOB_LIMITS.maxInputBytes) return no(`messages are over ${JOB_LIMITS.maxInputBytes / 1000} kB`);
  const job: Job = { id, kind: 'llm.chat', model: raw.model, messages, maxTokens };
  const t = input.temperature;
  if (t !== undefined && t !== null) {
    if (typeof t !== 'number' || !Number.isFinite(t) || t < 0 || t > 2) return no('temperature must be a number from 0 to 2');
    job.temperature = t;
  }
  const s = input.seed;
  if (s !== undefined && s !== null) {
    if (typeof s !== 'number' || !Number.isInteger(s) || s < -INT32 || s >= INT32) return no('seed must be a whole number (32-bit)');
    job.seed = s;
  }
  return { ok: true, job };
}
