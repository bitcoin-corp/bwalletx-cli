/**
 * The bComputeX provider worker: pair this machine once, then long-poll the API for jobs and run each one through
 * the provider's own Ollama. Outbound HTTPS only, so it works behind a home router. It holds a machine token, never
 * a wallet key: payments go from the buyer straight to the provider's bWalletX paymail.
 */
import { PAIR_PAGE, JOB_LIMITS } from './allowlist.js';
import { ApiError, MachineRemoved, call } from './api.js';
import type { Hardware } from './hardware.js';
import { validateJob, type Job } from './job.js';
import { chat, listModels, type LocalModel } from './ollama.js';
import { openSealedJob, sealAnswer } from './sealed.js';
import type { PrivateKey } from '@bsv/sdk';
import { forgetComputeConfig, writeComputeConfig, type ComputeConfig } from './store.js';

type Log = (line: string) => void;

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });

/** 1 s, 2 s, 4 s … up to 30 s, each with ±50% jitter so many workers never retry in step. */
export const backoffMs = (failures: number, minMs = 1000, maxMs = 30_000, rand = Math.random) =>
  Math.round(Math.min(maxMs, minMs * 2 ** Math.max(0, failures - 1)) * (0.5 + rand()));

const PLAIN_ID = /^[A-Za-z0-9_-]{1,128}$/;

// ---------------------------------------------------------------- pairing

export type PairOptions = {
  api: string;
  name: string;
  hardware: Hardware;
  models: LocalModel[];
  /** 'sealed': this machine sells only Sealed jobs, for life (docs/SEALED.md in bcomputex-api) */
  mode?: 'open' | 'sealed';
  log?: Log;
  /** how often to ask whether the code was entered (3 s) */
  pollMs?: number;
  signal?: AbortSignal;
};

/**
 * POST /v1/machines/pair, show the code, then poll GET /v1/machines/pair/:pairId until the provider enters it on
 * bcomputex.com/pair. Saves { api, machineId, token } to ~/.bwalletx/compute.json (mode 600).
 */
export async function pairMachine(o: PairOptions): Promise<ComputeConfig> {
  const log = o.log ?? console.log;
  const { data } = await call<{ pairId?: unknown; code?: unknown; expiresAt?: unknown }>(o.api, '/v1/machines/pair', {
    body: { name: o.name, hardware: o.hardware, models: o.models, ...(o.mode === 'sealed' ? { mode: 'sealed' } : {}) },
    signal: o.signal,
  });
  const pairId = typeof data?.pairId === 'string' && PLAIN_ID.test(data.pairId) ? data.pairId : null;
  const code = typeof data?.code === 'string' && /^[A-Za-z0-9-]{1,32}$/.test(data.code) ? data.code : null;
  if (!pairId || !code) throw new Error('The bComputeX API sent a pairing answer this worker does not understand.');
  const expiresAt = typeof data?.expiresAt === 'string' || typeof data?.expiresAt === 'number' ? new Date(data.expiresAt).getTime() : NaN;
  log(`\nOpen bcomputex.com/pair and enter ${code}`);
  log(`  (or open ${PAIR_PAGE}?code=${encodeURIComponent(code)})`);
  log(Number.isFinite(expiresAt) ? `The code works until ${new Date(expiresAt).toLocaleTimeString()}. Waiting…` : 'Waiting…');
  const expired = () => new Error('The pairing code expired before it was entered. Run `bwalletx compute start` again for a new code.');
  let failures = 0;
  let toldBusy = false;
  for (;;) {
    await sleep(o.pollMs ?? 3000, o.signal);
    if (o.signal?.aborted) throw new Error('Pairing stopped.');
    // Past the code's expiry, stop only if our last check got a clear "waiting". If the API was refusing our checks
    // (busy, offline), the code may have been entered meanwhile and our token is still waiting on the server, so keep
    // asking until it answers, for up to an hour.
    if (Number.isFinite(expiresAt) && Date.now() > expiresAt + 5000 && (!failures || Date.now() > expiresAt + 3600_000)) throw expired();
    let r: { status: number; data: { status?: unknown; machineId?: unknown; token?: unknown } | null };
    try {
      r = await call(o.api, `/v1/machines/pair/${encodeURIComponent(pairId)}`, { signal: o.signal });
      failures = 0;
    } catch (e) {
      if (e instanceof ApiError && (e.status === 404 || e.status === 410)) throw expired();
      if (o.signal?.aborted) throw new Error('Pairing stopped.');
      if (!toldBusy) { toldBusy = true; log(`The bComputeX API isn't answering right now${e instanceof ApiError ? ` (${e.status})` : ''}. Still waiting; if you already entered the code, this computer picks it up as soon as the API answers.`); }
      await sleep(backoffMs(++failures, Math.min(o.pollMs ?? 1000, 1000)), o.signal);
      continue;
    }
    const s = r.data?.status;
    if (s === 'expired') throw expired();
    if (s === 'claimed') {
      const { machineId, token } = r.data ?? {};
      if (typeof machineId !== 'string' || !machineId || typeof token !== 'string' || token.length < 16)
        throw new Error('The bComputeX API said the code was entered but sent no machine token.');
      const c: ComputeConfig = { v: 1, api: o.api, machineId, token, name: o.name, pairedAt: new Date().toISOString(), ...(o.mode === 'sealed' ? { mode: 'sealed' as const } : {}) };
      writeComputeConfig(c);
      log(`Paired: machine ${machineId}.`);
      return c;
    }
  }
}

