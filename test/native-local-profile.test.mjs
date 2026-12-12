import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { codexRuntimeOptions, buildAntiAcpArgs, buildClaudeSpawnSpec, buildDshNativeSpawnSpec, buildOpenCodeSpawnSpec, engineProfilePath } from '../build/test-core.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tape-native-state-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, data: join(root, 'tape data') };
}

test('Codex keeps the existing index to avoid backfilling unrelated chats, disables memories and history', t => {
  const { data } = fixture(t);
  const args = codexRuntimeOptions({ connectionMode: 'local' }, data);
  assert.ok(!args.some(value => /^sqlite_home\s*=/.test(value)));
  for (const setting of ['memories.generate_memories=false', 'memories.use_memories=false', 'history.persistence="none"']) {
    assert.ok(args.includes(setting));
  }
  const logs = JSON.parse(args.find(s => s.startsWith('log_dir=')).slice('log_dir='.length));
  assert.equal(logs, join(engineProfilePath(data,'codex'),'local-runtime','logs'));
  assert.ok(existsSync(logs));
  assert.deepEqual(codexRuntimeOptions({ connectionMode:'isolated' },data), ['-c','cli_auth_credentials_store="file"']);
});

const freshId = 'ses_d9433213cffekPRlrj7UypL33M';
async function runAcp(t, options = {}) {
  const { root, data } = fixture(t);
  const spec = buildOpenCodeSpawnSpec({
    enabled: true, connectionMode: options.mode ?? 'local', exePath: process.execPath,
  }, { cwd: root, prompt: 'sample', sessionId: options.old }, data);
  const calls = [], events = [];
  let turn, finished = false, pendingDelete = false;
  const complete = new Promise(resolve => {
    turn = spec.nativeTurn({
      write({ method, params, id }) {
        calls.push({ method, params });
        const response = result => turn.receive(JSON.stringify({ id, jsonrpc: '2.0', result }));
        if (method === 'initialize') response({ protocolVersion: 1, agentInfo: { version: '2.5.1' },
          agentCapabilities: { sessionCapabilities: { resume: {}, delete: options.unsupported ? undefined : {} } } });
        else if (['session/new', 'session/resume'].includes(method)) response(options.newResult ?? { sessionId: freshId });
        else if (method === 'session/prompt') response({ stopReason: options.stop ?? 'end_turn' });
        else if (method === 'session/delete') {
          pendingDelete = true;
          setImmediate(() => {
            assert.equal(finished, false);
            pendingDelete = false;
            response(Object.hasOwn(options, 'receipt') ? options.receipt : {});
          });
        } else throw new Error('unexpected ACP request');
      },
      ready() {}, emit(event) { events.push(event); },
      finish(error) { finished = true; resolve({ error, calls, events, pendingDelete }); },
    });
    turn.start();
  });
  const result = await complete;
  turn.close();
  return result;
}

test('OpenCode local only cleans its fresh session, waits for confirmation and never offers a resume ID', async t => {
  for (const stop of ['end_turn', 'cancelled']) {
    const result = await runAcp(t, { stop });
    assert.deepEqual(result.calls.map(c => c.method), ['initialize', 'session/new', 'session/prompt', 'session/delete']);
    assert.deepEqual(result.calls.at(-1).params, { sessionId: freshId });
    assert.equal(result.events.some(e => e.type === 'native.session'), false);
    assert.equal(result.pendingDelete, false);
    if (stop === 'end_turn') assert.equal(result.error, undefined);
    else assert.match(result.error, /cancelled/);
  }
});

test('OpenCode rejects stale and ambiguous IDs or missing delete before sending content', async t => {
  for (const opts of [{ old: freshId }, { unsupported: true }, { newResult: { sessionId: 'invalid' } },
    { newResult: { sessionId: freshId, id: 'conflict' } }, { newResult: {} }]) {
    const result = await runAcp(t, opts);
    assert.ok(result.error);
    assert.ok(result.calls.every(c => ['initialize', 'session/new'].includes(c.method)));
    if (opts.old || opts.unsupported) assert.ok(!result.calls.some(c => c.method === 'session/new'));
  }
  const { calls, error } = await runAcp(t, { old: freshId, mode: 'isolated', unsupported: true });
  assert.equal(error, undefined);
  assert.deepEqual(calls.map(c => c.method), ['initialize', 'session/resume', 'session/prompt']);
});

