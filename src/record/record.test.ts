import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Mnemonic, PrivateKey } from '@bsv/sdk';
import { fitBody, MAX_BYTES, openWithKey, seal, type Envelope, type RecordBody } from './seal.js';
import { hasRecoveryPhrase, scrub } from './scrub.js';
import { readTurns, turnsFromLines } from './transcript.js';
import { recordFromHook } from './hook.js';
import { install, isInstalled, uninstall, hookCommand } from './claudeSettings.js';
import { recordOff, recordOn, recordStatus } from './actions.js';
import { readRecordConfig, setPaused } from './store.js';

// Never touch the real ~/.claude, ~/.cursor, ~/.codex or ~/.bwalletx: every test runs with all of them in a temp dir.
const ENV_KEYS = ['HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'BWALLETX_HOME'] as const;
let sandbox: string;
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'brx-env-'));
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.HOME = join(sandbox, 'home');
  process.env.CLAUDE_CONFIG_DIR = join(sandbox, 'home', '.claude');
  process.env.CODEX_HOME = join(sandbox, 'home', '.codex');
  process.env.BWALLETX_HOME = join(sandbox, 'home', '.bwalletx');
});
afterEach(() => {
  for (const k of ENV_KEYS) if (saved[k] === undefined) delete process.env[k];
  else process.env[k] = saved[k];
  rmSync(sandbox, { recursive: true, force: true });
});

const body = (asked: string, answered: string): RecordBody => ({ v: 1, tool: 'Claude Code', asked, answered, at: '2026-12-11T12:00:00.000Z' });

describe('seal', () => {
  it('only the owner opens it: the recorder never has the owner key', async () => {
    const owner = PrivateKey.fromRandom();
    const x = await seal(owner.toPublicKey().toString(), body('what is 2+2?', '4'));
    expect(x.brecordx).toBe(1);
    expect(x.protocolID).toEqual([2, 'brecordx']);
    expect(x.sender).toMatch(/^0[23][0-9a-f]{64}$/);
    expect(x.ciphertext).not.toContain('2+2');
    expect(await openWithKey(owner, x)).toMatchObject({ asked: 'what is 2+2?', answered: '4' });
    await expect(openWithKey(PrivateKey.fromRandom(), x)).rejects.toThrow();
  });
  it('every record gets its own key ID and sender', async () => {
    const k = PrivateKey.fromRandom().toPublicKey().toString();
    const [a, b] = [await seal(k, body('a', 'b')), await seal(k, body('a', 'b'))];
    expect(a.keyID).not.toBe(b.keyID);
    expect(a.sender).not.toBe(b.sender);
  });
  it('refuses an owner that is not an identity key', async () => {
    await expect(seal('not-a-key', body('a', 'b'))).rejects.toThrow(/identity key/);
  });
  it('cuts text that would not fit in one record, with a note', () => {
    const big = fitBody(body('q', 'x'.repeat(MAX_BYTES * 2)));
    expect(Buffer.byteLength(JSON.stringify(big))).toBeLessThanOrEqual(MAX_BYTES);
    expect(big.answered).toMatch(/cut here/);
    expect(big.asked).toBe('q');
  });
});

describe('scrub', () => {
  it('takes out API keys and secret values, keeps the rest', () => {
    const r = scrub('use sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123 and OPENAI_API_KEY=abc123def456 then go');
    expect(r.refused).toBeUndefined();
    expect(r.text).not.toContain('sk-ant-api03');
    expect(r.text).not.toContain('abc123def456');
    expect(r.text).toContain('then go');
    expect(r.redacted['Anthropic key']).toBe(1);
  });
  it('keeps txids and hashes (public, and everywhere in our work)', () => {
    const txid = 'a'.repeat(64);
    expect(scrub(`the txid is ${txid}`).text).toContain(txid);
    expect(scrub(`private key: ${'b'.repeat(64)}`).text).not.toContain('b'.repeat(64));
  });
  it('drops a database password but keeps the URL', () => {
    expect(scrub('postgres://app:hunter2secret@db.local:5432/x').text).toBe('postgres://app:[redacted]@db.local:5432/x');
  });
  it('refuses a turn holding a WIF key or a recovery phrase', () => {
    expect(scrub(`key ${PrivateKey.fromRandom().toWif()}`).refused).toMatch(/WIF/);
    expect(scrub(`my words: ${Mnemonic.fromRandom().mnemonic}`).refused).toMatch(/recovery phrase/);
  });
  it('does not mistake ordinary writing for a recovery phrase', () => {
    expect(hasRecoveryPhrase('Can you check the build again and fix the test that failed on the main branch today?')).toBe(false);
    expect(hasRecoveryPhrase('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon')).toBe(false);
  });
});

// Transcript lines in the shape Claude Code writes them.
const human = (text: string, ts = '2026-12-11T10:00:00Z') => JSON.stringify({ type: 'user', origin: { kind: 'human' }, timestamp: ts, message: { role: 'user', content: text } });
const said = (text: string, ts = '2026-12-11T10:00:05Z') =>
  JSON.stringify({ type: 'assistant', timestamp: ts, message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text }] } });
