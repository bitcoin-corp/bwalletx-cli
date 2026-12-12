import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrivateKey } from '@bsv/sdk';
import { openWithKey, type Envelope } from './seal.js';
import { parseCodex, parseCursor, recordFromSource, replyFor } from './sources.js';
import * as cursor from './cursorHooks.js';
import * as codex from './codexHooks.js';
import * as claude from './claudeSettings.js';
import { hookCommand } from './hookFiles.js';
import { chooseTools, recordOff, recordOn, recordStatus } from './actions.js';
import { setPaused } from './store.js';

// Never touch the real ~/.claude, ~/.cursor, ~/.codex or ~/.bwalletx: every test runs with all of them in a temp dir.
const ENV_KEYS = ['HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'BWALLETX_HOME'] as const;
let dir: string;
let H: string;
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brx-src-'));
  H = join(dir, 'home');
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.HOME = H;
  process.env.CLAUDE_CONFIG_DIR = join(H, '.claude');
  process.env.CODEX_HOME = join(H, '.codex');
  process.env.BWALLETX_HOME = join(H, '.bwalletx');
});
afterEach(() => {
  for (const k of ENV_KEYS) if (saved[k] === undefined) delete process.env[k];
  else process.env[k] = saved[k];
  rmSync(dir, { recursive: true, force: true });
});

const CMD = hookCommand('/usr/local/bin/node', '/opt/bwalletx/dist/recordHook.js', 'cursor');
const CODEX_CMD = hookCommand('/usr/local/bin/node', '/opt/bwalletx/dist/recordHook.js', 'codex');
const backups = (d: string) => readdirSync(d).filter((n) => n.includes('.bwalletx-backup-'));

describe('the paths follow the env overrides (tests never see the real ones)', () => {
  it('Cursor follows HOME, Codex follows CODEX_HOME, Claude Code follows CLAUDE_CONFIG_DIR', () => {
    expect(cursor.cursorHooksPath()).toBe(join(H, '.cursor', 'hooks.json'));
    expect(codex.codexHooksPath()).toBe(join(H, '.codex', 'hooks.json'));
    expect(claude.claudeSettingsPath()).toBe(join(H, '.claude', 'settings.json'));
  });
});

