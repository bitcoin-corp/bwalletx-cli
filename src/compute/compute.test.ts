import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ALLOWED_MODELS, JOB_LIMITS } from './allowlist.js';
import { checkApiUrl } from './api.js';
import { detectHardware, parseNvidiaSmi, parseSystemProfiler } from './hardware.js';
import { validateJob } from './job.js';
import { computeForget, computeStart, computeStatus } from './actions.js';
import { backoffMs, pairMachine, startWorker } from './worker.js';
import { computeConfigPath, computePidPath, readComputeConfig, writeComputeConfig, type ComputeConfig } from './store.js';

// Never touch the real ~/.bwalletx: every test gets its own.
let sandbox: string;
let savedHome: string | undefined;
const servers: Server[] = [];
beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'bcx-'));
  savedHome = process.env.BWALLETX_HOME;
  process.env.BWALLETX_HOME = join(sandbox, '.bwalletx');
});
afterEach(async () => {
  if (savedHome === undefined) delete process.env.BWALLETX_HOME;
  else process.env.BWALLETX_HOME = savedHome;
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
  rmSync(sandbox, { recursive: true, force: true });
});

const TOKEN = 'mt_' + 'a'.repeat(43);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (f: () => boolean, ms = 5000) => {
  const t = Date.now();
  while (!f()) {
    if (Date.now() - t > ms) throw new Error('timed out waiting');
    await wait(10);
  }
};

const readBody = (req: IncomingMessage) =>
  new Promise<unknown>((resolve) => {
    let s = '';
    req.on('data', (c) => (s += c));
    req.on('end', () => {
      try {
        resolve(s ? JSON.parse(s) : null);
      } catch {
        resolve(s);
      }
    });
  });

async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
  const s = createServer(handler);
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

const json = (res: ServerResponse, status: number, v?: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(v === undefined ? '' : JSON.stringify(v));
};

// ---- mock bComputeX API

type Call = { method: string; path: string; auth: string | undefined; body: unknown };
function mockApi(opts: { claimAfter?: number; expire?: boolean; busy?: number; expiresInMs?: number } = {}) {
  const calls: Call[] = [];
  const jobs: unknown[] = [];
  const state = { unauthorized: false, pairPolls: 0 };
  const url = listen(async (req, res) => {
    const body = await readBody(req);
    const path = req.url ?? '';
    calls.push({ method: req.method ?? '', path, auth: req.headers.authorization, body });
    if (req.method === 'POST' && path === '/v1/machines/pair') return json(res, 200, { pairId: 'pair_1', code: 'K7QF-3M2X', expiresAt: new Date(Date.now() + (opts.expiresInMs ?? 60_000)).toISOString() });
    if (req.method === 'GET' && path === '/v1/machines/pair/pair_1') {
      state.pairPolls++;
      if (state.pairPolls <= (opts.busy ?? 0)) return json(res, 429, { error: 'Too many requests. Wait a minute and try again.' });
      if (opts.expire) return json(res, 200, { status: 'expired' });
      if (state.pairPolls >= (opts.claimAfter ?? 2)) return json(res, 200, { status: 'claimed', machineId: 'm_1', token: TOKEN });
      return json(res, 200, { status: 'waiting' });
    }
    if (path.startsWith('/v1/worker/')) {
      if (state.unauthorized || req.headers.authorization !== `Machine ${TOKEN}`) return json(res, 401, { error: 'unknown machine' });
      if (path === '/v1/worker/poll') {
        const job = jobs.shift();
        if (job) return json(res, 200, job);
        await wait(20);
        res.writeHead(204);
        return res.end();
      }
      return json(res, 200, { ok: true });
    }
    json(res, 404, { error: 'not found' });
  });
  const of = (suffix: string) => calls.filter((c) => c.path.endsWith(suffix));
  return { url, calls, jobs, state, of };
}

// ---- mock Ollama: /api/tags and a streamed /api/chat (NDJSON, like the real one)

