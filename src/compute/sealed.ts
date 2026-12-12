/**
 * bComputeX Sealed mode, the worker's side (bcomputex-api docs/SEALED.md). The same message format as
 * bcomputex-api src/sealed/crypto.js: BRC-78 (EncryptedMessage in @bsv/sdk) both ways.
 *
 * In Sealed mode the worker runs inside a confidential VM (Intel TDX or AMD SEV-SNP, with an NVIDIA GPU in CC mode).
 * At start it makes a secp256k1 key in memory (never written anywhere), and asks the hardware for a report whose
 * 64-byte REPORTDATA names that key and the GPU evidence. Buyers check that report before sealing a job to the key,
 * so only this attested image can read their prompt. The bComputeX server only relays ciphertext.
 *
 * `--sealed-dev` makes a fake ('dev') attestation so the whole flow can be tested anywhere. It proves nothing, and
 * the bComputeX API accepts it only when started with SEALED_DEV=1 (never in production).
 */
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, rmdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { EncryptedMessage, Hash, PrivateKey, PublicKey, Random, Utils } from '@bsv/sdk';
import { JOB_ID, validateJob, type Job } from './job.js';

export const SEAL_V = 'bcx-sealed-v1';
const REQUEST = `${SEAL_V}/request`;
const ANSWER = `${SEAL_V}/answer`;
const BRC78_VERSION = '42421033';
const KEY_HEX = /^0[23][0-9a-f]{64}$/;
const B64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** The image measurement a dev bundle claims. A test API allowlists it with SEALED_MEASUREMENTS=dev=<this>. */
export const DEV_MEASUREMENT = Utils.toHex(Hash.sha256(Utils.toArray(`${SEAL_V}/dev-image`, 'utf8')));
/** Where Linux (6.7+) exposes TDX / SEV-SNP reports: configfs-tsm. */
export const TSM_ROOT = '/sys/kernel/config/tsm/report';

const hex = (a: number[]) => Utils.toHex(a);
const sha256Hex = (a: number[]) => hex(Hash.sha256(a));
const fromB64 = (s: string) => {
  if (typeof s !== 'string' || !B64.test(s)) throw new Error('not base64');
  return Utils.toArray(s, 'base64');
};

/** SHA-256("bcx-sealed-v1/enclave-key" || compressed key): names the key in the CPU report, and is the GPU nonce. */
export function keyBinding(pubHex: string): number[] {
  if (!KEY_HEX.test(pubHex)) throw new Error('enclave key must be a compressed secp256k1 public key (hex)');
  return Hash.sha256([...Utils.toArray(`${SEAL_V}/enclave-key`, 'utf8'), ...Utils.toArray(pubHex, 'hex')]);
}

/** REPORTDATA (hex, 64 bytes): keyBinding, then SHA-256 of the GPU evidence (zeros if none). */
export function reportDataFor(pubHex: string, gpuBlob?: number[] | Uint8Array | null): string {
  const gpu = gpuBlob && gpuBlob.length ? Hash.sha256(Array.from(gpuBlob)) : new Array<number>(32).fill(0);
  return hex([...keyBinding(pubHex), ...gpu]);
}

/** Sender and recipient keys from a BRC-78 header (no key needed). */
export function sealedHeader(ciphertextB64: string) {
  const bytes = fromB64(ciphertextB64);
  if (bytes.length < 4 + 33 + 33 + 32 + 32 + 16 + 1 || hex(bytes.slice(0, 4)) !== BRC78_VERSION) throw new Error('not a sealed message');
  return { sender: hex(bytes.slice(4, 37)), recipient: hex(bytes.slice(37, 70)), bytes };
}

export type SealedRequest = { v: 1; purpose: string; quoteId: string; model: string; maxTokens: number; input: unknown; nonce: string };

/** Enclave: open a request sealed to our key. Returns the buyer's per-job key to seal the answer back to. */
export function openRequest(ciphertextB64: string, enclaveKey: PrivateKey) {
  const { sender, recipient, bytes } = sealedHeader(ciphertextB64);
  if (recipient !== enclaveKey.toPublicKey().toString()) throw new Error('sealed for another enclave key (the worker restarted?)');
  const body = JSON.parse(Utils.toUTF8(EncryptedMessage.decrypt(bytes, enclaveKey))) as SealedRequest;
  if (!body || body.v !== 1 || body.purpose !== REQUEST || !body.input || typeof body.input !== 'object') throw new Error('not a bComputeX sealed request');
  return { buyerPubKey: sender, request: body, requestHash: sha256Hex(bytes) };
}

