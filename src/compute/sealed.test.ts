import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrivateKey, Utils } from '@bsv/sdk';
import { computeStart } from './actions.js';
import { startWorker } from './worker.js';
import { readComputeConfig, writeComputeConfig, type ComputeConfig } from './store.js';
import {
  DEV_BANNER,
  DEV_MEASUREMENT,
  NotInEnclave,
  checkLocalOllama,
  detectTee,
  devBundle,
  keyBinding,
  makeAttestation,
  measurementOf,
  openAnswer,
  openSealedJob,
  reportDataFor,
  sealRequest,
  snpCertsFromAux,
} from './sealed.js';

let sandbox: string;
let savedHome: string | undefined;
const servers: Server[] = [];
beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'bcx-sealed-'));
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

const TOKEN = 'mt_' + 'b'.repeat(43);
const PROMPT = 'Say hello to the secret garden';
const ANSWER = 'Hello world!';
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
    req.on('end', () => resolve(s ? JSON.parse(s) : null));
  });
async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const s = createServer(handler);
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}
const json = (res: ServerResponse, status: number, v?: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(v === undefined ? '' : JSON.stringify(v));
};

type Call = { method: string; path: string; body: unknown };
async function mockApi(o: { refuseAttest?: boolean } = {}) {
  const calls: Call[] = [];
  const jobs: unknown[] = [];
  let polls = 0;
  const url = await listen(async (req, res) => {
    const body = await readBody(req);
    const path = req.url ?? '';
    calls.push({ method: req.method ?? '', path, body });
    if (path === '/v1/machines/pair') return json(res, 200, { pairId: 'pair_1', code: 'K7QF-3M2X', expiresAt: Date.now() + 60_000 });
    if (path === '/v1/machines/pair/pair_1') return json(res, 200, ++polls >= 1 ? { status: 'claimed', machineId: 'm_1', token: TOKEN } : { status: 'waiting' });
    if (req.headers.authorization !== `Machine ${TOKEN}`) return json(res, 401, { error: 'unknown machine' });
    if (path === '/v1/worker/attest') return o.refuseAttest ? json(res, 422, { error: 'Attestation refused: dev attestation is allowed here' }) : json(res, 200, { ok: true, kind: 'dev', dev: true });
    if (path === '/v1/worker/poll') {
      const j = jobs.shift();
      if (j) return json(res, 200, j);
      await wait(20);
      res.writeHead(204);
      return res.end();
    }
    return json(res, 200, { ok: true });
  });
  return { url, calls, jobs, of: (s: string) => calls.filter((c) => c.path.endsWith(s)) };
}
async function mockOllama(pieceMs = 10) {
  const chats: Record<string, unknown>[] = [];
  const url = await listen(async (req, res) => {
    const body = (await readBody(req)) as Record<string, unknown>;
    if (req.url === '/api/tags') return json(res, 200, { models: [{ name: 'llama3.2:3b', model: 'llama3.2:3b', digest: 'd0'.padEnd(64, '0'), size: 1 }] });
    chats.push(body);
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    for (const p of ['Hel', 'lo', ' wor', 'ld', '!']) {
      res.write(JSON.stringify({ message: { role: 'assistant', content: p }, done: false }) + '\n');
      await wait(pieceMs);
    }
    res.end(JSON.stringify({ message: { role: 'assistant', content: '' }, done: true, prompt_eval_count: 26, eval_count: 5, eval_duration: 250_000_000 }) + '\n');
  });
  return { url, chats };
}

const MODELS = [{ name: 'llama3.2:3b', digest: 'd0'.padEnd(64, '0') }];
const config = (api: string, mode?: 'sealed'): ComputeConfig => ({ v: 1, api, machineId: 'm_1', token: TOKEN, pairedAt: new Date().toISOString(), ...(mode ? { mode } : {}) });
const knobs = { deltaMs: 20, idleMs: 10, backoff: { minMs: 10, maxMs: 50 } };
const input = { messages: [{ role: 'user', content: PROMPT }], temperature: 0, seed: 7 };
const sealedJob = (enclavePub: string, over: Record<string, unknown> = {}, seal: Record<string, unknown> = {}) => {
  const s = sealRequest({ enclavePubKey: enclavePub, quoteId: 'q_1', model: 'llama3.2:3b', maxTokens: 64, input, ...seal });
  return { s, job: { id: 'job_s', kind: 'llm.chat', model: 'llama3.2:3b', maxTokens: 64, inputTokens: 30, sealed: { ciphertext: s.ciphertext }, ...over } };
};