type OllamaMode = 'ok' | 'http-error' | 'error-line' | 'hang';
function mockOllama(o: { models?: string[]; mode?: OllamaMode; pieces?: string[]; pieceMs?: number } = {}) {
  const chats: Record<string, unknown>[] = [];
  const state = { mode: o.mode ?? 'ok', active: 0, maxActive: 0 };
  const pieces = o.pieces ?? ['Hel', 'lo', ' wor', 'ld', '!'];
  const url = listen(async (req, res) => {
    const body = (await readBody(req)) as Record<string, unknown>;
    if (req.method === 'GET' && req.url === '/api/tags')
      return json(res, 200, { models: (o.models ?? ['llama3.2:3b', 'phi3:mini']).map((name, i) => ({ name, model: name, digest: `d${i}`.padEnd(64, '0'), size: 1 })) });
    if (req.method === 'POST' && req.url === '/api/chat') {
      chats.push(body);
      if (state.mode === 'http-error') return json(res, 500, { error: 'boom: out of memory' });
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      if (state.mode === 'hang') return; // never answers
      state.active++;
      state.maxActive = Math.max(state.maxActive, state.active);
      for (const p of pieces) {
        res.write(JSON.stringify({ model: body.model, created_at: new Date().toISOString(), message: { role: 'assistant', content: p }, done: false }) + '\n');
        await wait(o.pieceMs ?? 15);
      }
      if (state.mode === 'error-line') res.write(JSON.stringify({ error: 'model runner crashed' }) + '\n');
      else
        res.write(
          JSON.stringify({ model: body.model, message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 26, eval_count: 5, eval_duration: 250_000_000 }) + '\n',
        );
      state.active--;
      return res.end();
    }
    json(res, 404, {});
  });
  return { url, chats, state };
}

const job = (over: Record<string, unknown> = {}) => ({
  id: 'job_1',
  kind: 'llm.chat',
  model: 'llama3.2:3b',
  maxTokens: 64,
  input: { messages: [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'Say hello' }], temperature: 0, seed: 7 },
  ...over,
});
const MODELS = [{ name: 'llama3.2:3b', digest: 'd0'.padEnd(64, '0') }];
const config = (api: string): ComputeConfig => ({ v: 1, api, machineId: 'm_1', token: TOKEN, name: 'test', pairedAt: new Date().toISOString() });
const knobs = { deltaMs: 20, idleMs: 10, backoff: { minMs: 10, maxMs: 50 } };
const quiet = () => {};

// ----------------------------------------------------------------------------------------------

describe('pairing', () => {
  it('shows the code and link, waits for the claim, saves the token with mode 600', async () => {
    const api = mockApi({ claimAfter: 3 });
    const lines: string[] = [];
    const c = await pairMachine({ api: await api.url, name: 'rig', hardware: await detectHardware(async () => null), models: MODELS, log: (l) => lines.push(l), pollMs: 10 });
    expect(c).toMatchObject({ machineId: 'm_1', token: TOKEN });
    expect(lines.join('\n')).toContain('Open bcomputex.com/pair and enter K7QF-3M2X');
    expect(lines.join('\n')).toContain('https://bcomputex.com/pair?code=K7QF-3M2X');
    expect(api.state.pairPolls).toBe(3);
    const pair = api.of('/v1/machines/pair')[0].body as Record<string, unknown>;
    expect(pair).toMatchObject({ name: 'rig', models: MODELS });
    expect(pair.hardware).toMatchObject({ cpu: { cores: expect.any(Number) }, memoryBytes: expect.any(Number) });
    expect(statSync(computeConfigPath()).mode & 0o777).toBe(0o600);
    expect(readComputeConfig()).toMatchObject({ api: await api.url, machineId: 'm_1', token: TOKEN });
  });

  it('still collects the token when the code was entered while the API was refusing checks, even past expiry', async () => {
    const api = mockApi({ busy: 6, claimAfter: 7, expiresInMs: -4900 }); // the 5 s grace ends ~100 ms in, mid-refusals
    const lines: string[] = [];
    const c = await pairMachine({ api: await api.url, name: 'rig', hardware: await detectHardware(async () => null), models: MODELS, log: (l) => lines.push(l), pollMs: 10 });
    expect(c).toMatchObject({ machineId: 'm_1', token: TOKEN });
    expect(lines.filter((l) => l.includes("isn't answering")).length).toBe(1);
  });

  it('says so when the code expires', async () => {
    const api = mockApi({ expire: true });
    await expect(pairMachine({ api: await api.url, name: 'rig', hardware: await detectHardware(async () => null), models: MODELS, log: quiet, pollMs: 10 })).rejects.toThrow(/expired/);
    expect(existsSync(computeConfigPath())).toBe(false);
  });
});

