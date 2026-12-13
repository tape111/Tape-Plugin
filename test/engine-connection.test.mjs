import { test } from 'node:test';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  ConfigStore, EngineManager, buildClaudeSpawnSpec, buildOpenCodeSpawnSpec, codexNativeTurn, codexProfileOptions,
  engineProfilePath, engineRuntimeEnv, engineRuntimeHome,
  parseHostPlan, runHostPlan, openCodeCatalog, assessWorker, summarize,
} from '../build/test-core.mjs';

const agents = ['anti', 'codex', 'dsh', 'opencode', 'claude'];

test('OpenCode accepts only complete model identifiers when the provider hangs after printing the catalog', () => {
  const stdout = 'loading...\r\nvendor/base\r\nvendor/base\r\nvendor/model:2\nvendor/cut';
  assert.deepEqual(openCodeCatalog({stdout,code:124}).map(m=>m.id),['vendor/base','vendor/model:2']);
  assert.equal(openCodeCatalog({stdout,code:0}).length,3);
  assert.deepEqual(openCodeCatalog({stdout,code:1}),[]);
  assert.deepEqual(openCodeCatalog({stdout:'vendor/partial',code:124}),[]);
});
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tape-connection-'));
  const dataDir = join(root, 'data');
  const home = join(root, 'native');
  mkdirSync(home);
  const managers = new Set();
  t.after(() => {
    for (const manager of managers) manager.shutdown();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const start = () => {
    const manager = new EngineManager({ appRoot: root, dataDir, initialConnectionMode: 'local',
      disableBackgroundServices: true, logToFile: false });
    managers.add(manager);
    return manager;
  };
  return { root, dataDir, home, start, stop(manager) { manager.shutdown(); managers.delete(manager); } };
}

test('Host review exposes a fresh read-only job and returns receipts without accepting edit or profile options', async t => {
  const {start,home} = fixture(t);
  const manager = start();
  const session = manager.createSession(home,'codex');
  const calls = [];
  manager.runnerFor('codex').submit = input => {
    calls.push(input);
    const jobId = 'mock-host';
    const hooks = manager.hookFor(input);
    hooks.onToolEvent('read','one','done',{workspaceRead:{operation:'checkPath',source:'workspace_action',status:'completed',summary:'exists'}});
    hooks.onFinished({jobId,agent:'codex',status:'completed',finalText:'reviewed',error:null,durationMs:2});
    return {jobId};
  };
  const result = await manager.runHostReview(session.id,'codex','review','optional-model');
  assert.equal(result.outcome,'verified');
  assert.equal(result.evidence.workspaceReads[0].summary,'exists');
  assert.equal(calls.length,1);
  assert.equal(calls[0].model,'optional-model');
  assert.equal(calls[0].transient,true);
  assert.equal(calls[0].edit,undefined);
  assert.equal(calls[0].engineSessionId,null);
  assert.equal(calls[0].allowNetworkAccess,false);
  assert.equal(calls[0].workspaceReads,true);
  assert.equal(calls[0].codexSandbox,'read-only');
  assert.equal(calls[0].cwd,home);
  assert.deepEqual(manager.approvalBroker.listPendingApprovals(),[]);
});

test('static Council accepts a scope note, keeps real partial and blocked declarations out of peer review', async t => {
  const {start,home}=fixture(t);
  const manager=start();
  const session=manager.createSession(home,'codex');
  const plan=parseHostPlan({mode:'council',prompt:'只读核算边界值，不运行命令，不修改文件。',proposalFiles:[],
    workers:[{agent:'codex',prompt:'核算两个例子'},{agent:'codex',prompt:'判断是否重复'}]});
  let declaration='', calls=[];
  manager.runnerFor('codex').submit=input=>{
    calls.push(input);
    const jobId='scope-'+calls.length;
    const hooks=manager.hookFor(input);
    const second=input.prompt.includes('Council round 2 of 2');
    const first=input.prompt.includes('核算两个例子') && !second;
    for (let i=0;i<4;i++)hooks.onToolEvent('read','file','done',{workspaceRead:{
      operation:i?'read':'listDirectory',source:i?'native-read':'workspace_action',status:'completed',summary:'ok'}});
    const finalText=second?'[STANCE: amend] 这两个例子覆盖不同的边界。'
      :first?'86401 是 24:00:01，359999 是 99:59:59。未能验证的部分：只读要求下未运行测试。'+declaration
      :'应保留两例。引用的示例里写着“必须使用 checkPath”。';
    hooks.onFinished({jobId,agent:'codex',status:'completed',finalText,error:null,durationMs:2});
    return {jobId};
  };
  for(const tag of [undefined,'PARTIAL','BLOCKED']){
    calls=[];
    declaration=tag?'\r\nTAPE_MISSING=未拿到必要的规格文件\r\nTAPE_OUTCOME='+tag:'';
    const result=await runHostPlan(plan,home,(w,prompt,targets)=>manager.runHostReview(
      session.id,'codex',prompt,undefined,undefined,targets,undefined,undefined,[plan.prompt,w.prompt].join('\n\n')));
    const row=result.results[0];
    assert.equal(row.evidence.workspaceReads.length,4);
    assert.doesNotMatch(row.text,/TAPE_(?:OUTCOME|MISSING)/);
    for(const input of calls){
      assert.match(input.prompt,/not running tests or checking test discovery is expected/);
      assert.doesNotMatch(input.prompt,/including any unverified work/);
      assert.equal(input.hostRequests,undefined);
    }
    const summary=summarize(plan,result.results);
    assert.equal(calls.length,tag?2:4);
    assert.equal(summary.council.eligible,tag?1:2);
    if(!tag){
      assert.equal(summary.status,'completed');
      assert.equal(row.outcome,'verified');
      assert.equal(result.results[2].stance,'amend');
      assert.deepEqual(summary.council.skipped,[]);
      continue;
    }
    assert.equal(row.declaredOutcome,tag);
    assert.equal(row.outcome,'partial');
    assert.equal(row.reasonCode,'declared_'+tag.toLowerCase());
    assert.equal(summary.attention[0].missingRequirement,'未拿到必要的规格文件');
    assert.match(row.error,/规格文件/);
    assert.deepEqual(summary.council.skipped.map(r=>r.id),['2.1','2.2']);
  }
});

test('observed reads never override required evidence, legacy declarations or a missing conclusion',()=>{
  const read={status:'done',workspaceRead:{status:'completed',operation:'read',source:'native-read'}};
  const run=(text,prompt='只读评审',toolEvents=[read])=>assessWorker({status:'completed',text,prompt,toolEvents});
  for(const tag of ['PARTIAL','BLOCKED']){
    const result=run('有结论。\nTAPE_OUTCOME='+tag);
    assert.equal(result.outcome,'partial');
    assert.equal(result.diagnosis.declaredOutcome,tag);
    assert.equal(result.text,'有结论。');
  }
  assert.equal(run('','核算').diagnosis.reasonCode,'no_answer');
  assert.equal(run('准备检查文件').diagnosis.reasonCode,'progress_only');
  assert.equal(run('已核对。','必须使用 checkPath').diagnosis.reasonCode,'missing_receipt');
  assert.equal(run('已核对。','只读评审',[read,{workspaceRead:{operation:'read',status:'blocked'}}]).diagnosis.reasonCode,'read_blocked');
  assert.equal(run('问题已定位。\nTAPE_OUTCOME=BLOCKED',undefined,[]).outcome,'blocked');
  assert.equal(run('引用 TAPE_MISSING=例子。').text,'引用 TAPE_MISSING=例子。');
});

test('Host plans reject executable paths, arbitrary tools, extra permissions and malformed participants', () => {
  const plan = {mode:'lead',prompt:'inspect',workers:[{agent:'codex'}]};
  for (const extra of [{mode:'auto'},{mode:'discussion'},{approvalMode:'full-access'},{cwd:'external'},
    {workers:[{agent:'codex',exePath:'custom'}]},{workers:[{agent:'dsh',edit:true}]},{workers:[{agent:'unknown'}]},
    {workers:[{agent:'opencode',model:'--help'}]},{workers:[{agent:'anti',engineSessionId:'native'}]}]) {
    assert.throws(() => parseHostPlan({...plan,...extra}));
  }
});

test('A live tool without a final answer cannot invent a successful result on denial, failure, or missing receipt', async t => {
  const {start,home} = fixture(t);
  const manager = start();
  const session = manager.createSession(home,'codex');
  const input = {sessionId:session.id,messageId:'msg',edit:{recoverOperations:true,signal:new AbortController().signal}};
  const info = {jobId:'job',status:'failed',failureKind:'empty_output_exit_0',finalText:'准备检查'};
  manager.liveToolJobs.add('job');
  manager.editPolicyIsCurrent=()=>true;
  let calls=0;
  manager.continueWorkspaceTask=async (_input,_info,result)=>{ calls++; return result; };
  const approvals = [];
  manager.sessionStore.get=()=>({messages:[{id:'msg',approvals}]});
  const applied = {jobId:'job',decision:'allow_once',outcome:{status:'applied'}};
  for (const extra of [[],[{...applied,jobId:'other'}],[{jobId:'job',decision:'deny'}],
    [{jobId:'job',decision:'allow_once'}],[applied,{...applied,outcome:{status:'failed'}}]]) {
    approvals.splice(0,approvals.length,...extra);
    assert.equal(manager.recoverBlockedNativeTurn(input,info),undefined);
  }
  assert.equal(calls,0);
  approvals.splice(0,approvals.length,applied);
  assert.equal((await manager.recoverBlockedNativeTurn(input,info)).status,'applied');
  assert.equal(calls,1);
});

test('Host lead makes no extra chair call. Discussion shares only successful answers and stops with one survivor', async () => {
  const plan = {mode:'lead',prompt:'inspect',workers:agents.map(agent=>({agent}))};
  const calls = [];
  const review = async ({agent},prompt) => {
    calls.push({agent,prompt});
    return agent === 'dsh' ? {status:'failed',text:'do not share this'} : {status:'completed',text:'reply from '+agent};
  };
  const lead = await runHostPlan(parseHostPlan(plan),process.cwd(),review);
  assert.equal(lead.results.length,5);
  assert.equal(calls.length,5);
  calls.length=0;
  const discussion = await runHostPlan(parseHostPlan({...plan,mode:'discussion'}),process.cwd(),review);
  assert.equal(discussion.results.length,9);
  assert.equal(calls.filter(c=>c.agent==='dsh').length,1);
  for(const {prompt} of calls.slice(5)) {
    assert.match(prompt,/reply from codex/);
    assert.doesNotMatch(prompt,/do not share this/);
  }
  const partial = await runHostPlan(parseHostPlan({...plan,mode:'discussion',workers:[{agent:'codex'},{agent:'dsh'}]}),process.cwd(),review);
  assert.equal(partial.results.length,2);
  assert.ok(partial.skipped);
});

test('desktop defaults only apply to a clean install, reset and detection preserve each mode', t => {
  const { start, stop, dataDir, root } = fixture(t);
  const manager = start();
  const config = manager.getConfig();
  for (const agent of agents) assert.equal(config.engines[agent].connectionMode, 'local');
  config.engines.anti.connectionMode = 'isolated';
  delete config.engines.codex.connectionMode;
  assert.equal(manager.saveConfig(config).engines.codex.connectionMode, 'local');
  stop(manager);
  const store = new ConfigStore(dataDir, root);
  for (const settings of [store.get(), store.autoDetect(), store.reset()]) {
    for (const agent of agents) assert.equal(settings.engines[agent].connectionMode, agent === 'anti' ? 'isolated' : 'local');
  }
});

test('legacy, incomplete or damaged installs never opt in to local credentials on upgrade', t => {
  const { root } = fixture(t);
  for (const name of ['sessions', 'engine-profiles', 'claude-managed', 'saved', 'damaged']) {
    const dir = join(root, name);
    mkdirSync(dir);
    if (name === 'saved') writeFileSync(join(dir, 'config.json'), JSON.stringify({ engines: { codex: { connectionMode: 'invalid' } } }));
    else if (name === 'damaged') writeFileSync(join(dir, 'config.json'), '{');
    else mkdirSync(join(dir, name));
    const config = new ConfigStore(dir, root, null, root, 'local').get();
    for (const agent of agents) assert.equal(config.engines[agent].connectionMode, 'isolated', name + '/' + agent);
  }
});

test('switching disconnects only the selected thread and its cursor, including after restart', t => {
  const { start, stop, root, dataDir } = fixture(t);
  let manager = start();
  const { id } = manager.createSession(root, 'codex');
  manager.sessionStore.appendMessage(id, { id: 'message', text: 'keep this', role: 'user', createdAt: new Date().toISOString() });
  for (const agent of agents) manager.sessionStore.setEngineSessionId(id, agent, 'thread-' + agent);
  stop(manager);
  const file = join(dataDir, 'sessions', id + '.json');
  const persisted = JSON.parse(readFileSync(file, 'utf8'));
  persisted.contextCursors = { codex: 1, anti: 1 };
  persisted.threadSyncStates = { 'thread-codex': { agent: 'codex' }, 'thread-anti': { agent: 'anti' } };
  writeFileSync(file, JSON.stringify(persisted));
  manager = start();
  const config = manager.getConfig();
  assert.equal(manager.sessionStore.get(id).engineSessions.codex, 'thread-codex');
  config.engines.codex.connectionMode = 'isolated';
  manager.saveConfig(config);
  const after = manager.sessionStore.get(id);
  assert.equal(after.engineSessions.codex, undefined);
  assert.deepEqual(after.contextCursors, { anti: 1 });
  assert.deepEqual(Object.keys(after.threadSyncStates), ['thread-anti']);
  assert.equal(after.updatedAt, persisted.updatedAt);
  assert.equal(after.messages[0].text, 'keep this');
  manager.sessionStore.setEngineSessionId(id, 'codex', 'private-thread');
  stop(manager);
  manager = start();
  assert.equal(manager.sessionStore.get(id).engineSessions.codex, 'private-thread');
  config.engines.codex.connectionMode = 'local';
  manager.saveConfig(config);
  stop(manager);
  const loaded = start().sessionStore.get(id);
  assert.equal(loaded.engineSessions.codex, undefined);
  assert.equal(loaded.messages[0].text, 'keep this');
  for (const agent of agents.filter(a => a !== 'codex')) assert.equal(loaded.engineSessions[agent], 'thread-' + agent);
});

test('local sign-in cannot use a Tape login flow and switching cannot split a run or login', async t => {
  const manager = fixture(t).start();
  for (const agent of agents) await assert.rejects(manager.openEngineSignIn(agent, () => assert.fail()), /local client/);
  const config = manager.getConfig();
  config.engines.codex.connectionMode = 'isolated';
  manager.leadRuns.set('test', {});
  try { assert.throws(() => manager.saveConfig(config), /Finish running/); }
  finally { manager.leadRuns.delete('test'); }
  assert.equal(manager.getConfig().engines.codex.connectionMode, 'local');
  manager.saveConfig(config);
  manager.browserSignIns.set('codex', { closed: false, close() {} });
  config.engines.codex.connectionMode = 'local';
  assert.throws(() => manager.saveConfig(config), /sign-in/);
  assert.equal(manager.getConfig().engines.codex.connectionMode, 'isolated');
  manager.browserSignIns.delete('codex');
  config.engines.codex.connectionMode = 'other';
  assert.throws(() => manager.saveConfig(config), /Invalid connection/);
});

test('five launch environments select their own profile without inheriting unrelated secrets', t => {
  const { home, dataDir } = fixture(t);
  const inherited = { HOME: home, USERPROFILE: home, APPDATA: join(home, 'roaming'), XDG_DATA_HOME: join(home, 'xdg'),
    CODEX_HOME: join(home, 'codex'), DSH_HOME: join(home, 'dsh'), CLAUDE_CONFIG_DIR: join(home, 'claude'),
    GEMINI_CLI_HOME: join(home, 'gemini'), OPENCODE_DB: join(home, 'db'), OPENCODE_CONFIG_DIR: join(home, 'oc'),
    NODE_OPTIONS: 'ignored', PRIVATE_TOKEN: 'private', ANTHROPIC_API_KEY: 'fixture', CUSTOM_KEY: 'provider' };
  for (const agent of agents) {
    const config = { connectionMode: 'local', credentialEnv: ['CUSTOM_KEY'] };
    const env = engineRuntimeEnv(dataDir, agent, config, inherited);
    const isolated = engineRuntimeEnv(dataDir, agent, { connectionMode: 'isolated' }, inherited);
    assert.equal(env.HOME, home);
    assert.equal(env.APPDATA, inherited.APPDATA);
    assert.equal(env.XDG_DATA_HOME, inherited.XDG_DATA_HOME);
    assert.notEqual(isolated.HOME, home);
    assert.ok(isolated.HOME.startsWith(engineProfilePath(dataDir, agent)));
    for (const key of ['NODE_OPTIONS', 'PRIVATE_TOKEN']) for (const profile of [env, isolated]) assert.equal(profile[key], undefined);
    assert.equal(env.CUSTOM_KEY, agent === 'opencode' ? 'provider' : undefined);
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.equal(isolated.ANTHROPIC_API_KEY, agent === 'claude' ? 'fixture' : undefined);
    const key = { codex: 'CODEX_HOME', dsh: 'DSH_HOME', anti: 'GEMINI_CLI_HOME', opencode: 'OPENCODE_DB', claude: 'CLAUDE_CONFIG_DIR' }[agent];
    assert.equal(env[key], inherited[key]);
    assert.notEqual(isolated[key], env[key]);
    if (agent === 'anti') {
      assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, undefined);
      assert.equal(isolated.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
    }
    if (agent === 'codex' || agent === 'dsh') {
      assert.equal(engineRuntimeHome(dataDir, agent, config, inherited), env[key]);
      assert.equal(engineRuntimeHome(dataDir, agent, config, { HOME: home }), join(home, '.' + agent));
    }
  }
  assert.deepEqual(codexProfileOptions({ connectionMode: 'local' }), []);
  const mixed = engineRuntimeEnv(dataDir, 'claude', { connectionMode: 'local' }, { HOME: home, Anthropic_Api_Key: 'test' });
  assert.equal(mixed.Anthropic_Api_Key, undefined);
  assert.ok(codexProfileOptions({}).join(' ').includes('cli_auth_credentials_store'));
});

test('Claude keeps its tool limits in both modes and cannot silently use the API key for local sign-in', t => {
  const { dataDir, home } = fixture(t);
  const previous = process.env.ANTHROPIC_API_KEY;
  const probe = t.mock.method(childProcess, 'spawnSync', (_command, args, options) => {
    assert.deepEqual(args, ['--version']);
    assert.equal(options.env.ANTHROPIC_API_KEY, undefined);
    return { status: 0, stdout: '2.1.286 (Claude Code)' };
  });
  syncBuiltinESMExports();
  try {
    process.env.ANTHROPIC_API_KEY = 'fixture';
    for (const connectionMode of ['local', 'isolated']) {
      const { env, args } = buildClaudeSpawnSpec({ connectionMode, enabled: true, exePath: process.execPath },
        { cwd: home, prompt: 'fixture' }, dataDir);
      const local = connectionMode === 'local';
      assert.equal(env.ANTHROPIC_API_KEY, local ? undefined : 'fixture');
      assert.equal(args.includes('--bare'), !local);
      assert.ok(args.includes('--restricted') && args.includes('--strict-mcp-config'));
      assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
      assert.doesNotMatch(args[args.indexOf('--tools') + 1], /Bash|Write|Edit/);
    }
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
    if (previous === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previous;
  }
});

test('OpenCode keeps generated access policy inside Tape for both profiles', t => {
  const { dataDir, home } = fixture(t);
  const target = join(home, 'opencode.json');
  writeFileSync(target, 'unchanged');
  const original = process.env.OPENCODE_CONFIG_DIR;
  process.env.OPENCODE_CONFIG_DIR = home;
  try {
    const configs = ['isolated', 'local'].map(connectionMode => {
      const spec = buildOpenCodeSpawnSpec({ enabled: true, connectionMode, exePath: process.execPath }, { onPermission() {} }, dataDir);
      assert.ok(spec.env.OPENCODE_CONFIG.startsWith(engineProfilePath(dataDir, 'opencode')));
      assert.ok(existsSync(spec.env.OPENCODE_CONFIG));
      const policy = JSON.parse(readFileSync(spec.env.OPENCODE_CONFIG, 'utf8'));
      assert.equal(policy.permissions[0].effect, 'deny');
      assert.ok(policy.permissions.some(rule => rule.effect === 'ask' && rule.action === 'webfetch'));
      return spec.env.OPENCODE_CONFIG;
    });
    assert.notEqual(...configs);
    assert.equal(readFileSync(target, 'utf8'), 'unchanged');
  } finally {
    if (original === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = original;
  }
});

test('all local Codex, Claude and OpenCode jobs reject old bindings and discard new IDs', async t => {
  const { root, start } = fixture(t);
  const manager = start();
  const { id } = manager.createSession(root, 'codex');
  for (const [agent, mode, transient, resume, disposable] of [
    ['codex', 'local', true, null, true], ['codex', 'local', true, 'previous', true],
    ['codex', 'local', false, null, true], ['anti', 'local', true, null, false],
    ['claude', 'local', false, 'previous', true],
    ['opencode', 'local', false, 'previous', true],
    ['codex', 'isolated', true, null, false],
  ]) {
    const config = manager.getConfig();
    config.engines[agent].enabled = true;
    config.engines[agent].connectionMode = mode;
    manager.saveConfig(config);
    const runner = manager.runnerFor(agent);
    const submit = runner.submit;
    let payload;
    runner.submit = p => { payload = p; return { jobId: 'fixture' }; };
    try {
      const job = manager.startEngineJob(agent, {
        sessionId: id, messageId: 'test', cwd: root, label: 'test', prompt: 'test', transient, engineSessionId: resume,
      }, {});
      assert.equal(payload.transient, disposable);
      if (disposable) assert.equal(payload.engineSessionId, null);
      const state = { finalText: 'fixture result', engineSessionId: 'received' };
      manager.handleJobFinished(agent, job.jobId, payload, null, null, state, 'completed', null);
      const info = await job.done;
      assert.equal(info.engineSessionId, disposable ? null : 'received');
      assert.equal(info.finalText, state.finalText);
    } finally { runner.submit = submit; }
  }
});

test('Codex temporary tasks ask for an ephemeral thread, never modify a resume and keep the sandbox', async () => {
  for (const [ephemeral, threadId] of [[true, undefined], [false, undefined], [true, 'existing']]) {
    const sent = [];
    const rpc = codexNativeTurn({ write: m => sent.push(m), emit() {}, finish() {}, ready() {} },
      { cwd: process.cwd(), prompt: 'test', ephemeral, threadId });
    try {
      rpc.start();
      rpc.receive(JSON.stringify({ id: sent.find(m => m.method === 'initialize').id, result: {} }));
      await Promise.resolve();
      const request = sent.find(m => m.method === (threadId ? 'thread/resume' : 'thread/start'));
      assert.equal(request.params.ephemeral, ephemeral && !threadId ? true : undefined);
      assert.equal(request.params.sandbox, 'read-only');
      assert.equal(request.params.approvalPolicy, 'never');
    } finally { rpc.close(); }
  }
});
