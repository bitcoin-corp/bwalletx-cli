/** `bwalletx compute start | status | stop | forget`: sell this machine's spare GPU/CPU on bComputeX for BSV. */
import { hostname } from 'node:os';
import { ALLOWED_MODELS, DEFAULT_API, DEFAULT_OLLAMA } from './allowlist.js';
import { checkApiUrl } from './api.js';
import { describeHardware, detectHardware, type Exec, type Hardware } from './hardware.js';
import { HOW_TO, OllamaUnavailable, listModels, type LocalModel } from './ollama.js';
import {
  clearPid,
  computeConfigPath,
  forgetComputeConfig,
  readComputeConfig,
  runningWorker,
  writePid,
  type ComputeConfig,
} from './store.js';
import { pairMachine, startWorker, type WorkerExit, type WorkerOptions } from './worker.js';

type Log = (line: string) => void;

export type StartOptions = {
  api?: string;
  name?: string;
  ollama?: string;
  concurrency?: string | number;
  log?: Log;
  /** tests: hardware tool runner, pairing poll interval, worker knobs, and no process signal handlers */
  exec?: Exec;
  pairPollMs?: number;
  worker?: Partial<Omit<WorkerOptions, 'config' | 'ollama' | 'models' | 'concurrency' | 'log'>>;
  signals?: boolean;
  onWorker?: (w: { stop: (graceMs?: number) => void }) => void;
};

export type StartResult = { machineId: string; api: string; models: string[]; exit: WorkerExit };

/** Ollama's allowlisted models, or an error that says how to set Ollama up. */
export async function ollamaModels(ollama: string): Promise<LocalModel[]> {
  let l;
  try {
    l = await listModels(ollama);
  } catch (e) {
    if (e instanceof OllamaUnavailable) throw new Error(`${e.message}\n\n${HOW_TO}`);
    throw e;
  }
  if (!l.allowed.length) {
    const others = l.all.length ? `\nOllama has ${l.all.map((m) => m.name).join(', ')}, but none of those is on the bComputeX list.` : '\nOllama has no models yet.';
    throw new Error(`No model bComputeX runs is on this machine.${others}\n\n${HOW_TO}`);
  }
  return l.allowed;
}

const parseConcurrency = (v: string | number | undefined) => {
  const n = Number(v ?? 1);
  if (!Number.isInteger(n) || n < 1 || n > 16) throw new Error('--concurrency must be a whole number from 1 to 16');
  return n;
};

export async function computeStart(o: StartOptions = {}): Promise<StartResult> {
  const log = o.log ?? console.log;
  const concurrency = parseConcurrency(o.concurrency);
  const other = runningWorker();
  if (other) throw new Error(`A bComputeX worker is already running (pid ${other.pid}). Stop it first: bwalletx compute stop`);

  const saved = readComputeConfig();
  const api = checkApiUrl(o.api ?? saved?.api ?? DEFAULT_API);
  if (saved && checkApiUrl(saved.api) !== api)
    throw new Error(`This machine is paired with ${saved.api}. To pair it with ${api} instead, first run: bwalletx compute forget`);
  const ollama = o.ollama ?? DEFAULT_OLLAMA;
  new URL(ollama); // a bad --ollama fails here, plainly

  const hardware: Hardware = await detectHardware(o.exec);
  log(describeHardware(hardware));
  const models = await ollamaModels(ollama);
  log(`Models: ${models.map((m) => m.name).join(', ')}`);

  // From here a Ctrl-C (or `compute stop`) ends pairing or the worker cleanly.
  writePid();
  const pairStop = new AbortController();
  let worker: { stop: (graceMs?: number) => void } | null = null;
  const onSignal = () => (worker ? worker.stop() : pairStop.abort());
  if (o.signals !== false) {
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
  }
  try {
    const config: ComputeConfig =
      saved ??
      (await pairMachine({ api, name: o.name || hostname(), hardware, models, log, pollMs: o.pairPollMs, signal: pairStop.signal }));
    log(`Machine ${config.machineId} on ${api}: waiting for jobs (${concurrency} at a time). Stop: Ctrl-C or bwalletx compute stop`);
    const w = startWorker({ config, ollama, models, concurrency, log, ...o.worker });
    worker = w;
    o.onWorker?.(w);
    const exit = await w.finished;
    log(exit.reason === 'removed' ? 'Worker ended.' : `Stopped. Jobs this run: ${exit.done} done, ${exit.failed} failed, ${exit.refused} refused.`);
    return { machineId: config.machineId, api, models: models.map((m) => m.name), exit };
  } finally {
    if (o.signals !== false) {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    }
    clearPid();
  }
}

export type ComputeStatus = {
  paired: boolean;
  machineId: string | null;
  name: string | null;
  api: string | null;
  pairedAt: string | null;
  tokenFile: string;
  running: { pid: number; startedAt: string } | null;
  ollama: { url: string; reachable: boolean; models: LocalModel[]; notAllowed: string[] };
  allowlist: readonly string[];
};

/** Never includes the token itself. */
export async function computeStatus(o: { ollama?: string } = {}): Promise<ComputeStatus> {
  const c = readComputeConfig();
  const url = o.ollama ?? DEFAULT_OLLAMA;
  let ollama: ComputeStatus['ollama'] = { url, reachable: false, models: [], notAllowed: [] };
  try {
    const l = await listModels(url, 3000);
    ollama = { url, reachable: true, models: l.allowed, notAllowed: l.all.filter((m) => !l.allowed.includes(m)).map((m) => m.name) };
  } catch {}
  return {
    paired: !!c,
    machineId: c?.machineId ?? null,
    name: c?.name ?? null,
    api: c?.api ?? null,
    pairedAt: c?.pairedAt ?? null,
    tokenFile: computeConfigPath(),
    running: runningWorker(),
    ollama,
    allowlist: ALLOWED_MODELS,
  };
}

export function computeStop(): { stopped: boolean; pid: number | null } {
  const w = runningWorker();
  if (!w) return { stopped: false, pid: null };
  process.kill(w.pid, 'SIGTERM');
  return { stopped: true, pid: w.pid };
}

export function computeForget(): { forgotten: boolean; running: boolean } {
  return { forgotten: forgetComputeConfig(), running: !!runningWorker() };
}