const noise = [
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'secret thoughts' }] } }),
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } }),
  JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'file list' }] } }),
  JSON.stringify({ type: 'user', isMeta: true, message: { content: 'Stop hook feedback: …' } }),
  JSON.stringify({ type: 'user', isCompactSummary: true, message: { content: 'This session is being continued…' } }),
  JSON.stringify({ type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'subagent text' }] } }),
  JSON.stringify({ type: 'ai-title', aiTitle: 'x' }),
];

describe('transcript', () => {
  it('pairs what you typed with the text Claude wrote, and nothing else', () => {
    const t = turnsFromLines([human('fix the bug'), ...noise, said('Looking now.'), ...noise, said('Fixed it.'), human('thanks'), said('Any time.')]);
    expect(t).toHaveLength(2);
    expect(t[0]).toMatchObject({ asked: 'fix the bug', answered: 'Looking now.\n\nFixed it.', model: 'claude-opus-5-5' });
    expect(t[1]).toMatchObject({ asked: 'thanks', answered: 'Any time.' });
    expect(JSON.stringify(t)).not.toMatch(/secret thoughts|file list|subagent|Stop hook|continued/);
  });
  it('text after the cursor with no new prompt is a carried-on turn', () => {
    expect(turnsFromLines([said('more')])[0]).toMatchObject({ continued: true, asked: '', answered: 'more' });
  });
});

describe('the Stop hook', () => {
  let dir: string;
  const prev = process.env.BWALLETX_HOME;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'brx-'));
    process.env.BWALLETX_HOME = join(dir, 'home');
  });
  afterEach(() => {
    process.env.BWALLETX_HOME = prev;
    rmSync(dir, { recursive: true, force: true });
  });
  const setUp = () => {
    const owner = PrivateKey.fromRandom();
    const settingsFile = join(dir, 'claude', 'settings.json');
    const script = join(dir, 'recordHook.js');
    writeFileSync(script, '');
    recordOn({ to: owner.toPublicKey().toString(), settingsFile, scriptPath: script, nodePath: '/usr/bin/node' });
    return { owner, settingsFile };
  };
  const records = (): Envelope[] => {
    const root = join(process.env.BWALLETX_HOME!, 'records');
    return readdirSync(root)
      .filter((d) => /^\d{4}-/.test(d))
      .flatMap((d) => readdirSync(join(root, d)).map((f) => JSON.parse(readFileSync(join(root, d, f), 'utf8')) as Envelope));
  };

  it('does nothing until recording is set up', async () => {
    expect(await recordFromHook({ session_id: 's', transcript_path: '/nope.jsonl' })).toMatchObject({ recorded: 0, skipped: 'not set up' });
  });

  it('seals each new turn once, to the owner', async () => {
    const { owner } = setUp();
    const tr = join(dir, 'session.jsonl');
    writeFileSync(tr, [human('an old turn'), said('old answer'), human('first'), ...noise, said('one')].join('\n') + '\n');
    const input = { session_id: 'abc', transcript_path: tr, cwd: '/Users/me/projects/shop' };

    // First Stop in a session: only the turn that just finished.
    expect(await recordFromHook(input)).toEqual({ recorded: 1, refused: 0 });
    let all = records();
    expect(all).toHaveLength(1);
    const opened = await openWithKey(owner, all[0]);
    expect(opened).toMatchObject({ tool: 'Claude Code', asked: 'first', answered: 'one', project: 'shop', session: 'abc', model: 'claude-opus-5-5' });

    // Nothing new: nothing recorded.
    expect(await recordFromHook(input)).toEqual({ recorded: 0, refused: 0 });

    // Two more turns, then a Stop.
    appendFileSync(tr, [human('second'), said('two'), human('third'), said('three')].join('\n') + '\n');
    expect(await recordFromHook(input)).toEqual({ recorded: 2, refused: 0 });
    all = records();
    const texts = await Promise.all(all.map((x) => openWithKey(owner, x)));
    expect(texts.map((b) => b.asked).sort()).toEqual(['first', 'second', 'third']);
    expect(recordStatus({ settingsFile: join(dir, 'claude', 'settings.json') })).toMatchObject({ records: 3, hookInstalled: true, paused: false });
  });

  it('redacts secrets inside the seal and refuses turns holding a wallet secret', async () => {
    const { owner } = setUp();
    const tr = join(dir, 'session.jsonl');
    writeFileSync(tr, [human('deploy with token ghp_abcdefghijklmnopqrstuvwxyz0123456789'), said('done')].join('\n') + '\n');
    await recordFromHook({ session_id: 's1', transcript_path: tr });
    const [x] = records();
    const b = await openWithKey(owner, x);
    expect(b.asked).not.toContain('ghp_');
    expect(b.redacted).toEqual({ 'GitHub token': 1 });

    appendFileSync(tr, [human(`import ${PrivateKey.fromRandom().toWif()}`), said('ok')].join('\n') + '\n');
    expect(await recordFromHook({ session_id: 's1', transcript_path: tr })).toEqual({ recorded: 0, refused: 1 });
    expect(records()).toHaveLength(1);
    const refusedLog = readFileSync(join(process.env.BWALLETX_HOME!, 'records', 'refused.jsonl'), 'utf8');
    expect(refusedLog).toMatch(/WIF/);
    expect(refusedLog).not.toMatch(/import /);
  });

  it('records nothing while paused, and does not catch up afterwards', async () => {
    setUp();
    const tr = join(dir, 'session.jsonl');
    writeFileSync(tr, [human('a'), said('b')].join('\n') + '\n');
    await recordFromHook({ session_id: 's', transcript_path: tr });
    setPaused(true);
    appendFileSync(tr, [human('private'), said('shh')].join('\n') + '\n');
    expect(await recordFromHook({ session_id: 's', transcript_path: tr })).toMatchObject({ recorded: 0, skipped: 'paused' });
    setPaused(false);
    // The cursor did not move while paused, so the paused turn would be read now: it must not be.
    appendFileSync(tr, [human('after'), said('yes')].join('\n') + '\n');
    await recordFromHook({ session_id: 's', transcript_path: tr });
    expect(records().length).toBe(2);
  });

  it('two recorders at once (plugin and settings hook) record a turn only once', async () => {
    setUp();
    const tr = join(dir, 'session.jsonl');
    writeFileSync(tr, [human('a'), said('b')].join('\n') + '\n');
    const input = { session_id: 'race', transcript_path: tr };
    const results = await Promise.all([recordFromHook(input), recordFromHook(input), recordFromHook(input)]);
    expect(results.reduce((n, r) => n + r.recorded, 0)).toBe(1);
    expect(records()).toHaveLength(1);
  });

  it('--plugin sets the key without touching settings.json', () => {
    const settingsFile = join(dir, 'claude', 'settings.json');
    const r = recordOn({ to: PrivateKey.fromRandom().toPublicKey().toString(), plugin: true, settingsFile, scriptPath: '/missing.js' });
    expect(r.settings).toBeNull();
    expect(existsSync(settingsFile)).toBe(false);
    expect(recordStatus({ settingsFile })).toMatchObject({ setUp: true, plugin: true, hookInstalled: false });
  });

  it('recordOff removes the hook and keeps the records', async () => {
    const { settingsFile } = setUp();
    expect(isInstalled(settingsFile)).toBe(true);
    expect(recordOff({ settingsFile }).removed).toBe(true);
    expect(isInstalled(settingsFile)).toBe(false);
    expect(readRecordConfig()).not.toBeNull();
  });
});

