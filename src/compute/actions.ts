/** `bwalletx compute start | status | stop | forget`: sell this machine's spare GPU/CPU on bComputeX for BSV. */
import { hostname } from 'node:os';
import { ALLOWED_MODELS, DEFAULT_API, DEFAULT_OLLAMA } from './allowlist.js';
import { ApiError, MachineRemoved, call, checkApiUrl } from './api.js';
import { DEV_BANNER, checkLocalOllama, makeAttestation, type Exec as AttestExec } from './sealed.js';
import { PrivateKey } from '@bsv/sdk';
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
  /** Sealed mode: refuse to start unless inside a TDX / SEV-SNP confidential VM with GPU evidence */
  sealed?: boolean;
  /** Sealed mode with a FAKE attestation, for tests only: not private, and only a SEALED_DEV=1 API accepts it */
  sealedDev?: boolean;
  /** tests: configfs-tsm root, GPU evidence command and runner (else BWALLETX_GPU_EVIDENCE_CMD) */
  tsmRoot?: string;
  gpuEvidenceCmd?: string;
  attestExec?: AttestExec;
};

export type StartResult = { machineId: string; api: string; models: string[]; mode: 'open' | 'sealed'; exit: WorkerExit };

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
  if (o.sealed && o.sealedDev) throw new Error('Use --sealed or --sealed-dev, not both.');
  const mode = o.sealed || o.sealedDev ? 'sealed' : 'open';
  if (o.sealedDev) log(DEV_BANNER);
  if (mode === 'sealed') checkLocalOllama(ollama);
  if (saved && (saved.mode ?? 'open') !== mode)
    throw new Error(
      saved.mode === 'sealed'
        ? 'This machine is paired as a Sealed machine. Start it with --sealed, or run `bwalletx compute forget`, remove it on bcomputex.com and pair again for Open mode.'
        : 'This machine is paired in Open mode. To sell Sealed jobs, run `bwalletx compute forget`, remove it on bcomputex.com, then pair again with --sealed.',
    );
  // Sealed: the enclave key lives in memory for this run only. Attest before pairing, so --sealed on an ordinary
  // machine stops here, before anything is sent anywhere.
  const enclaveKey = mode === 'sealed' ? PrivateKey.fromRandom() : null;
  const attestation = enclaveKey
    ? await makeAttestation({
        dev: !!o.sealedDev,
        enclaveKey,
        tsmRoot: o.tsmRoot,
        gpuEvidenceCmd: o.gpuEvidenceCmd ?? process.env.BWALLETX_GPU_EVIDENCE_CMD,
        exec: o.attestExec,
      })
    : null;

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
      (await pairMachine({ api, name: o.name || hostname(), hardware, models, mode, log, pollMs: o.pairPollMs, signal: pairStop.signal }));
    if (attestation) {
      try {
        const { data } = await call<{ kind?: string; dev?: boolean }>(api, '/v1/worker/attest', { token: config.token, body: { attestation }, timeoutMs: 60_000 });
        log(`Attestation accepted (${data?.kind ?? attestation.kind}${data?.dev ? ', DEV: NOT PRIVATE' : ''}). Enclave key ${attestation.enclavePubKey.slice(0, 16)}…`);
      } catch (e) {
        if (e instanceof MachineRemoved) {
          forgetComputeConfig(config.token);
          throw new Error('This machine was removed on bcomputex.com. Run `bwalletx compute start` again to pair it.');
        }
        if (e instanceof ApiError) throw new Error(`bComputeX refused this machine's attestation, so it will not get Sealed jobs. ${e.message}`);
        throw e;
      }
    }
    log(`Machine ${config.machineId} on ${api}${mode === 'sealed' ? (o.sealedDev ? ' (SEALED-DEV, NOT PRIVATE)' : ' (Sealed)') : ''}: waiting for jobs (${concurrency} at a time). Stop: Ctrl-C or bwalletx compute stop`);
    const w = startWorker({ config, ollama, models, concurrency, log, ...o.worker, ...(enclaveKey ? { sealed: { key: enclaveKey } } : {}) });
    worker = w;
    o.onWorker?.(w);
    const exit = await w.finished;
    log(exit.reason === 'removed' ? 'Worker ended.' : `Stopped. Jobs this run: ${exit.done} done, ${exit.failed} failed, ${exit.refused} refused.`);
    return { machineId: config.machineId, api, models: models.map((m) => m.name), mode, exit };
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