/** Enclave: seal the answer to the buyer's per-job key, naming the request it answers. */
export function sealAnswer(o: { enclaveKey: PrivateKey; buyerPubKey: string; requestHash: string; text: string; usage?: unknown }): string {
  const body = { v: 1, purpose: ANSWER, request: o.requestHash, text: String(o.text), usage: o.usage ?? null };
  return Utils.toBase64(EncryptedMessage.encrypt(Utils.toArray(JSON.stringify(body), 'utf8'), o.enclaveKey, PublicKey.fromString(o.buyerPubKey)));
}

/** Tests and buyers: seal a request (the same as bcomputex-api sealRequest). */
export function sealRequest(o: { enclavePubKey: string; quoteId: string; model: string; maxTokens: number; input: unknown; buyerKey?: PrivateKey }) {
  const buyerKey = o.buyerKey ?? PrivateKey.fromRandom();
  const body = { v: 1, purpose: REQUEST, quoteId: o.quoteId, model: o.model, maxTokens: o.maxTokens, input: o.input, nonce: hex(Random(16)) };
  const bytes = EncryptedMessage.encrypt(Utils.toArray(JSON.stringify(body), 'utf8'), buyerKey, PublicKey.fromString(o.enclavePubKey));
  return { ciphertext: Utils.toBase64(bytes), buyerKey, requestHash: sha256Hex(bytes) };
}

/** Tests and buyers: open an answer, checking it is from the enclave key and answers this request. */
export function openAnswer(ciphertextB64: string, buyerKey: PrivateKey, o: { enclavePubKey: string; requestHash: string }) {
  const { sender, bytes } = sealedHeader(ciphertextB64);
  if (sender !== o.enclavePubKey) throw new Error('the answer was not sealed by the attested enclave key');
  const body = JSON.parse(Utils.toUTF8(EncryptedMessage.decrypt(bytes, buyerKey))) as { v: number; purpose: string; request: string; text: string; usage: unknown };
  if (!body || body.v !== 1 || body.purpose !== ANSWER) throw new Error('not a bComputeX sealed answer');
  if (body.request !== o.requestHash) throw new Error('the answer is for another request');
  return { text: body.text, usage: body.usage };
}

// ---------------------------------------------------------------- attestation

export type AttestationBundle = {
  v: 1;
  kind: 'tdx+nvidia' | 'sev-snp+nvidia' | 'dev';
  enclavePubKey: string;
  imageMeasurement: string;
  evidence: { cpu: Record<string, unknown>; gpu: { blob: string } };
};

/** A dev bundle: anyone can make one; it proves nothing. Byte-for-byte what bcomputex-api devBundle makes. */
export function devBundle(enclavePubKey: string, imageMeasurement = DEV_MEASUREMENT): AttestationBundle {
  const nonce = hex(keyBinding(enclavePubKey));
  const blob = Utils.toArray(JSON.stringify({ dev: true, nonce }), 'utf8');
  return {
    v: 1,
    kind: 'dev',
    enclavePubKey,
    imageMeasurement,
    evidence: { cpu: { dev: true, reportData: reportDataFor(enclavePubKey, blob), measurement: imageMeasurement }, gpu: { blob: Utils.toBase64(blob) } },
  };
}

export class NotInEnclave extends Error {}

/**
 * Which TEE this machine is in, from configfs-tsm: we make a report entry and read its `provider`
 * (`tdx_guest` or `sev_guest`). Null when there is no TEE (an ordinary PC, a Mac, a normal VM).
 */
export function detectTee(root = TSM_ROOT): 'tdx' | 'sev-snp' | null {
  if (!existsSync(root)) return null;
  const dir = join(root, `bcx-${randomBytes(6).toString('hex')}`);
  try {
    mkdirSync(dir);
  } catch {
    return null;
  }
  try {
    const p = readFileSync(join(dir, 'provider'), 'utf8').trim();
    return p === 'tdx_guest' ? 'tdx' : p === 'sev_guest' ? 'sev-snp' : null;
  } catch {
    return null;
  } finally {
    try {
      rmdirSync(dir);
    } catch {}
  }
}