describe('sealed worker', () => {
  it('opens the job inside, runs it, and sends back only ciphertext the buyer can open', async () => {
    const key = PrivateKey.fromRandom();
    const api = await mockApi();
    const ollama = await mockOllama(30);
    const { s, job } = sealedJob(key.toPublicKey().toString());
    api.jobs.push(job);
    writeComputeConfig(config(api.url, 'sealed'));
    const w = startWorker({ config: config(api.url, 'sealed'), ollama: ollama.url, models: MODELS, log: () => {}, ...knobs, keepAliveMs: 25, sealed: { key } });
    await until(() => api.of('/done').length === 1);
    w.stop();
    expect(await w.finished).toMatchObject({ done: 1, failed: 0 });

    expect(ollama.chats[0]).toMatchObject({ model: 'llama3.2:3b', messages: [{ role: 'user', content: PROMPT }] });
    // Nothing readable reached the API: no prompt, no answer, not even a piece of it.
    const sent = JSON.stringify(api.calls.map((c) => c.body));
    for (const secret of [PROMPT, 'secret garden', ANSWER, 'Hel', ' wor']) expect(sent).not.toContain(secret);
    const deltas = api.of('/delta');
    expect(deltas.length).toBeGreaterThan(0);
    for (const d of deltas) expect(d.body).toEqual({});
    const done = api.of('/done')[0].body as { sealed: { ciphertext: string }; usage: unknown; text?: string };
    expect(done.text).toBeUndefined();
    expect(done.usage).toEqual({ inputTokens: 26, outputTokens: 5 });
    const opened = openAnswer(done.sealed.ciphertext, s.buyerKey, { enclavePubKey: key.toPublicKey().toString(), requestHash: s.requestHash });
    expect(opened.text).toBe(ANSWER);
  });

  it('refuses plain jobs, jobs for another key, and changed model or limits; never runs them', async () => {
    const key = PrivateKey.fromRandom();
    const pub = key.toPublicKey().toString();
    const other = PrivateKey.fromRandom().toPublicKey().toString();
    const names = ['llama3.2:3b'];
    expect(openSealedJob({ id: 'j1', kind: 'llm.chat', model: 'llama3.2:3b', maxTokens: 64, input }, key, names)).toMatchObject({ ok: false, reason: /plain job/ });
    expect(openSealedJob(sealedJob(other).job, key, names)).toMatchObject({ ok: false, reason: /another enclave key/ });
    expect(openSealedJob(sealedJob(pub, { model: 'qwen2.5:0.5b' }).job, key, [...names, 'qwen2.5:0.5b'])).toMatchObject({ ok: false, reason: /model/ });
    expect(openSealedJob(sealedJob(pub, { maxTokens: 4000 }).job, key, names)).toMatchObject({ ok: false, reason: /maxTokens/ });
    expect(openSealedJob(sealedJob(pub, { inputTokens: 1 }, { input: { messages: [{ role: 'user', content: 'x'.repeat(5000) }] } }).job, key, names)).toMatchObject({ ok: false, reason: /input tokens/ });
    expect(openSealedJob(sealedJob(pub).job, key, names)).toMatchObject({ ok: true, job: { messages: [{ role: 'user', content: PROMPT }] } });

    const api = await mockApi();
    const ollama = await mockOllama();
    api.jobs.push({ id: 'plain_1', kind: 'llm.chat', model: 'llama3.2:3b', maxTokens: 64, input });
    const w = startWorker({ config: config(api.url, 'sealed'), ollama: ollama.url, models: MODELS, log: () => {}, ...knobs, sealed: { key } });
    await until(() => api.of('/failed').length === 1);
    w.stop();
    expect((await w.finished).refused).toBe(1);
    expect(ollama.chats).toHaveLength(0);
  });

  it('an Open worker refuses a sealed job', async () => {
    const api = await mockApi();
    const ollama = await mockOllama();
    api.jobs.push(sealedJob(PrivateKey.fromRandom().toPublicKey().toString()).job);
    const w = startWorker({ config: config(api.url), ollama: ollama.url, models: MODELS, log: () => {}, ...knobs });
    await until(() => api.of('/failed').length === 1);
    w.stop();
    expect((api.of('/failed')[0].body as { reason: string }).reason).toMatch(/sealed job reached an Open worker/);
    expect(ollama.chats).toHaveLength(0);
  });
});