// ---------------------------------------------------------------- the worker loop

export type WorkerOptions = {
  config: ComputeConfig;
  ollama: string;
  /** allowlisted models this machine has, with digests (from listModels().allowed) */
  models: LocalModel[];
  concurrency?: number;
  log?: Log;
  /** how often streamed text is sent to the API (250 ms) */
  deltaMs?: number;
  /** a job running longer than this is stopped and reported failed (120 s) */
  jobTimeoutMs?: number;
  /** client-side limit on one long-poll; the API answers within 25 s (35 s) */
  pollTimeoutMs?: number;
  /** after an empty poll that came back faster than this, wait the rest (1 s): never spin on a fast 204 */
  idleMs?: number;
  /** how often to re-read Ollama's model list, so a newly pulled model gets jobs (5 min) */
  refreshModelsMs?: number;
  backoff?: { minMs: number; maxMs: number };
  /**
   * Sealed mode: the enclave key (in memory only). Jobs arrive sealed to it and answers go back sealed to each
   * buyer's per-job key; no plain text ever goes to the API. Plain jobs are refused.
   */
  sealed?: { key: PrivateKey };
  /** Sealed mode sends no text while a job runs, only a keep-alive this often (10 s) */
  keepAliveMs?: number;
};

export type WorkerExit = { reason: 'stopped' | 'removed'; done: number; failed: number; refused: number };

export type Worker = {
  /** Stop taking jobs; jobs in hand get `graceMs` to finish, then are stopped and reported failed. Twice = now. */
  stop: (graceMs?: number) => void;
  finished: Promise<WorkerExit>;
  running: () => number;
};

class JobStop extends Error {}

