/**
 * The only two Ollama calls the worker makes: list the models the provider pulled (GET /api/tags), and chat with
 * one of them (POST /api/chat, streamed). Nothing else: no pull, no create, no delete, no shell, no files.
 */
import { ALLOWED_MODELS, isAllowedModel } from './allowlist.js';

export type LocalModel = { name: string; digest: string };
export type ModelList = { all: LocalModel[]; allowed: LocalModel[] };

export class OllamaUnavailable extends Error {}

const base = (url: string) => url.replace(/\/+$/, '');

export const HOW_TO = [
  'bComputeX runs jobs through Ollama, which you install and control yourself:',
  '  1. Install Ollama: https://ollama.com/download',
  '  2. Pull a model we run, e.g.:  ollama pull llama3.2:3b',
  `     (any of: ${ALLOWED_MODELS.join(', ')})`,
  '  3. Run this again:  bwalletx compute start',
].join('\n');

export async function listModels(ollama: string, timeoutMs = 5000): Promise<ModelList> {
  let res: Response;
  try {
    res = await fetch(`${base(ollama)}/api/tags`, { signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new OllamaUnavailable(`Ollama is not answering at ${ollama}.`);
  }
  if (!res.ok) throw new OllamaUnavailable(`Ollama at ${ollama} answered ${res.status}.`);
  const j = (await res.json().catch(() => null)) as { models?: { name?: unknown; model?: unknown; digest?: unknown }[] } | null;
  const all: LocalModel[] = [];
  for (const m of Array.isArray(j?.models) ? j.models : []) {
    const name = typeof m.name === 'string' ? m.name : typeof m.model === 'string' ? m.model : null;
    if (name) all.push({ name, digest: typeof m.digest === 'string' ? m.digest : '' });
  }
  return { all, allowed: all.filter((m) => isAllowedModel(m.name)) };
}

export type ChatRequest = {
  model: string;
  messages: { role: string; content: string }[];
  numPredict: number;
  temperature?: number;
  seed?: number;
};
export type ChatResult = { text: string; promptEvalCount: number; evalCount: number; evalDurationNs: number | null };

/** Streams a chat; `onText` gets each piece as it comes. Rejects on an HTTP error, an error line, or abort. */
export async function chat(ollama: string, req: ChatRequest, onText: (t: string) => void, signal: AbortSignal): Promise<ChatResult> {
  const options: Record<string, number> = { num_predict: req.numPredict };
  if (req.temperature !== undefined) options.temperature = req.temperature;
  if (req.seed !== undefined) options.seed = req.seed;
  const res = await fetch(`${base(ollama)}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: req.model, messages: req.messages, stream: true, options }),
    signal,
  });
  if (!res.ok || !res.body) {
    const body = await res.text().catch(() => '');
    let msg = body;
    try {
      msg = (JSON.parse(body) as { error?: string }).error ?? body;
    } catch {}
    throw new Error(`Ollama answered ${res.status}${msg ? `: ${msg.slice(0, 200)}` : ''}`);
  }
  let text = '';
  let final: Record<string, unknown> | null = null;
  const decoder = new TextDecoder();
  let buf = '';
  const line = (l: string) => {
    if (!l.trim()) return;
    const j = JSON.parse(l) as { error?: unknown; message?: { content?: unknown }; done?: unknown };
    if (j.error) throw new Error(`Ollama: ${String(j.error).slice(0, 200)}`);
    const piece = typeof j.message?.content === 'string' ? j.message.content : '';
    if (piece) {
      text += piece;
      onText(piece);
    }
    if (j.done === true) final = j as Record<string, unknown>;
  };
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(chunk, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      line(buf.slice(0, i));
      buf = buf.slice(i + 1);
    }
  }
  line(buf + decoder.decode());
  if (!final) throw new Error('Ollama ended the answer early');
  const f = final as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
  return { text, promptEvalCount: n(f.prompt_eval_count) ?? 0, evalCount: n(f.eval_count) ?? 0, evalDurationNs: n(f.eval_duration) };
}