describe('compute start --sealed / --sealed-dev', () => {
  it('--sealed on an ordinary machine refuses before sending anything', async () => {
    const api = await mockApi();
    const ollama = await mockOllama();
    const p = computeStart({ api: api.url, ollama: ollama.url, log: () => {}, exec: async () => null, signals: false, sealed: true, tsmRoot: join(sandbox, 'no-tsm') });
    await expect(p).rejects.toThrow(NotInEnclave);
    await expect(p).rejects.toThrow(/confidential VM/);
    expect(api.calls).toHaveLength(0);
    expect(readComputeConfig()).toBeNull();
  });

  it('--sealed refuses without GPU evidence even where configfs-tsm looks present', async () => {
    // A plain directory is not configfs: no provider appears, so this is not a TEE either.
    mkdirSync(join(sandbox, 'tsm'), { recursive: true });
    expect(detectTee(join(sandbox, 'tsm'))).toBeNull();
    await expect(makeAttestation({ dev: false, enclaveKey: PrivateKey.fromRandom(), tsmRoot: join(sandbox, 'tsm') })).rejects.toThrow(NotInEnclave);
  });

  it('--sealed-dev: loud banner, pairs as Sealed, attests with a dev bundle bound to its key, runs sealed jobs', async () => {
    const api = await mockApi();
    const ollama = await mockOllama();
    const lines: string[] = [];
    let stop: ((g?: number) => void) | undefined;
    const p = computeStart({ api: api.url, ollama: ollama.url, log: (l) => lines.push(l), exec: async () => null, pairPollMs: 10, signals: false, sealedDev: true, worker: knobs, onWorker: (w) => (stop = w.stop) });
    await until(() => api.of('/v1/worker/attest').length === 1 && api.of('/v1/worker/poll').length > 0);
    const bundle = (api.of('/v1/worker/attest')[0].body as { attestation: ReturnType<typeof devBundle> }).attestation;
    api.jobs.push(sealedJob(bundle.enclavePubKey).job);
    await until(() => api.of('/done').length === 1);
    stop!();
    const r = await p;
    expect(r).toMatchObject({ mode: 'sealed', exit: { done: 1 } });
    expect(lines.join('\n')).toContain('THIS IS NOT PRIVATE');
    expect(lines.join('\n')).toContain(DEV_BANNER.trim().split('\n')[1]);
    expect(lines.join('\n')).toMatch(/SEALED-DEV, NOT PRIVATE/);
    expect(api.of('/v1/machines/pair')[0].body).toMatchObject({ mode: 'sealed' });
    expect(readComputeConfig()).toMatchObject({ mode: 'sealed' });
    expect(bundle).toEqual(devBundle(bundle.enclavePubKey));
    expect(bundle.imageMeasurement).toBe(DEV_MEASUREMENT);
    const blob = Utils.toArray(bundle.evidence.gpu.blob, 'base64');
    expect(bundle.evidence.cpu.reportData).toBe(reportDataFor(bundle.enclavePubKey, blob));
    expect(JSON.parse(Utils.toUTF8(blob))).toEqual({ dev: true, nonce: Utils.toHex(keyBinding(bundle.enclavePubKey)) });
    expect(JSON.stringify(api.calls.map((c) => c.body))).not.toContain(PROMPT);
  });

  it('a refused attestation stops the worker with the API’s reason', async () => {
    const api = await mockApi({ refuseAttest: true });
    const ollama = await mockOllama();
    const p = computeStart({ api: api.url, ollama: ollama.url, log: () => {}, exec: async () => null, pairPollMs: 10, signals: false, sealedDev: true });
    await expect(p).rejects.toThrow(/refused this machine's attestation.*dev attestation/);
    expect(api.of('/v1/worker/poll')).toHaveLength(0);
  });

  it('a machine keeps its mode: Open stays Open, Sealed stays Sealed', async () => {
    const api = await mockApi();
    const ollama = await mockOllama();
    writeComputeConfig(config(api.url));
    await expect(computeStart({ api: api.url, ollama: ollama.url, log: () => {}, exec: async () => null, signals: false, sealedDev: true })).rejects.toThrow(/paired in Open mode/);
    writeComputeConfig(config(api.url, 'sealed'));
    await expect(computeStart({ api: api.url, ollama: ollama.url, log: () => {}, exec: async () => null, signals: false })).rejects.toThrow(/paired as a Sealed machine/);
    expect(api.calls).toHaveLength(0);
  });

  it('Sealed needs Ollama on localhost; --sealed and --sealed-dev together is an error', async () => {
    expect(() => checkLocalOllama('http://10.0.0.5:11434')).toThrow(/localhost/);
    expect(() => checkLocalOllama('http://127.0.0.1:11434')).not.toThrow();
    await expect(computeStart({ ollama: 'http://10.0.0.5:11434', log: () => {}, exec: async () => null, signals: false, sealedDev: true })).rejects.toThrow(/localhost/);
    await expect(computeStart({ log: () => {}, exec: async () => null, signals: false, sealed: true, sealedDev: true })).rejects.toThrow(/not both/);
  });
});

describe('evidence parsing', () => {
  it('reads SEV-SNP certificates from the host’s auxblob GUID table', () => {
    const guidBytes = (g: string) => {
      const [a, b, c, d, e] = g.split('-');
      const le = (h: string) => Buffer.from(h, 'hex').reverse();
      return Buffer.concat([le(a), le(b), le(c), Buffer.from(d, 'hex'), Buffer.from(e, 'hex')]);
    };
    const vcek = Buffer.from('vcek-der'), ask = Buffer.from('ask-der!');
    const entry = (g: string, off: number, len: number) => {
      const b = Buffer.alloc(24);
      guidBytes(g).copy(b, 0);
      b.writeUInt32LE(off, 16);
      b.writeUInt32LE(len, 20);
      return b;
    };
    const head = 24 * 3;
    const aux = Buffer.concat([
      entry('63da758d-e664-4564-adc5-f4b93be8accd', head, vcek.length),
      entry('4ab7b379-bbac-4fe4-a02f-05aef327c782', head + vcek.length, ask.length),
      Buffer.alloc(24),
      vcek,
      ask,
    ]);
    expect(snpCertsFromAux(aux)).toEqual({ vcek: vcek.toString('base64'), ask: ask.toString('base64') });
    expect(snpCertsFromAux(null)).toEqual({});
  });

  it('measurement: SNP MEASUREMENT at 0x90; TDX hashes MRTD and RTMR0-3 (v4 and v5 offsets)', () => {
    const snp = Buffer.alloc(0x4a0);
    snp.fill(0xab, 0x90, 0x90 + 48);
    expect(measurementOf('sev-snp', snp)).toBe('ab'.repeat(48));
    const v4 = Buffer.alloc(48 + 584 + 64);
    v4.writeUInt16LE(4, 0);
    const v5 = Buffer.alloc(48 + 6 + 584 + 64);
    v5.writeUInt16LE(5, 0);
    for (const o of [136, 328, 376, 424, 472]) {
      v4.fill(o & 0xff, 48 + o, 48 + o + 48);
      v5.fill(o & 0xff, 54 + o, 54 + o + 48);
    }
    expect(measurementOf('tdx', v4)).toBe(measurementOf('tdx', v5));
    expect(measurementOf('tdx', v4)).toMatch(/^[0-9a-f]{64}$/);
  });
});