export function startWorker(o: WorkerOptions): Worker {
  const log = o.log ?? console.log;
  const { api, token } = o.config;
  const concurrency = Math.max(1, Math.floor(o.concurrency ?? 1));
  const deltaMs = o.deltaMs ?? 250;
  const jobTimeoutMs = o.jobTimeoutMs ?? JOB_LIMITS.timeoutMs;
  const min = o.backoff?.minMs ?? 1000;
  const max = o.backoff?.maxMs ?? 30_000;
  let models = o.models;
  let modelsAt = Date.now();

  const active = new Map<string, { abort: AbortController; p: Promise<void> }>();
  const side = new Set<Promise<void>>();
  const stopCtl = new AbortController();
  let pollAbort: AbortController | null = null;
  let stopping = false;
  let removed = false;
  let graceTimer: NodeJS.Timeout | null = null;
  const stats = { done: 0, failed: 0, refused: 0 };

  const abortAll = (why: string) => {
    for (const a of active.values()) a.abort.abort(new JobStop(why));
  };

  const onRemoved = () => {
    if (removed) return;
    removed = true;
    stopping = true;
    forgetComputeConfig(token);
    log('This machine was removed on bcomputex.com (the API refused its token). The token file is deleted.');
    log('To offer this machine again: bwalletx compute start');
    stopCtl.abort();
    pollAbort?.abort();
    abortAll('machine removed');
  };

  const stop = (graceMs = 15_000) => {
    if (stopping) {
      abortAll('the provider stopped the worker');
      return;
    }
    stopping = true;
    stopCtl.abort();
    pollAbort?.abort();
    if (active.size && graceMs > 0) {
      log(`Stopping: finishing ${active.size} job${active.size === 1 ? '' : 's'} in hand (up to ${Math.round(graceMs / 1000)} s; again to stop now)…`);
      graceTimer = setTimeout(() => abortAll('the provider stopped the worker'), graceMs);
      graceTimer.unref?.();
    } else abortAll('the provider stopped the worker');
  };

  /** done/failed must arrive: retry network errors and 5xx a few times. 401 → removed. */
  const report = async (path: string, body: unknown) => {
    for (let attempt = 1; ; attempt++) {
      try {
        await call(api, path, { token, body });
        return true;
      } catch (e) {
        if (e instanceof MachineRemoved) {
          onRemoved();
          return false;
        }
        const retry = !(e instanceof ApiError) || e.status >= 500 || e.status === 429;
        if (!retry || attempt >= 3) {
          log(`could not report ${path}: ${e instanceof Error ? e.message : String(e)}`);
          return false;
        }
        await sleep(backoffMs(attempt, min, max));
      }
    }
  };

  const runJob = async (job: Job, ac: AbortController, seal?: { buyerPubKey: string; requestHash: string }) => {
    const base = `/v1/worker/jobs/${encodeURIComponent(job.id)}`;
    const t0 = Date.now();
    const timer = setTimeout(() => ac.abort(new JobStop(`took longer than ${Math.round(jobTimeoutMs / 1000)} s`)), jobTimeoutMs);
    let pending = '';
    let chain = Promise.resolve();
    const flush = () => {
      if (seal ? ac.signal.aborted : !pending || ac.signal.aborted) return;
      // Sealed: nothing readable leaves the enclave while the job runs, only a keep-alive.
      const body = seal ? {} : { text: pending };
      pending = seal ? pending : '';
      chain = chain.then(async () => {
        try {
          await call(api, `${base}/delta`, { token, body });
        } catch (e) {
          if (e instanceof MachineRemoved) onRemoved();
          else if (e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 429)
            ac.abort(new JobStop(`the job is no longer open on bComputeX (${e.status})`));
          // a lost delta is fine: done carries the whole text
        }
      });
    };
    const iv = setInterval(flush, seal ? (o.keepAliveMs ?? 10_000) : deltaMs);
    let result: Awaited<ReturnType<typeof chat>> | null = null;
    let reason = '';
    try {
      result = await chat(
        o.ollama,
        { model: job.model, messages: job.messages, numPredict: job.maxTokens, temperature: job.temperature, seed: job.seed },
        (t) => {
          pending += t;
        },
        ac.signal,
      );
    } catch (e) {
      const r = ac.signal.reason;
      reason = r instanceof JobStop ? r.message : e instanceof Error ? e.message : String(e);
    } finally {
      clearTimeout(timer);
      clearInterval(iv);
    }
    if (removed) return;
    if (result) {
      if (!seal) flush();
      await chain;
      const secs = result.evalDurationNs ? result.evalDurationNs / 1e9 : (Date.now() - t0) / 1000;
      const tokensPerSecond = secs > 0 ? Math.round((result.evalCount / secs) * 100) / 100 : 0;
      const usage = { inputTokens: result.promptEvalCount, outputTokens: result.evalCount };
      const ok = await report(
        `${base}/done`,
        seal && o.sealed
          ? { sealed: { ciphertext: sealAnswer({ enclaveKey: o.sealed.key, buyerPubKey: seal.buyerPubKey, requestHash: seal.requestHash, text: result.text, usage }) }, usage, tokensPerSecond }
          : { text: result.text, usage, tokensPerSecond },
      );
      if (ok) {
        stats.done++;
        log(`job ${job.id}: done (${job.model}, ${result.evalCount} tokens, ${tokensPerSecond} tokens/s)`);
      }
      return;
    }
    await chain;
    stats.failed++;
    log(`job ${job.id}: failed (${reason})`);
    await report(`${base}/failed`, { reason: reason.slice(0, 300) });
  };

  const take = (raw: unknown) => {
    const names = models.map((m) => m.name);
    const isSealedJob = !!raw && typeof raw === 'object' && 'sealed' in raw;
    let seal: { buyerPubKey: string; requestHash: string } | undefined;
    let checked: ReturnType<typeof validateJob>;
    if (o.sealed) {
      const opened = openSealedJob(raw, o.sealed.key, names);
      checked = opened.ok ? { ok: true, job: opened.job } : opened;
      if (opened.ok) seal = { buyerPubKey: opened.buyerPubKey, requestHash: opened.requestHash };
    } else if (isSealedJob) {
      const rid = (raw as { id?: unknown }).id;
      const id = typeof rid === 'string' && PLAIN_ID.test(rid) ? rid : null;
      checked = { ok: false, id, reason: 'a sealed job reached an Open worker' };
    } else checked = validateJob(raw, names);
    if (!checked.ok) {
      stats.refused++;
      log(`refused a job${checked.id ? ` (${checked.id})` : ''}: ${checked.reason}`);
      if (checked.id) {
        const p = report(`/v1/worker/jobs/${encodeURIComponent(checked.id)}/failed`, { reason: `refused by the worker: ${checked.reason}` }).then(() => {});
        side.add(p);
        void p.finally(() => side.delete(p));
      }
      return;
    }
    const job = checked.job;
    if (active.has(job.id)) return;
    const ac = new AbortController();
    const p = runJob(job, ac, seal)
      .catch((e) => log(`job ${job.id}: ${e instanceof Error ? e.message : String(e)}`))
      .finally(() => active.delete(job.id));
    active.set(job.id, { abort: ac, p });
  };

  const refreshModels = async () => {
    if (Date.now() - modelsAt < (o.refreshModelsMs ?? 5 * 60_000)) return;
    modelsAt = Date.now();
    try {
      const l = await listModels(o.ollama);
      if (l.allowed.length) models = l.allowed;
    } catch {
      // keep the list we had; a job for a model Ollama lost fails and is reported
    }
  };

  const loop = async () => {
    let failures = 0;
    while (!stopping) {
      if (active.size >= concurrency) {
        await Promise.race([...active.values()].map((a) => a.p));
        continue;
      }
      await refreshModels();
      pollAbort = new AbortController();
      const t0 = Date.now();
      let r: { status: number; data: unknown };
      try {
        r = await call(api, '/v1/worker/poll', {
          token,
          body: { models, load: { running: active.size, concurrency } },
          timeoutMs: o.pollTimeoutMs ?? 35_000,
          signal: pollAbort.signal,
        });
        if (failures) log('Connected to bComputeX again.');
        failures = 0;
      } catch (e) {
        if (e instanceof MachineRemoved) {
          onRemoved();
          break;
        }
        if (stopping) break;
        failures++;
        const wait = backoffMs(failures, min, max);
        if (failures === 1 || failures % 10 === 0) log(`bComputeX is not answering (${e instanceof Error ? e.message : String(e)}); trying again in ${Math.ceil(wait / 1000)} s`);
        await sleep(wait, stopCtl.signal);
        continue;
      }
      const d = r.data as Record<string, unknown> | null;
      const raw = d && typeof d === 'object' && d.job && typeof d.job === 'object' ? d.job : d;
      if (r.status === 204 || !raw) {
        const left = (o.idleMs ?? 1000) - (Date.now() - t0);
        if (left > 0) await sleep(left, stopCtl.signal);
        continue;
      }
      if (stopping) {
        // taken just as we stopped: say so rather than leave it hanging
        const id = typeof (raw as { id?: unknown }).id === 'string' ? (raw as { id: string }).id : null;
        if (id && PLAIN_ID.test(id)) await report(`/v1/worker/jobs/${encodeURIComponent(id)}/failed`, { reason: 'the provider stopped the worker' });
        break;
      }
      take(raw);
    }
    await Promise.allSettled([...[...active.values()].map((a) => a.p), ...side]);
    if (graceTimer) clearTimeout(graceTimer);
  };

  const finished = loop().then((): WorkerExit => ({ reason: removed ? 'removed' : 'stopped', ...stats }));
  return { stop, finished, running: () => active.size };
}