/** Ask the CPU for a signed report over our 64 bytes (configfs-tsm). */
export function cpuReport(reportDataHex: string, root = TSM_ROOT): { provider: string; outblob: Buffer; auxblob: Buffer | null } {
  const data = Buffer.from(reportDataHex, 'hex');
  if (data.length !== 64) throw new Error('REPORTDATA must be 64 bytes');
  const dir = join(root, `bcx-${randomBytes(6).toString('hex')}`);
  mkdirSync(dir);
  try {
    const gen0 = readFileSync(join(dir, 'generation'), 'utf8').trim();
    writeFileSync(join(dir, 'inblob'), data);
    const outblob = readFileSync(join(dir, 'outblob'));
    const provider = readFileSync(join(dir, 'provider'), 'utf8').trim();
    let auxblob: Buffer | null = null;
    try {
      auxblob = readFileSync(join(dir, 'auxblob'));
      if (!auxblob.length) auxblob = null;
    } catch {}
    // Another writer between our write and read would change `generation` by more than one: refuse that report.
    const gen1 = readFileSync(join(dir, 'generation'), 'utf8').trim();
    if (Number(gen1) !== Number(gen0) + 1) throw new Error('the attestation report changed while it was read; try again');
    return { provider, outblob, auxblob };
  } finally {
    try {
      rmdirSync(dir);
    } catch {}
  }
}

/** SEV-SNP: the certificates the host hands over in `auxblob` (a GUID table), as base64 DER. */
export function snpCertsFromAux(aux: Buffer | null): { vcek?: string; ask?: string; ark?: string } {
  if (!aux) return {};
  const guids: Record<string, 'vcek' | 'ask' | 'ark'> = {
    '63da758d-e664-4564-adc5-f4b93be8accd': 'vcek',
    '4ab7b379-bbac-4fe4-a02f-05aef327c782': 'ask',
    'c0b406a4-a803-4952-9743-3fb6014cd0ae': 'ark',
  };
  const guid = (b: Buffer) => {
    const h = (x: Buffer) => x.toString('hex');
    const le = (x: Buffer) => h(Buffer.from(x).reverse());
    return `${le(b.subarray(0, 4))}-${le(b.subarray(4, 6))}-${le(b.subarray(6, 8))}-${h(b.subarray(8, 10))}-${h(b.subarray(10, 16))}`;
  };
  const out: { vcek?: string; ask?: string; ark?: string } = {};
  for (let i = 0; i + 24 <= aux.length; i += 24) {
    const g = aux.subarray(i, i + 16);
    if (g.every((x) => x === 0)) break;
    const off = aux.readUInt32LE(i + 16);
    const len = aux.readUInt32LE(i + 20);
    const name = guids[guid(g)];
    if (name && off + len <= aux.length) out[name] = aux.subarray(off, off + len).toString('base64');
  }
  return out;
}

/** The image measurement we claim, read from the report: SNP MEASUREMENT, or SHA-256(MRTD||RTMR0..3) for TDX. */
export function measurementOf(kind: 'tdx' | 'sev-snp', report: Buffer): string {
  if (kind === 'sev-snp') {
    if (report.length < 0x2a0) throw new Error('SEV-SNP report too short');
    return report.subarray(0x90, 0x90 + 48).toString('hex');
  }
  if (report.length < 48 + 584) throw new Error('TDX quote too short');
  const v = report.readUInt16LE(0);
  const body = v === 5 ? 48 + 6 : 48;
  const at = (o: number) => report.subarray(body + o, body + o + 48);
  return Utils.toHex(Hash.sha256(Array.from(Buffer.concat([at(136), at(328), at(376), at(424), at(472)]))));
}

export type Exec = (cmd: string, args: string[]) => Promise<Buffer>;
const run: Exec = (cmd, args) =>
  new Promise((resolve, reject) =>
    execFile(cmd, args, { encoding: 'buffer', timeout: 120_000, maxBuffer: 8 * 1024 * 1024 }, (e, out) => (e ? reject(e) : resolve(out))),
  );

export type AttestOptions = {
  /** 'dev' only with --sealed-dev */
  dev: boolean;
  enclaveKey: PrivateKey;
  /** configfs-tsm root (tests point it at a fake) */
  tsmRoot?: string;
  /**
   * A command that prints this machine's NVIDIA GPU attestation evidence for a nonce (hex, given as its last
   * argument), e.g. a wrapper around NVIDIA's `nvattest`. From BWALLETX_GPU_EVIDENCE_CMD.
   */
  gpuEvidenceCmd?: string;
  exec?: Exec;
};

/**
 * The attestation bundle for this run. Real mode refuses (NotInEnclave) on anything that is not a TDX or SEV-SNP
 * guest with GPU evidence: it never falls back to dev.
 */