describe('compute start', () => {
  it('pairs, then runs a job end to end; the pid file is gone after', async () => {
    const api = mockApi();
    const ollama = mockOllama();
    api.jobs.push(job());
    let stop: ((g?: number) => void) | undefined;
    const lines: string[] = [];
    const p = computeStart({ api: await api.url, ollama: await ollama.url, name: 'rig', log: (l) => lines.push(l), exec: async () => null, pairPollMs: 10, signals: false, worker: knobs, onWorker: (w) => (stop = w.stop) });
    await until(() => api.of('/done').length === 1);
    expect(existsSync(computePidPath())).toBe(true);
    stop!();
    const r = await p;
    expect(r.exit).toMatchObject({ reason: 'stopped', done: 1 });
    expect(statSync(computeConfigPath()).mode & 0o777).toBe(0o600);
    expect(existsSync(computePidPath())).toBe(false);
    expect(lines.join('\n')).toContain('K7QF-3M2X');
  });

  it('with no Ollama: a plain how-to, and no pairing', async () => {
    const api = mockApi();
    const p = computeStart({ api: await api.url, ollama: 'http://127.0.0.1:9', log: quiet, exec: async () => null, signals: false });
    await expect(p).rejects.toThrow(/ollama pull llama3\.2:3b/);
    expect(api.calls).toHaveLength(0);
  });

  it('with only models we do not run: names them and says what to pull', async () => {
    const api = mockApi();
    const ollama = mockOllama({ models: ['phi3:mini', 'llama3.2:latest'] });
    await expect(computeStart({ api: await api.url, ollama: await ollama.url, log: quiet, exec: async () => null, signals: false })).rejects.toThrow(/phi3:mini.*\n[\s\S]*ollama pull/);
    expect(api.calls).toHaveLength(0);
  });

  it('refuses to send the token to a different API than the one it paired with', async () => {
    writeComputeConfig(config('https://api.bcomputex.com'));
    const ollama = mockOllama();
    await expect(computeStart({ api: 'http://127.0.0.1:1', ollama: await ollama.url, log: quiet, exec: async () => null, signals: false })).rejects.toThrow(/compute forget/);
  });

  it('status never shows the token; forget deletes it', async () => {
    writeComputeConfig(config('https://api.bcomputex.com'));
    const ollama = mockOllama();
    const s = await computeStatus({ ollama: await ollama.url });
    expect(s).toMatchObject({ paired: true, machineId: 'm_1', ollama: { reachable: true, notAllowed: ['phi3:mini'] } });
    expect(s.ollama.models.map((m) => m.name)).toEqual(['llama3.2:3b']);
    expect(JSON.stringify(s)).not.toContain(TOKEN);
    expect(computeForget().forgotten).toBe(true);
    expect(existsSync(computeConfigPath())).toBe(false);
  });
});