test('OpenCode unconfirmed cleanup fails explicitly and is never retried', async t => {
  for (const receipt of [null, false, undefined, { ok: false }]) {
    const result = await runAcp(t, { receipt });
    assert.match(result.error, /残留/);
    assert.equal(result.calls.filter(c => c.method === 'session/delete').length, 1);
  }
});

test('stock DSH reuses only the credential path and stores sessions outside the native home', t => {
  const { root, data } = fixture(t);
  const exePath = join(root, 'DeepSeek Harness.exe');
  writeFileSync(exePath, '');
  const cliPath = join(root, 'app.asar', 'pkg', 'dsh-desktop-host', 'lib', 'cli.js');
  const home = join(root, 'native home');
  mkdirSync(home);
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  });
  const prepare = (connectionMode, patchPath) => buildDshNativeSpawnSpec(
    { connectionMode, exePath, cliPath, patchPath }, { cwd: root, prompt: '', model: 'deepseek-flash' }, data, !patchPath);
  const runtime = join(engineProfilePath(data, 'dsh'), 'local-runtime');
  const blank = prepare('local');
  assert.equal(blank.env.DSH_HOME, runtime);
  assert.equal(blank.env.TAPE_DSH_CREDENTIALS_PATH, undefined);
  assert.deepEqual(readdirSync(home), []);
  const login = join(home, '.credentials.yaml');
  writeFileSync(login, 'SYNTHETIC_ONLY');
  const local = prepare('local');
  assert.equal(local.env.DSH_HOME, runtime);
  assert.equal(local.env.TAPE_DSH_CREDENTIALS_PATH, login);
  assert.ok(existsSync(runtime));
  assert.equal(existsSync(join(runtime, '.credentials.yaml')), false);
  assert.deepEqual(readdirSync(home), ['.credentials.yaml']);
  assert.equal(readFileSync(login, 'utf8'), 'SYNTHETIC_ONLY');
  const overlays = local.args.filter(x => x.endsWith('.yml')).map(f => readFileSync(f, 'utf8')).join('\n');
  assert.match(overlays, /path: !!js process.env.TAPE_DSH_CREDENTIALS_PATH/);
  assert.match(overlays, /deepseek-flash/);
  assert.doesNotMatch(overlays, /SYNTHETIC_ONLY|native home/);
  const isolated = prepare('isolated');
  assert.equal(isolated.env.DSH_HOME, engineProfilePath(data, 'dsh'));
  assert.equal(isolated.env.TAPE_DSH_CREDENTIALS_PATH, undefined);
  const patch = join(root, 'custom.yml');
  writeFileSync(patch, '[]');
  const custom = prepare('local', patch);
  assert.ok(custom.args.includes(patch));
  assert.equal(custom.env.TAPE_DSH_CREDENTIALS_PATH, undefined);
});

test('Anti ACP separates the local Gemini root without changing the isolated or sandbox policy', t => {
  const { data } = fixture(t);
  const args = buildAntiAcpArgs({ connectionMode: 'local' }, data);
  assert.deepEqual(args.slice(0, 2), ['acp', '--sandbox']);
  assert.ok(args.includes('--process-per-session'));
  const home = args[args.indexOf('--gemini-dir') + 1];
  assert.equal(home, join(engineProfilePath(data, 'anti'), 'local-runtime', '.gemini'));
  assert.ok(existsSync(home));
  assert.ok(!args.includes('--dangerously-skip-permissions'));
  assert.deepEqual(buildAntiAcpArgs({ connectionMode: 'isolated' }, data), ['acp', '--sandbox']);
});

test('Claude local print uses the existing login without saved sessions, auto memory, or legacy resume', t => {
  const { root, data } = fixture(t);
  const probe = t.mock.method(childProcess, 'spawnSync', () => ({ status: 0, stdout: '2.1.286 (Claude Code)' }));
  syncBuiltinESMExports();
  try {
    const result = buildClaudeSpawnSpec({ connectionMode: 'local', enabled: true, exePath: process.execPath },
      { sessionId: '01020304-0000-0000-0000-123456789abc', cwd: root, prompt: 'offline' }, data);
    assert.ok(result.args.includes('--print') && result.args.includes('--no-session-persistence'));
    assert.equal(result.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1');
    assert.equal(result.env.ANTHROPIC_API_KEY, undefined);
    assert.ok(!result.args.includes('--resume') && !result.args.includes('--bare'));
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
  }
});