describe('Cursor hooks.json', () => {
  it('creates the file when there is none, and deletes it again on removal', () => {
    const f = cursor.cursorHooksPath();
    cursor.install(CMD, f);
    const s = JSON.parse(readFileSync(f, 'utf8'));
    expect(s).toEqual({
      version: 1,
      hooks: { beforeSubmitPrompt: [{ command: CMD, timeout: 15 }], afterAgentResponse: [{ command: CMD, timeout: 15 }] },
    });
    expect(cursor.isInstalled(f)).toBe(true);
    expect(cursor.uninstall(f)).toBe(true);
    expect(existsSync(f)).toBe(false);
    expect(cursor.isInstalled(f)).toBe(false);
    expect(cursor.uninstall(f)).toBe(false);
  });

  it('re-installing keeps one entry per event, and removal puts the old file back byte for byte', () => {
    const f = join(dir, 'cursor', 'hooks.json');
    mkdirSync(join(dir, 'cursor'));
    // Their own file, in their own formatting (4 spaces, no final newline), with hooks of their own.
    const theirs =
      '{\n    "version": 1,\n    "hooks": {\n        "afterFileEdit": [\n            { "command": "./hooks/format.sh" }\n        ],\n        "afterAgentResponse": [{"command": "./hooks/log.sh"}]\n    }\n}';
    writeFileSync(f, theirs);
    cursor.install(CMD, f);
    cursor.install(CMD.replace('/opt/', '/usr/lib/'), f);
    const s = JSON.parse(readFileSync(f, 'utf8'));
    expect(s.hooks.afterFileEdit).toEqual([{ command: './hooks/format.sh' }]);
    expect(s.hooks.afterAgentResponse.map((h: { command: string }) => h.command)).toEqual(['./hooks/log.sh', CMD.replace('/opt/', '/usr/lib/')]);
    expect(s.hooks.beforeSubmitPrompt).toHaveLength(1);
    expect(readFileSync(f, 'utf8')).toMatch(/^\{\n {4}"version": 1/); // their indentation kept
    expect(backups(join(dir, 'cursor')).length).toBeGreaterThan(0);

    expect(cursor.uninstall(f)).toBe(true);
    expect(readFileSync(f, 'utf8')).toBe(theirs);
  });

  it('removal keeps changes they made after ours went in', () => {
    const f = join(dir, 'hooks.json');
    writeFileSync(f, JSON.stringify({ version: 1, hooks: { stop: [{ command: 'a' }] } }, null, 2) + '\n');
    cursor.install(CMD, f);
    const s = JSON.parse(readFileSync(f, 'utf8'));
    s.hooks.stop.push({ command: 'b' });
    writeFileSync(f, JSON.stringify(s, null, 2) + '\n');
    cursor.uninstall(f);
    expect(JSON.parse(readFileSync(f, 'utf8'))).toEqual({ version: 1, hooks: { stop: [{ command: 'a' }, { command: 'b' }] } });
  });

  it('leaves a file it cannot read alone', () => {
    const f = join(dir, 'hooks.json');
    writeFileSync(f, '{ "version": 1, ');
    expect(() => cursor.install(CMD, f)).toThrow(/not valid JSON/);
    expect(readFileSync(f, 'utf8')).toBe('{ "version": 1, ');
    expect(backups(dir)).toEqual([]);
  });
});

describe('Codex hooks.json', () => {
  it('adds UserPromptSubmit and Stop, idempotently, and removes only ours', () => {
    const f = codex.codexHooksPath();
    mkdirSync(join(H, '.codex'), { recursive: true });
    const theirs = {
      description: 'my hooks',
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: 'python3 ~/.codex/hooks/stop_continue.py', timeout: 30 }] }],
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'guard' }] }],
      },
    };
    const text = JSON.stringify(theirs, null, 2) + '\n';
    writeFileSync(f, text);
    codex.install(CODEX_CMD, f);
    codex.install(CODEX_CMD, f);
    const s = JSON.parse(readFileSync(f, 'utf8'));
    expect(s.description).toBe('my hooks');
    expect(s.hooks.PreToolUse).toEqual(theirs.hooks.PreToolUse);
    const cmds = (e: string) => s.hooks[e].flatMap((g: { hooks: { command: string }[] }) => g.hooks.map((h) => h.command));
    expect(cmds('Stop')).toEqual(['python3 ~/.codex/hooks/stop_continue.py', CODEX_CMD]);
    expect(cmds('UserPromptSubmit')).toEqual([CODEX_CMD]);
    expect(s.hooks.UserPromptSubmit[0].hooks[0]).toEqual({ type: 'command', command: CODEX_CMD, timeout: 15 });
    expect(codex.isInstalled(f)).toBe(true);

    expect(codex.uninstall(f)).toBe(true);
    expect(readFileSync(f, 'utf8')).toBe(text);
    expect(codex.isInstalled(f)).toBe(false);
  });

  it('never touches config.toml, so an existing notify program keeps working', () => {
    const toml = join(H, '.codex', 'config.toml');
    mkdirSync(join(H, '.codex'), { recursive: true });
    const conf = '# mine\nmodel = "gpt-5.5-codex"\nnotify = ["python3", "/Users/me/notify.py"]  # ping me\n\n[features]\nweb_search = true\n';
    writeFileSync(toml, conf);
    recordOn({ to: PrivateKey.fromRandom().toPublicKey().toString(), for: 'codex', scriptPath: hookScript(), nodePath: '/usr/bin/node' });
    expect(readFileSync(toml, 'utf8')).toBe(conf);
    recordOff();
    expect(readFileSync(toml, 'utf8')).toBe(conf);
    expect(existsSync(codex.codexHooksPath())).toBe(false);
  });

  it('notices when config.toml switches hooks off', () => {
    const toml = join(dir, 'config.toml');
    writeFileSync(toml, 'model = "x"\n[features]\nweb_search = true\n');
    expect(codex.hooksDisabled(toml)).toBe(false);
    writeFileSync(toml, 'model = "x"\n[features]\nhooks = false # off for now\n');
    expect(codex.hooksDisabled(toml)).toBe(true);
    writeFileSync(toml, '[features]\ncodex_hooks = false\n');
    expect(codex.hooksDisabled(toml)).toBe(true);
    writeFileSync(toml, '[profiles.fast]\nhooks = false\n');
    expect(codex.hooksDisabled(toml)).toBe(false);
    expect(codex.hooksDisabled(join(dir, 'none.toml'))).toBe(false);
  });
});

