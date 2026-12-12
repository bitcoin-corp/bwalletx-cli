/**
 * bComputeX (bcomputex.com) v1: what a provider's machine will run. Jobs are data, never code: a job is a chat
 * prompt for one of these Ollama models, which the provider pulled themselves (`ollama pull`). The server also
 * checks each model's digest; this list is the worker's own gate, so a buyer can never ask for anything else.
 */
export const ALLOWED_MODELS = ['llama3.2:3b', 'llama3.1:8b', 'qwen2.5:0.5b', 'qwen2.5:7b', 'mistral:7b', 'gemma2:9b'] as const;
export type AllowedModel = (typeof ALLOWED_MODELS)[number];

export const isAllowedModel = (m: unknown): m is AllowedModel => typeof m === 'string' && (ALLOWED_MODELS as readonly string[]).includes(m);

/** Limits every job must fit, checked before Ollama is called. */
export const JOB_LIMITS = {
  /** most output tokens a job may ask for (Ollama num_predict) */
  maxTokens: 4096,
  /** most bytes of messages (as JSON) a job may carry */
  maxInputBytes: 200_000,
  /** most messages in one job */
  maxMessages: 256,
  /** a job that takes longer than this is stopped and reported failed */
  timeoutMs: 120_000,
} as const;

export const ROLES = ['system', 'user', 'assistant'] as const;

export const DEFAULT_API = 'https://api.bcomputex.com';
export const DEFAULT_OLLAMA = 'http://127.0.0.1:11434';
export const PAIR_PAGE = 'https://bcomputex.com/pair';
