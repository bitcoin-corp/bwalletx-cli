/**
 * What never goes into a bRecordX record. Runs on the plain text before it is sealed.
 *
 * Refused (the whole turn is not recorded): a wallet's master secrets, which must never be copied anywhere even
 * sealed: a recovery phrase (12/15/18/21/24 BIP-39 words in a row), a WIF private key that checks out, an xprv.
 * Redacted (replaced by a [redacted: kind] marker, the rest is recorded): API keys and tokens with a known shape,
 * PEM private keys, "secret = …" style assignments, and 64-hex values sitting next to a word like "private key".
 * Plain 64-hex values on their own (txids, hashes) are kept: they are everywhere in our work and are public.
 */
import { Mnemonic, PrivateKey } from '@bsv/sdk';

export type ScrubResult = { text: string; redacted: Record<string, number>; refused?: string };

let words: Set<string> | null = null;
const wordlist = () => (words ??= new Set((new Mnemonic() as unknown as { Wordlist?: { value?: string[] } }).Wordlist?.value ?? []));

const REDACT: [string, RegExp][] = [
  ['private key block', /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g],
  ['Anthropic key', /\bsk-ant-[A-Za-z0-9_-]{20,}/g],
  ['OpenAI key', /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}/g],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/g],
  ['AWS key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ['Slack token', /\bxox[abposr]-[A-Za-z0-9-]{10,}/g],
  ['Google key', /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ['Stripe key', /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{20,}/g],
  ['JWT', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g],
  ['Vercel token', /\b(?:vercel_|vc_)[A-Za-z0-9]{24,}/g],
  ['database URL password', /\b((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s/@]+:)[^@\s]+(@)/g],
];
/** `NAME_SECRET=value`, `"password": "value"`, `api_key: value`: keep the name, drop the value. */
const ASSIGN = /\b([A-Za-z0-9_.-]*(?:secret|passw(?:or)?d|passphrase|api[_-]?key|access[_-]?key|auth[_-]?token|private[_-]?key|client[_-]?secret|wif)[A-Za-z0-9_.-]*["']?\s*[:=]\s*["']?)([^\s"',;]{6,})/gi;
/** A 64-hex value with a key-ish word just before it. */
const HEX_KEY = /\b((?:priv(?:ate)?[ _-]?key|secret|seed|wif|signing key)[^\n]{0,24}?)\b([0-9a-fA-F]{64})\b/gi;
const WIF = /\b[5KLc9][1-9A-HJ-NP-Za-km-z]{50,51}\b/g;
const XPRV = /\b[xt]prv[1-9A-HJ-NP-Za-km-z]{100,112}\b/;

const isWif = (s: string) => {
  try {
    PrivateKey.fromWif(s);
    return true;
  } catch {
    return false;
  }
};

const validPhrase = (ws: string[]) => {
  try {
    return new Mnemonic(ws.join(' ')).check();
  } catch {
    return false;
  }
};

/**
 * A recovery phrase: 12, 15, 18, 21 or 24 BIP-39 words in a row whose checksum is valid, or any unbroken run of
 * 15+ BIP-39 words (too long to be prose; a phrase with a typo still counts).
 */
export function hasRecoveryPhrase(text: string): boolean {
  const list = wordlist();
  if (list.size === 0) return false;
  const runs: string[][] = [[]];
  for (const w of text.toLowerCase().split(/[^a-z]+/)) {
    if (!w) continue;
    if (list.has(w)) runs[runs.length - 1].push(w);
    else if (runs[runs.length - 1].length) runs.push([]);
  }
  for (const run of runs) {
    if (run.length >= 15) return true;
    if (run.length < 12) continue;
    for (const n of [12, 15, 18, 21, 24])
      for (let i = 0; i + n <= run.length; i++) if (validPhrase(run.slice(i, i + n))) return true;
  }
  return false;
}

export function scrub(input: string): ScrubResult {
  const redacted: Record<string, number> = {};
  const count = (kind: string) => (redacted[kind] = (redacted[kind] ?? 0) + 1);
  if (XPRV.test(input)) return { text: '', redacted, refused: 'an extended private key (xprv)' };
  for (const m of input.match(WIF) ?? []) if (isWif(m)) return { text: '', redacted, refused: 'a private key (WIF)' };
  if (hasRecoveryPhrase(input)) return { text: '', redacted, refused: 'what looks like a recovery phrase' };

  let text = input;
  for (const [kind, re] of REDACT)
    text = text.replace(re, (...m: string[]) => {
      count(kind);
      return kind === 'database URL password' ? `${m[1]}[redacted]${m[2]}` : `[redacted: ${kind}]`;
    });
  text = text.replace(ASSIGN, (_all, name: string, value: string) => {
    if (value.startsWith('[redacted')) return name + value;
    count('secret value');
    return `${name}[redacted]`;
  });
  text = text.replace(HEX_KEY, (_all, before: string) => {
    count('hex key');
    return `${before}[redacted: hex key]`;
  });
  return { text, redacted };
}