describe('worker', () => {
  const run = async (jobs: unknown[], ollamaOpts: Parameters<typeof mockOllama>[0] = {}, extra: Record<string, unknown> = {}) => {
    const api = mockApi();
    const ollama = mockOllama(ollamaOpts);
    api.jobs.push(...jobs);
    writeComputeConfig(config(await api.url));
    const lines: string[] = [];
    const w = startWorker({ config: config(await api.url), ollama: await ollama.url, models: MODELS, log: (l) => lines.push(l), ...knobs, ...extra });
    return { api, ollama, w, lines };
  };

  it('streams deltas and reports done with usage', async () => {
    const { api, ollama, w } = await run([job()], { pieceMs: 30 });
    await until(() => api.of('/done').length === 1);
    w.stop();
    expect(await w.finished).toMatchObject({ reason: 'stopped', done: 1, failed: 0 });

    // Ollama got exactly the model, the messages and the limits: nothing else.
    expect(ollama.chats).toHaveLength(1);
    expect(ollama.chats[0]).toEqual({
      model: 'llama3.2:3b',
      messages: [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'Say hello' }],
      stream: true,
      options: { num_predict: 64, temperature: 0, seed: 7 },
    });
    const deltas = api.of('/v1/worker/jobs/job_1/delta').map((c) => (c.body as { text: string }).text);
    expect(deltas.length).toBeGreaterThan(1);
    expect(deltas.join('')).toBe('Hello world!');
    const done = api.of('/v1/worker/jobs/job_1/done')[0];
    expect(done.auth).toBe(`Machine ${TOKEN}`);
    expect(done.body).toEqual({ text: 'Hello world!', usage: { inputTokens: 26, outputTokens: 5 }, tokensPerSecond: 20 });
    // the done comes after every delta
    expect(api.calls.indexOf(done)).toBeGreaterThan(Math.max(...api.calls.filter((c) => c.path.endsWith('/delta')).map((c) => api.calls.indexOf(c))));
    const poll = api.of('/v1/worker/poll')[0];
    expect(poll.body).toEqual({ models: MODELS, load: { running: 0, concurrency: 1 } });
  });

  it('accepts a job wrapped as { job }', async () => {
    const { api, w } = await run([{ job: job({ id: 'job_w' }) }]);
    await until(() => api.of('/v1/worker/jobs/job_w/done').length === 1);
    w.stop();
    await w.finished;
  });

  it.each([
    ['a role that is not system/user/assistant', job({ input: { messages: [{ role: 'tool', content: 'x' }] } })],
    ['a message with extra fields', job({ input: { messages: [{ role: 'user', content: 'x', images: ['aGk='] }] } })],
    ['non-text content', job({ input: { messages: [{ role: 'user', content: { cmd: 'rm -rf /' } }] } })],
    ['no messages', job({ input: { messages: [] } })],
    ['maxTokens over 4096', job({ maxTokens: 4097 })],
    ['another kind', job({ kind: 'shell.exec' })],
    ['input over 200 kB', job({ input: { messages: [{ role: 'user', content: 'x'.repeat(JOB_LIMITS.maxInputBytes) }] } })],
    ['a model not on the allowlist', job({ model: 'evil:latest' })],
    ['an allowlisted model this machine does not have', job({ model: 'qwen2.5:7b' })],
  ])('refuses %s via /failed, without calling Ollama', async (_why, bad) => {
    const { api, ollama, w } = await run([bad]);
    await until(() => api.of('/v1/worker/jobs/job_1/failed').length === 1);
    w.stop();
    expect(await w.finished).toMatchObject({ refused: 1, done: 0 });
    expect(ollama.chats).toHaveLength(0);
    expect((api.of('/failed')[0].body as { reason: string }).reason).toMatch(/^refused by the worker: /);
  });

  it('skips a job whose id is not plain (it never goes into a URL)', async () => {
    const { api, ollama, w } = await run([job({ id: '../../machines/m_1' }), job({ id: 'job_ok' })]);
    await until(() => api.of('/v1/worker/jobs/job_ok/done').length === 1);
    w.stop();
    expect((await w.finished).refused).toBe(1);
    expect(ollama.chats).toHaveLength(1);
    expect(api.calls.some((c) => c.path.includes('..'))).toBe(false);
  });

  it('reports an Ollama HTTP error via /failed', async () => {
    const { api, w } = await run([job()], { mode: 'http-error' });
    await until(() => api.of('/failed').length === 1);
    w.stop();
    expect(await w.finished).toMatchObject({ failed: 1, done: 0 });
    expect((api.of('/failed')[0].body as { reason: string }).reason).toMatch(/500.*boom/);
    expect(api.of('/done')).toHaveLength(0);
  });

  it('reports an error line in the stream via /failed', async () => {
    const { api, w } = await run([job()], { mode: 'error-line' });
    await until(() => api.of('/failed').length === 1);
    w.stop();
    await w.finished;
    expect((api.of('/failed')[0].body as { reason: string }).reason).toMatch(/model runner crashed/);
  });

  it('stops a job that runs too long and reports it failed', async () => {
    const { api, w } = await run([job()], { mode: 'hang' }, { jobTimeoutMs: 150 });
    await until(() => api.of('/failed').length === 1);
    w.stop();
    await w.finished;
    expect((api.of('/failed')[0].body as { reason: string }).reason).toMatch(/took longer than/);
  });

  it('401: the machine was removed, so the token file is deleted and the worker ends', async () => {
    const { api, w, lines } = await run([]);
    api.state.unauthorized = true;
    expect(await w.finished).toMatchObject({ reason: 'removed' });
    expect(existsSync(computeConfigPath())).toBe(false);
    expect(lines.join('\n')).toMatch(/removed on bcomputex\.com/);
  });

  it('401 while a job runs: stops it and deletes the token', async () => {
    const { api, ollama, w } = await run([job()], { pieceMs: 80 });
    await until(() => ollama.chats.length === 1);
    api.state.unauthorized = true;
    expect(await w.finished).toMatchObject({ reason: 'removed' });
    expect(existsSync(computeConfigPath())).toBe(false);
  });

  it('a newer pairing is left alone when an old token gets a 401', async () => {
    const { api, w } = await run([]);
    writeComputeConfig({ ...config(await api.url), token: 'mt_' + 'b'.repeat(43) });
    api.state.unauthorized = true;
    await w.finished;
    expect(readComputeConfig()?.token).toBe('mt_' + 'b'.repeat(43));
  });

  it('runs one job at a time with concurrency 1, two with concurrency 2', async () => {
    const one = await run([job({ id: 'a' }), job({ id: 'b' }), job({ id: 'c' })], { pieceMs: 20 });
    await until(() => one.api.of('/done').length === 3);
    one.w.stop();
    await one.w.finished;
    expect(one.ollama.state.maxActive).toBe(1);

    const two = await run([job({ id: 'a' }), job({ id: 'b' }), job({ id: 'c' }), job({ id: 'd' })], { pieceMs: 40 }, { concurrency: 2 });
    await until(() => two.api.of('/done').length === 4);
    two.w.stop();
    await two.w.finished;
    expect(two.ollama.state.maxActive).toBe(2);
    expect(two.api.of('/v1/worker/poll').some((c) => (c.body as { load: { running: number } }).load.running === 1)).toBe(true);
  });

  it('stop lets the job in hand finish, then ends', async () => {
    const { api, ollama, w } = await run([job()], { pieceMs: 40 });
    await until(() => ollama.chats.length === 1);
    w.stop();
    expect(await w.finished).toMatchObject({ reason: 'stopped', done: 1 });
    expect(api.of('/done')).toHaveLength(1);
  });

  it('stop with no grace stops the job and reports it failed', async () => {
    const { api, ollama, w } = await run([job()], { pieceMs: 100 });
    await until(() => ollama.chats.length === 1);
    w.stop(0);
    expect(await w.finished).toMatchObject({ failed: 1 });
    expect((api.of('/failed')[0].body as { reason: string }).reason).toMatch(/stopped the worker/);
  });

  it('keeps trying when the API is down, with backoff', async () => {
    const ollama = mockOllama();
    writeComputeConfig(config('http://127.0.0.1:9'));
    const lines: string[] = [];
    const w = startWorker({ config: config('http://127.0.0.1:9'), ollama: await ollama.url, models: MODELS, log: (l) => lines.push(l), ...knobs });
    await wait(200);
    w.stop();
    expect(await w.finished).toMatchObject({ reason: 'stopped' });
    expect(lines.join('\n')).toMatch(/not answering/);
    expect(existsSync(computeConfigPath())).toBe(true);
  });
});