export async function makeAttestation(o: AttestOptions): Promise<AttestationBundle> {
  const pub = o.enclaveKey.toPublicKey().toString();
  if (o.dev) return devBundle(pub);
  const tee = detectTee(o.tsmRoot);
  if (!tee)
    throw new NotInEnclave(
      'Sealed mode needs a confidential VM (Intel TDX or AMD SEV-SNP, Linux 6.7+ with configfs-tsm) and this machine is not one. ' +
        'Run without --sealed to sell in Open mode. (--sealed-dev exists for tests only; it is not private.)',
    );
  if (!o.gpuEvidenceCmd)
    throw new NotInEnclave(
      'Sealed mode needs NVIDIA GPU attestation evidence. Set BWALLETX_GPU_EVIDENCE_CMD to a command that prints the evidence ' +
        'for the nonce given as its last argument (for example a wrapper around NVIDIA nvattest), with the GPU in CC mode.',
    );
  const [cmd, ...args] = o.gpuEvidenceCmd.trim().split(/\s+/);
  const nonce = hex(keyBinding(pub));
  const gpu = await (o.exec ?? run)(cmd, [...args, nonce]);
  if (!gpu.length) throw new NotInEnclave('The GPU evidence command printed nothing.');
  const rep = cpuReport(reportDataFor(pub, gpu), o.tsmRoot);
  if ((tee === 'tdx' && rep.provider !== 'tdx_guest') || (tee === 'sev-snp' && rep.provider !== 'sev_guest')) throw new NotInEnclave('The TEE provider changed while attesting.');
  const cpu: Record<string, unknown> =
    tee === 'tdx' ? { quote: rep.outblob.toString('base64') } : { report: rep.outblob.toString('base64'), ...snpCertsFromAux(rep.auxblob) };
  // TODO(sealed): when the host does not hand over the VCEK in auxblob, fetch it (and the ASK/ARK) from AMD KDS.
  return {
    v: 1,
    kind: tee === 'tdx' ? 'tdx+nvidia' : 'sev-snp+nvidia',
    enclavePubKey: pub,
    imageMeasurement: measurementOf(tee, rep.outblob),
    evidence: { cpu, gpu: { blob: gpu.toString('base64') } },
  };
}

/** Sealed jobs must stay on this machine: Ollama only on localhost. */
export function checkLocalOllama(url: string) {
  const u = new URL(url);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))
    throw new Error(`In Sealed mode Ollama must run inside this machine (localhost), not at ${u.host}: the prompt would leave the enclave.`);
}

export const DEV_BANNER = [
  '',
  '!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!',
  '!!  SEALED-DEV: TEST MODE. THIS IS NOT PRIVATE.                               !!',
  '!!  The attestation is fake. The owner of this computer CAN read every job.   !!',
  '!!  bComputeX accepts it only on a test API (SEALED_DEV=1), never in prod.    !!',
  '!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!',
  '',
].join('\n');

// ---------------------------------------------------------------- sealed jobs

export type OpenedJob = { ok: true; job: Job; buyerPubKey: string; requestHash: string } | { ok: false; id: string | null; reason: string };

/**
 * A sealed job from the API: open it with the enclave key, then check it exactly like an Open job. The model and
 * limits the server sent must match the ones the buyer sealed, so nobody in the middle can change them.
 */
export function openSealedJob(raw: unknown, enclaveKey: PrivateKey, localModels: readonly string[]): OpenedJob {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  const id = r && typeof r.id === 'string' && JOB_ID.test(r.id) ? r.id : null;
  const no = (reason: string): OpenedJob => ({ ok: false, id, reason });
  if (!r || !id) return no('job id missing or not plain');
  if (r.input !== undefined) return no('a plain job reached a Sealed worker: refused, it was not run');
  const s = r.sealed as { ciphertext?: unknown } | undefined;
  if (!s || typeof s.ciphertext !== 'string') return no('sealed job without ciphertext');
  let opened;
  try {
    opened = openRequest(s.ciphertext, enclaveKey);
  } catch (e) {
    return no(`could not open the sealed job: ${e instanceof Error ? e.message : String(e)}`);
  }
  const q = opened.request;
  if (q.model !== r.model) return no('the model sent with the job is not the one the buyer sealed');
  if (q.maxTokens !== r.maxTokens) return no('maxTokens sent with the job is not what the buyer sealed');
  const checked = validateJob({ id, kind: r.kind, model: r.model, maxTokens: r.maxTokens, input: q.input }, localModels);
  if (!checked.ok) return checked;
  // The buyer paid for `inputTokens`; refuse input far beyond it (about 4 bytes a token, with room to spare).
  const it = r.inputTokens;
  if (typeof it === 'number' && Number.isFinite(it) && Buffer.byteLength(JSON.stringify(checked.job.messages)) > it * 6 + 512)
    return no(`the sealed input is much longer than the ${it} input tokens paid for`);
  return { ok: true, job: checked.job, buyerPubKey: opened.buyerPubKey, requestHash: opened.requestHash };
}