describe('Claude Code settings', () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'brx-settings-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('adds one Stop hook, keeps everything else, and replaces an older one of ours', () => {
    const f = join(dir, 'settings.json');
    const theirs = { model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }], PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'guard' }] }] } };
    writeFileSync(f, JSON.stringify(theirs));
    install(hookCommand('/usr/bin/node', '/a/recordHook.js'), f);
    install(hookCommand('/usr/bin/node', '/b/recordHook.js'), f);
    const s = JSON.parse(readFileSync(f, 'utf8'));
    expect(s.model).toBe('opus');
    expect(s.hooks.PreToolUse).toEqual(theirs.hooks.PreToolUse);
    const cmds = s.hooks.Stop.flatMap((g: { hooks: { command: string }[] }) => g.hooks.map((h) => h.command));
    expect(cmds).toEqual(['say done', '"/usr/bin/node" "/b/recordHook.js" bwalletx-record-hook']);
    expect(readdirSync(dir).some((n) => n.startsWith('settings.json.bwalletx-backup-'))).toBe(true);

    expect(uninstall(f)).toBe(true);
    expect(JSON.parse(readFileSync(f, 'utf8'))).toEqual(theirs);
    expect(uninstall(f)).toBe(false);
  });

  it('leaves a settings file it cannot read alone', () => {
    const f = join(dir, 'settings.json');
    writeFileSync(f, '{ not json');
    expect(() => install('x bwalletx-record-hook', f)).toThrow(/not valid JSON/);
    expect(readFileSync(f, 'utf8')).toBe('{ not json');
    expect(existsSync(join(dir, 'settings.json.bwalletx-backup'))).toBe(false);
  });
});

describe('readTurns', () => {
  it('first read of a session takes only the last turn; later reads start at the cursor', () => {
    const dir = mkdtempSync(join(tmpdir(), 'brx-tr-'));
    try {
      const f = join(dir, 't.jsonl');
      writeFileSync(f, [human('one'), said('1'), human('two'), said('2')].join('\n') + '\n' + '{"partial":');
      const first = readTurns(f, null);
      expect(first.turns.map((t) => t.asked)).toEqual(['two']);
      // The partial last line is not past the cursor yet.
      appendFileSync(f, '1}\n' + [human('three'), said('3')].join('\n') + '\n');
      expect(readTurns(f, first.end).turns.map((t) => t.asked)).toEqual(['three']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