describe('checks', () => {
  it('validateJob accepts a good job and keeps only role and content', () => {
    const r = validateJob(job(), ['llama3.2:3b']);
    expect(r).toEqual({
      ok: true,
      job: { id: 'job_1', kind: 'llm.chat', model: 'llama3.2:3b', maxTokens: 64, temperature: 0, seed: 7, messages: [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'Say hello' }] },
    });
    expect(validateJob(job({ maxTokens: 4096 }), ['llama3.2:3b']).ok).toBe(true);
    expect(validateJob(job({ maxTokens: 0 }), ['llama3.2:3b']).ok).toBe(false);
    expect(validateJob(job({ maxTokens: 1.5 }), ['llama3.2:3b']).ok).toBe(false);
    expect(validateJob(job({ input: { messages: [{ role: 'user', content: 'x' }], temperature: 9 } }), ['llama3.2:3b']).ok).toBe(false);
    expect(validateJob(job({ input: { messages: [{ role: 'user', content: 'x' }], seed: 2 ** 40 } }), ['llama3.2:3b']).ok).toBe(false);
    expect(validateJob('nope', ['llama3.2:3b'])).toEqual({ ok: false, id: null, reason: 'job is not an object' });
  });

  it('the allowlist is the spec v1 list', () => {
    expect([...ALLOWED_MODELS]).toEqual(['llama3.2:3b', 'llama3.1:8b', 'qwen2.5:0.5b', 'qwen2.5:7b', 'mistral:7b', 'gemma2:9b']);
  });

  it('the API must be https, except on localhost', () => {
    expect(checkApiUrl('https://api.bcomputex.com/')).toBe('https://api.bcomputex.com');
    expect(checkApiUrl('http://127.0.0.1:8787')).toBe('http://127.0.0.1:8787');
    expect(() => checkApiUrl('http://api.bcomputex.com')).toThrow(/https/);
    expect(() => checkApiUrl('https://api.bcomputex.com/?x=1')).toThrow(/plain/);
  });

  it('backoff runs from about 1 s to 30 s', () => {
    expect(backoffMs(1, 1000, 30_000, () => 0.5)).toBe(1000);
    expect(backoffMs(3, 1000, 30_000, () => 0.5)).toBe(4000);
    expect(backoffMs(20, 1000, 30_000, () => 0.5)).toBe(30_000);
    expect(backoffMs(20, 1000, 30_000, () => 0.999)).toBeLessThan(45_000);
    expect(backoffMs(1, 1000, 30_000, () => 0)).toBe(500);
  });

  it('hardware: parses nvidia-smi and system_profiler; missing tools never fail', async () => {
    expect(parseNvidiaSmi('NVIDIA GeForce RTX 4090, 24564 MiB\nNVIDIA RTX A2000, 6138 MiB\n')).toEqual([
      { vendor: 'nvidia', name: 'NVIDIA GeForce RTX 4090', memoryBytes: 24564 * 1024 * 1024 },
      { vendor: 'nvidia', name: 'NVIDIA RTX A2000', memoryBytes: 6138 * 1024 * 1024 },
    ]);
    expect(parseSystemProfiler(JSON.stringify({ SPDisplaysDataType: [{ sppci_model: 'Apple M4', sppci_cores: '10', spdisplays_vendor: 'sppci_vendor_Apple' }] }))).toEqual([
      { vendor: 'apple', name: 'Apple M4', cores: 10, unifiedMemory: true },
    ]);
    expect(parseSystemProfiler('not json')).toEqual([]);
    for (const platform of ['darwin', 'linux', 'win32']) {
      const h = await detectHardware(async () => null, platform);
      expect(h.cpu.cores).toBeGreaterThan(0);
      expect(h.memoryBytes).toBeGreaterThan(0);
      expect(h.gpus).toEqual([]);
    }
    const mac = await detectHardware(async (cmd) => (cmd === 'sysctl' ? 'Apple M4\n17179869184\n' : null), 'darwin');
    expect(mac.cpu.model).toBe('Apple M4');
    expect(mac.memoryBytes).toBe(17179869184);
    const linux = await detectHardware(async (cmd) => (cmd === 'nvidia-smi' ? 'NVIDIA GeForce RTX 3060, 12288 MiB\n' : null), 'linux');
    expect(linux.gpus[0]).toMatchObject({ vendor: 'nvidia', name: 'NVIDIA GeForce RTX 3060' });
  });
});