describe('Claude Code settings, byte for byte', () => {
  it('removal puts back a file in their own formatting exactly', () => {
    const f = claude.claudeSettingsPath();
    mkdirSync(join(H, '.claude'), { recursive: true });
    const theirs = '{\n\t"model": "opus",\n\t"permissions": { "allow": ["Bash(ls:*)"] }\n}\n';
    writeFileSync(f, theirs);
    claude.install(hookCommand('/usr/bin/node', '/a/recordHook.js'), f);
    expect(readFileSync(f, 'utf8')).toMatch(/^\{\n\t"model"/);
    expect(claude.uninstall(f)).toBe(true);
    expect(readFileSync(f, 'utf8')).toBe(theirs);
  });
});

// ---- hook payloads → records

const hookScript = () => {
  const s = join(dir, 'recordHook.js');
  writeFileSync(s, '');
  return s;
};
const setUp = () => {
  const owner = PrivateKey.fromRandom();
  recordOn({ to: owner.toPublicKey().toString(), for: 'cursor,codex', scriptPath: hookScript(), nodePath: '/usr/bin/node' });
  return owner;
};
const records = (): Envelope[] => {
  const root = join(process.env.BWALLETX_HOME!, 'records');
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((d) => /^\d{4}-/.test(d))
    .flatMap((d) => readdirSync(join(root, d)).map((f) => JSON.parse(readFileSync(join(root, d, f), 'utf8')) as Envelope));
};
const pendingDir = () => join(process.env.BWALLETX_HOME!, 'records', 'pending');
const pendingText = () => (existsSync(pendingDir()) ? readdirSync(pendingDir()).map((f) => readFileSync(join(pendingDir(), f), 'utf8')).join('\n') : '');

// Payloads in the shape the docs give (Cursor: common fields + event fields; Codex: common fields + turn_id …).
const cursorBase = {
  conversation_id: '7b9f3c2e-1d4a-4f6b-9a8e-2c5d1e0f3a7b',
  generation_id: 'gen-01',
  model: 'claude-4.5-sonnet',
  cursor_version: '2.3.1',
  workspace_roots: ['/Users/me/projects/shop'],
  user_email: null,
  transcript_path: null,
};
const cursorPrompt = (prompt: string, gen = 'gen-01') => ({ ...cursorBase, generation_id: gen, hook_event_name: 'beforeSubmitPrompt', prompt, attachments: [] });
const cursorAnswer = (text: string, gen = 'gen-01') => ({ ...cursorBase, generation_id: gen, hook_event_name: 'afterAgentResponse', text });

const codexBase = {
  session_id: '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
  transcript_path: '/Users/me/.codex/sessions/2026/12/12/rollout.jsonl',
  cwd: '/Users/me/projects/api',
  model: 'gpt-5.5-codex',
  permission_mode: 'default',
};
const codexPrompt = (prompt: string, turn = 'turn-1') => ({ ...codexBase, hook_event_name: 'UserPromptSubmit', turn_id: turn, prompt });
const codexStop = (msg: string | null, turn = 'turn-1') => ({ ...codexBase, hook_event_name: 'Stop', turn_id: turn, stop_hook_active: false, last_assistant_message: msg });

describe('reading the payloads', () => {
  it('Cursor: prompt from beforeSubmitPrompt, answer from afterAgentResponse', () => {
    expect(parseCursor(cursorPrompt('hi'))).toEqual({ kind: 'prompt', text: 'hi', session: cursorBase.conversation_id, turn: 'gen-01', model: 'claude-4.5-sonnet', project: 'shop' });
    expect(parseCursor(cursorAnswer('hello'))).toMatchObject({ kind: 'answer', text: 'hello' });
    expect(parseCursor({ ...cursorBase, hook_event_name: 'stop', status: 'completed', loop_count: 0 })).toBeNull();
    expect(parseCursor({ hook_event_name: 'afterAgentResponse', text: 'x' })).toBeNull(); // no conversation
  });
  it('Codex: prompt from UserPromptSubmit, answer from Stop', () => {
    expect(parseCodex(codexPrompt('hi'))).toEqual({ kind: 'prompt', text: 'hi', session: codexBase.session_id, turn: 'turn-1', model: 'gpt-5.5-codex', project: 'api' });
    expect(parseCodex(codexStop(null))).toMatchObject({ kind: 'answer', text: '' });
    expect(parseCodex({ ...codexBase, hook_event_name: 'PreToolUse' })).toBeNull();
  });
  it('replies with only what each tool expects on stdout', () => {
    expect(replyFor('cursor', 'beforeSubmitPrompt')).toBe('{"continue":true}\n');
    expect(replyFor('cursor', 'afterAgentResponse')).toBe('{}\n');
    expect(replyFor('codex', 'Stop')).toBe('{}\n');
    expect(replyFor('codex', 'UserPromptSubmit')).toBe(''); // text here would become context for the model
  });
});

describe('Cursor and Codex turns become sealed records', () => {
  it('does nothing until recording is set up', async () => {
    expect(await recordFromSource('cursor', cursorPrompt('x'))).toMatchObject({ skipped: 'not set up' });
    expect(pendingText()).toBe('');
  });

  it('Cursor: seals prompt + answer once, to the owner', async () => {
    const owner = setUp();
    expect(await recordFromSource('cursor', cursorPrompt('add a cart page'))).toMatchObject({ kept: true });
    expect(await recordFromSource('cursor', cursorAnswer('Added app/cart/page.tsx.'))).toEqual({ recorded: 1, refused: 0 });
    const [x] = records();
    expect(x.ciphertext).not.toContain('cart');
    expect(await openWithKey(owner, x)).toMatchObject({
      v: 1,
      tool: 'Cursor',
      asked: 'add a cart page',
      answered: 'Added app/cart/page.tsx.',
      model: 'claude-4.5-sonnet',
      project: 'shop',
      session: cursorBase.conversation_id,
    });
    expect(pendingText()).toBe(''); // the waiting prompt is gone once sealed
    // A second response for the same generation has no prompt left: recorded as carried on.
    await recordFromSource('cursor', cursorAnswer('One more thing.'));
    const bodies = await Promise.all(records().map((r) => openWithKey(owner, r)));
    expect(bodies.map((b) => b.asked).sort()).toEqual(['[carried on from the turn before]', 'add a cart page']);
    expect(readFileSync(join(process.env.BWALLETX_HOME!, 'records', 'index.jsonl'), 'utf8')).toMatch(/"tool":"Cursor"/);
  });

  it('Codex: seals UserPromptSubmit + Stop, keyed by turn', async () => {
    const owner = setUp();
    await recordFromSource('codex', codexPrompt('first', 't1'));
    await recordFromSource('codex', codexPrompt('second', 't2'));
    expect(await recordFromSource('codex', codexStop('two', 't2'))).toEqual({ recorded: 1, refused: 0 });
    expect(await recordFromSource('codex', codexStop('one', 't1'))).toEqual({ recorded: 1, refused: 0 });
    const bodies = await Promise.all(records().map((r) => openWithKey(owner, r)));
    expect(bodies.map((b) => `${b.asked}=${b.answered}`).sort()).toEqual(['first=one', 'second=two']);
    expect(bodies[0]).toMatchObject({ tool: 'Codex', model: 'gpt-5.5-codex', project: 'api', session: codexBase.session_id });
    // Stop with no assistant text and no prompt waiting: nothing to record.
    expect(await recordFromSource('codex', codexStop(null, 't3'))).toMatchObject({ recorded: 0, skipped: 'empty' });
  });

  it('scrubs both halves; a prompt holding a wallet secret is never written down, and the turn is refused', async () => {
    const owner = setUp();
    await recordFromSource('codex', codexPrompt('deploy with ghp_abcdefghijklmnopqrstuvwxyz0123456789'));
    expect(pendingText()).not.toContain('ghp_');
    // A made-up key, built at run time so it does not look like a real one to secret scanners.
    await recordFromSource('codex', codexStop(`Deployed. Set STRIPE_SECRET=${['sk', 'live', 'abcdefghijklmnopqrstuvwx'].join('_')}`));
    const b = await openWithKey(owner, records()[0]);
    expect(b.asked).not.toContain('ghp_');
    expect(b.answered).not.toContain('sk_live_');
    expect(b.redacted).toMatchObject({ 'GitHub token': 1 });

    const wif = PrivateKey.fromRandom().toWif();
    await recordFromSource('cursor', cursorPrompt(`import ${wif}`, 'g2'));
    expect(pendingText()).not.toContain(wif);
    expect(await recordFromSource('cursor', cursorAnswer('Imported.', 'g2'))).toEqual({ recorded: 0, refused: 1 });
    expect(records()).toHaveLength(1);
    const refused = readFileSync(join(process.env.BWALLETX_HOME!, 'records', 'refused.jsonl'), 'utf8');
    expect(refused).toMatch(/"tool":"Cursor".*WIF/);
    expect(refused).not.toContain(wif);
  });

  it('records nothing said while paused, even when the answer comes after resume', async () => {
    setUp();
    setPaused(true);
    expect(await recordFromSource('cursor', cursorPrompt('private', 'p1'))).toMatchObject({ skipped: 'paused' });
    expect(pendingText()).not.toContain('private');
    setPaused(false);
    expect(await recordFromSource('cursor', cursorAnswer('shh', 'p1'))).toMatchObject({ recorded: 0, skipped: 'paused' });
    await recordFromSource('codex', codexPrompt('ok', 'q1'));
    setPaused(true);
    expect(await recordFromSource('codex', codexStop('later', 'q1'))).toMatchObject({ skipped: 'paused' });
    setPaused(false);
    // The prompt was let go while paused, so a later answer is only a carried-on one: its prompt is never recorded.
    expect(await recordFromSource('codex', codexStop('later', 'q1'))).toEqual({ recorded: 1, refused: 0 });
    expect(records()).toHaveLength(1);
  });
});

describe('record on / off / status across tools', () => {
  const key = () => PrivateKey.fromRandom().toPublicKey().toString();

  it('defaults to Claude Code only, as before', () => {
    const r = recordOn({ to: key(), scriptPath: hookScript(), nodePath: '/usr/bin/node' });
    expect(r.tools.map((t) => t.tool)).toEqual(['Claude Code']);
    expect(existsSync(cursor.cursorHooksPath())).toBe(false);
    expect(existsSync(codex.codexHooksPath())).toBe(false);
  });

  it('--for picks tools; status lists them; off removes ours from every tool', () => {
    const r = recordOn({ to: key(), for: 'cursor, codex', scriptPath: hookScript(), nodePath: '/usr/bin/node' });
    expect(r.tools.map((t) => t.tool)).toEqual(['Cursor', 'Codex']);
    expect(r.notes.join('\n')).toMatch(/\/hooks/);
    expect(JSON.parse(readFileSync(cursor.cursorHooksPath(), 'utf8')).hooks.afterAgentResponse[0].command).toMatch(/recordHook\.js" bwalletx-record-hook cursor$/);
    expect(readFileSync(codex.codexHooksPath(), 'utf8')).toContain('bwalletx-record-hook codex');
    expect(recordStatus().recording).toEqual(['Cursor', 'Codex']);
    expect(recordStatus().tools.map((t) => [t.tool, t.hookInstalled])).toEqual([
      ['Claude Code', false],
      ['Cursor', true],
      ['Codex', true],
    ]);
    const off = recordOff();
    expect(off.removed).toBe(true);
    expect(off.tools.filter((t) => t.removed).map((t) => t.tool)).toEqual(['Cursor', 'Codex']);
    expect(recordStatus().recording).toEqual([]);
  });

  it('off --for removes one tool and leaves the others recording', () => {
    recordOn({ to: key(), for: 'claude,cursor,codex', scriptPath: hookScript(), nodePath: '/usr/bin/node' });
    recordOff({ for: 'cursor' });
    expect(recordStatus().recording).toEqual(['Claude Code', 'Codex']);
  });

  it('--all takes the tools whose folder exists', () => {
    expect(() => chooseTools(undefined, true)).toThrow(/Found none/);
    mkdirSync(join(H, '.cursor'), { recursive: true });
    mkdirSync(join(H, '.codex'), { recursive: true });
    expect(chooseTools(undefined, true)).toEqual(['cursor', 'codex']);
    expect(chooseTools('Claude-Code,codex,codex')).toEqual(['claude', 'codex']);
    expect(() => chooseTools('vim')).toThrow(/Unknown tool "vim"/);
  });

  it('warns when Codex has hooks switched off', () => {
    mkdirSync(join(H, '.codex'), { recursive: true });
    writeFileSync(join(H, '.codex', 'config.toml'), '[features]\nhooks = false\n');
    const r = recordOn({ to: key(), for: 'codex', scriptPath: hookScript(), nodePath: '/usr/bin/node' });
    expect(r.notes.join('\n')).toMatch(/switched off/);
    expect(recordStatus().codexHooksOff).toBe(true);
  });

  it('a broken file in one tool does not stop the others being switched off', () => {
    recordOn({ to: key(), for: 'cursor,codex', scriptPath: hookScript(), nodePath: '/usr/bin/node' });
    writeFileSync(cursor.cursorHooksPath(), '{ broken');
    const off = recordOff();
    expect(off.tools.find((t) => t.tool === 'Cursor')?.error).toMatch(/not valid JSON/);
    expect(off.tools.find((t) => t.tool === 'Codex')?.removed).toBe(true);
  });
});

describe('leaving no trace', () => {
  it('record off after on, with no file before, leaves the folder exactly as it was', () => {
    mkdirSync(join(H, '.cursor'), { recursive: true });
    writeFileSync(join(H, '.cursor', 'mcp.json'), '{}');
    recordOn({ to: PrivateKey.fromRandom().toPublicKey().toString(), for: 'cursor', scriptPath: hookScript(), nodePath: '/usr/bin/node' });
    recordOff();
    expect(readdirSync(join(H, '.cursor'))).toEqual(['mcp.json']);
  });
});
