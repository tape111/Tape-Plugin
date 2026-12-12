import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import type { DshEngineConfig } from '../../shared/types';
import { dshLaunchEnv, dshPatchArgs, summarizeToolAction, type DshJobPayload } from './dsh-adapter';
import { checkWorkspacePath } from '../workspace-files';
import { startLocalBrowserSignIn } from '../engine-browser-sign-in';
import { engineProfileEnv, engineProfilePath } from '../engine-profile';
import { redactText } from '../log';
import { nativeImageBlocks, wireObject, wireText } from '../native-turn';
import { readToolHint, reviewToolHint, type WorkspaceToolEndpoint } from '../workspace-tool';
import type { NativeTurnConnection, NativeTurnIO, SpawnSpec } from '../runner';

const permissionPatch = [
  '- id: permission',
  '  config:',
  '    defaultPreset: read-only',
  '    presets:',
  '      read-only:',
  '        sandbox: read-only',
  '        approval: never',
].join('\n');

type DshNativeInput = Pick<DshJobPayload, 'cwd' | 'prompt' | 'model' | 'engineSessionId' | 'imagePaths'> & {
  hostReview?: boolean;
  dshEffort?:'low'|'high';
  workspaceTool?: WorkspaceToolEndpoint;
  bindWorkspaceToolPause?: (pause?: (waiting: boolean) => void) => void;
};

const workspaceToolPatch = [
  '- insert:',
  '    - id: tape-workspace-tool',
  "      name: '@deepseek-ai/dsh-mcp-client'",
  '      config:',
  '        serverName: tape',
  '        transport: streamable-http',
  '        url: !!js process.env.TAPE_WORKSPACE_TOOL_URL',
  '        headers:',
  '          Authorization: !!js process.env.TAPE_WORKSPACE_TOOL_AUTH',
  '        toolCallTimeoutMs: 1200000',
].join('\n');

export function buildDshNativeSpawnSpec(
  config: DshEngineConfig, input: DshNativeInput, dataDir: string, requiresAccount = false,
): SpawnSpec | undefined {
  // Desktop ships the authenticated Host and Session Controller. Custom
  // scripts and the standalone headless SDK keep their configured runner.
  if (!/app\.asar[\\/].*dsh-desktop-host[\\/].*cli\.js$/i.test(config.cliPath) ||
    !/(?:^|[\\/])deepseek[ -]?harness(?:\.exe)?$/i.test(config.exePath) || !existsSync(config.exePath)) return undefined;
  const patches = dshPatchArgs(config, dataDir, input.model, requiresAccount,input.dshEffort);
  const patchDir = resolve(dataDir, 'patches');
  mkdirSync(patchDir, { recursive: true });
  const patchPath = resolve(patchDir, input.workspaceTool ? 'dsh-native-workspace-tool.yml' : 'dsh-native-read-only.yml');
  const contents = [permissionPatch, input.workspaceTool ? workspaceToolPatch : ''].filter(Boolean).join('\n') + '\n';
  if (!existsSync(patchPath) || readFileSync(patchPath, 'utf8') !== contents) {
    writeFileSync(patchPath, contents, 'utf8');
  }
  const env = dshLaunchEnv(config, dataDir, patches);
  if (input.workspaceTool) {
    env.TAPE_WORKSPACE_TOOL_URL = input.workspaceTool.url;
    env.TAPE_WORKSPACE_TOOL_AUTH = input.workspaceTool.headers.Authorization;
  }
  return {
    command: config.exePath, cwd: input.cwd, env,
    args: ['--expose-internals', config.cliPath, 'web', ...patches, '--patch', patchPath,
      '--host', '127.0.0.1', '--port', '0', '--no-open'],
    nativeTurn: (io) => {
      input.bindWorkspaceToolPause?.(io.waitingForApproval);
      return dshNativeTurn(io, input, requiresAccount, config.connectionMode === 'local');
    },
  };
}

type DshRpc = (method: string, request?: Record<string, unknown>, rpcId?: string) => Promise<Record<string, unknown>>;
export type DshAccountState = 'signed-out' | 'credential-stored' | 'unknown';
export const DSH_SIGN_IN_REQUIRED = 'DeepSeek 尚未在 Tape 专用配置中登录。请到「设置 → 引擎与模型」完成登录。';
export const DSH_LOCAL_SIGN_IN_REQUIRED = '请在本机 DeepSeek Harness 登录，或在「引擎与账户」切换至 Tape 独立账号。';

function dshHostUrl(line: string): URL | undefined {
  const address = line.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s"'<>]+/)?.[0];
  if (!address) return;
  try {
    const url = new URL(address);
    if (url.port) return url;
  } catch { /* Another output line may contain the valid startup URL. */ }
}

export function startDshBrowserSignIn(config: DshEngineConfig, dataDir: string) {
  if (!config.exePath || !existsSync(config.exePath)) throw new Error('请先检测或配置 DeepSeek CLI 路径。');
  const cwd = engineProfilePath(dataDir, 'dsh');
  const requiresAccount = !config.patchPath?.trim();
  const native = buildDshNativeSpawnSpec(config, { cwd, prompt: '', model: config.defaultModel }, dataDir, requiresAccount);
  const spec = native ?? {
    command: config.exePath, cwd, env: engineProfileEnv(dataDir, 'dsh'),
    args: ['--expose-internals', config.cliPath, 'web',
      ...dshPatchArgs(config, dataDir, config.defaultModel, requiresAccount),
      '--host', '127.0.0.1', '--port', '0', '--no-open'],
  };
  return startLocalBrowserSignIn('DeepSeek', spec, dshHostUrl);
}

async function connectDshHost(url: URL, signal: AbortSignal): Promise<DshRpc> {
  const connect = new URL('/connect', url);
  connect.searchParams.set('token', url.searchParams.get('token') ?? '');
  const response = await fetch(connect, { redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]) });
  const cookie = response.headers.get('set-cookie')?.split(';')[0] ?? '';
  await response.body?.cancel();
  if (!cookie || (response.status !== 302 && !response.ok)) throw new Error('DeepSeek Host 本地会话认证失败');
  return async (method, request, rpcId = randomUUID()) => {
    const response = await fetch(new URL('/api/' + method, url.origin), {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args: request ? { request } : {} } }),
    });
    if (!response.ok) throw new Error('DeepSeek Host ' + method + ' 返回 HTTP ' + response.status);
    const packet = wireObject(await response.json());
    const result = wireObject(packet.result);
    if (packet.rpcId !== rpcId || result.ok !== true) {
      throw new Error(dshFailureDetail(result.error) || 'DeepSeek Host 拒绝了 ' + method);
    }
    return wireObject(result.value);
  };
}

async function readDshAccountState(call: DshRpc): Promise<DshAccountState> {
  const { status } = await call('account/getState');
  return status === 'signed-out' || status === 'credential-stored' ? status : 'unknown';
}

/** Uses the same native host and patches as a turn, with no session or inference. */
export async function probeDshAccount(config: DshEngineConfig, dataDir: string, requiresAccount: boolean): Promise<DshAccountState | undefined> {
  const spec = buildDshNativeSpawnSpec(config, {
    cwd: engineProfilePath(dataDir, 'dsh'), prompt: '', model: config.defaultModel,
  }, dataDir, requiresAccount);
  if (!spec) return;
  const deadline = AbortSignal.timeout(10_000);
  const child = spawn(spec.command, spec.args, { cwd: spec.cwd, env: spec.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout });
  try {
    const url = await new Promise<URL>((settle, reject) => {
      deadline.addEventListener('abort', () => reject(new Error('DeepSeek Host 启动超时')), { once: true });
      child.once('error', reject);
      child.once('exit', (code) => reject(new Error('DeepSeek Host 提前退出：' + code)));
      lines.on('line', (line) => {
        const url = dshHostUrl(line);
        if (url) settle(url);
      });
    });
    const call = await connectDshHost(url, deadline);
    // Account RPCs run independently of the session controller. A login page
    // may respond even when session configuration prevented the controller from loading.
    await call('session/canOpenWorkspacePath');
    if (requiresAccount) return await readDshAccountState(call);
  } finally {
    lines.close();
    child.kill();
  }
}

type GuidanceWait = {
  resolve: () => void;
  reject: (error: Error) => void;
  itemId?: string;
};

function dshContent(text: string, images?: string[]) {
  return [{ type: 'text', text }, ...nativeImageBlocks(images).map(({ data, mimeType }) => ({
    type: 'image', mediaType: mimeType, data,
  }))];
}

function blocksText(content: unknown, type: string): string {
  if (!Array.isArray(content)) return '';
  return content.map(wireObject).filter((block) => block.type === type)
    .map((block) => wireText(block.text)).filter(Boolean).join('\n');
}

// Accept provider and Host error envelopes, never echo the whole HTTP response or request.
export function dshFailureDetail(value: unknown): string {
  const details = new Set<string>();
  const visit = (raw: unknown, depth: number) => {
    if (depth > 6 || details.size >= 6) return;
    if (typeof raw === 'string') {
      const text = raw.trim();
      if (text.startsWith('{') && text.length < 16000) {
        try { visit(JSON.parse(text), depth + 1); } catch { /* omit raw payload */ }
        return;
      }
      if (text && !/^(?:error|failed)$/i.test(text)) details.add(redactText(text)
        .replace(/https?:\/\/[^\s]+/gi, '[URL]').replace(/(Bearer\s+)\S+/gi, '$1[redacted]').slice(0, 800));
      return;
    }
    const obj = wireObject(raw);
    const code = String(obj.code ?? obj.statusCode ?? obj.status ?? '');
    for (const key of ['error','cause','message','detail','details','data','response']) {
      if (obj[key] != null && !(typeof obj[key] === 'string' && (key === 'data' || key === 'response'))) visit(obj[key], depth + 1);
    }
    if (/^[A-Z0-9][A-Z0-9_-]{1,79}$/.test(code)) details.add('(' + code + ')');
  };
  visit(value, 0);
  return [...details].join(' ').slice(0, 1000);
}

export function dshNativeTurn(io: NativeTurnIO, input: DshNativeInput, requiresAccount = false, local = false): NativeTurnConnection {
  const lifetime = new AbortController();
  const guidance = new Map<string, GuidanceWait>();
  const toolNames = new Map<string, {name:string;path?:string}>();
  let startup: ReturnType<typeof setTimeout> | undefined;
  let call: DshRpc;
  let sessionId = '';
  let turn: number | undefined;
  let cursor = -1;
  let ready = false;
  let done = false;
  let hasText = false;
  let toolSeen = false;
  let terminalText = '';
  let failure: string | undefined;

  async function prompt(text: string, requestId: string, mode: 'queue' | 'steer', images?: string[]) {
    const result = await call('session/prompt', { sessionId, requestId, mode, content: dshContent(text, images) });
    if (result.accepted !== true) throw new Error('DeepSeek Host 未接收消息');
  }

  function setReady(value: boolean) {
    ready = value;
    io.ready(value);
  }

  function releaseGuidance(id: string, error?: Error) {
    const item = guidance.get(id);
    if (!item) return;
    guidance.delete(id);
    if (error) item.reject(error);
    else item.resolve();
  }

  async function settleAtTurnEnd(id: string) {
    const item = guidance.get(id);
    if (!item) return;
    if (item.itemId) {
      try {
        await call('session/updateQueue', { sessionId, itemId: item.itemId, action: { kind: 'remove' } });
      } catch { /* The Host may have consumed it concurrently. */ }
    }
    releaseGuidance(id, new Error('TAPE_NATIVE_GUIDANCE_UNVERIFIABLE'));
  }

  async function update(event: Record<string, unknown>) {
    const seq = event.seq;
    if (typeof seq !== 'number' || seq <= cursor || done) return;
    cursor = seq;
    const data = wireObject(event.data);
    const message = wireObject(data.message);
    if (event.type === 'turn/start' && typeof data.turn === 'number') {
      turn = data.turn;
      toolNames.clear();
      toolSeen = false;
      terminalText = '';
      setReady(true);
    } else if (event.type === 'agent/inbox/spliced' && Array.isArray(data.inserted)) {
      for (const value of data.inserted) {
        const inserted = wireObject(value);
        const pending = guidance.get(wireText(wireObject(inserted.source).rpcId));
        if (pending && typeof inserted.id === 'string') pending.itemId = inserted.id;
      }
    } else if (event.type === 'user/message' && turn !== undefined && (data.turn === undefined || data.turn === turn)) {
      const source = wireObject(data.source ?? message.source);
      releaseGuidance(wireText(source.rpcId));
    } else if (event.type === 'assistant/message' && turn !== undefined && data.turn === turn) {
      const text = blocksText(message.content, 'text');
      if (text) {
        if (input.hostReview) terminalText += (terminalText ? '\n\n' : '') + text;
        io.emit({ type: 'native.text_delta', text: (hasText ? '\n\n' : '') + text });
        hasText = true;
      }
      const thinking = blocksText(message.content, 'reasoning');
      if (thinking) io.emit({ type: 'native.thinking_delta', text: thinking });
      const model = wireObject(message.source).model;
      if (typeof model === 'string') io.emit({ type: 'native.routing', model });
      if (data.usage) io.emit({ type: 'status', usage: data.usage });
    } else if (event.type === 'tool/call' && turn !== undefined && data.turn === turn) {
      toolSeen = true;
      terminalText = '';
      if (typeof data.name === 'string' && data.callId != null) {
        const path=/^(?:read|read_file|readfile|view_file)$/i.test(data.name)
          ? summarizeToolAction(data.name,data.arguments).filePaths?.[0] : undefined;
        toolNames.set(String(data.callId), {name:data.name,path});
      }
      io.emit({ type: 'tool_start', callId: data.callId, tool: data.name, input: data.arguments });
    } else if (event.type === 'tool/result' && turn !== undefined && data.turn === turn) {
      const callId = message.toolCallId ?? data.callId;
      const started = toolNames.get(String(callId));
      const tool = started?.name;
      toolNames.delete(String(callId));
      const result = blocksText(message.content, 'text');
      const meta = wireObject(data.meta);
      // Some read failures arrive as a text envelope without isError.
      const failedRead = /^(?:read|read_file|readfile|view_file)$/i.test(tool ?? '') &&
        /^Error: cannot read "[^"\r\n]+": (?:not found|permission denied|access denied)\.?\s*$/i.test(result);
      const exitCode = meta.exitCode ?? meta.exit_code;
      const failed = meta.isError === true || message.isError === true || failedRead ||
        (typeof exitCode==='number' && exitCode!==0);
      const checked=!failed && started?.path && result.trim() && !/^\s*(?:Error:|Permission denied|Access denied)/i.test(result)
        ? checkWorkspacePath(input.cwd,started.path) : undefined;
      io.emit({ type: 'tool_end', callId, tool, result: result.slice(-2400),
        ...(checked?.exists ? {nativeRead:true} : {}),
        exitCode, ...(failed ? { error:true } : {}) });
    } else if (event.type === 'turn/end' && turn !== undefined && data.turn === turn) {
      setReady(false);
      const reason = wireObject(data.reason);
      const error = wireObject(reason.error);
      const message = dshFailureDetail(reason) || dshFailureDetail(data.error) || dshFailureDetail(data.message);
      const code = wireText(error.code);
      failure = reason.kind === 'completed' ? undefined : [
        code === 'ACCOUNT_SIGN_IN_REQUIRED' ? (local ? 'DeepSeek 拒绝账户认证。请核对本机登录和当前请求目标。'
          : 'DeepSeek 拒绝账户认证。请核对 Tape 专用登录和当前请求目标。') : '',
        message || 'DeepSeek 轮次停止：' + (wireText(reason.kind) || 'error') + '（上游未返回错误详情）',
      ].filter(Boolean).join(' ');
      if (input.hostReview && !failure) {
        // DSH streams pre-tool discussion as ordinary assistant messages. Only a
        // post-tool answer may unblock a dependent task or count as a Council vote.
        if (toolNames.size) failure='DeepSeek 轮次结束时仍缺少工具回执。';
        else if (!terminalText.trim()) failure=toolSeen ? 'DeepSeek 最后一次工具调用后没有返回最终答复。' : 'DeepSeek 未返回答复。';
        else if (toolSeen) io.emit({type:'native.final_answer',text:terminalText});
      }
      done = true;
      await Promise.all([...guidance.keys()].map((id) => settleAtTurnEnd(id)));
      io.finish(failure);
    }
  }

  async function run(url: URL) {
    call = await connectDshHost(url, lifetime.signal);
    const permission = await call('permissionPresets/catalog');
    if (permission.defaultPreset !== 'read-only' || !Array.isArray(permission.options) ||
      permission.options.some((option) => wireObject(option).value !== 'read-only')) {
      throw new Error('DeepSeek Host 未确认 Tape 的只读权限配置');
    }
    if (requiresAccount && await readDshAccountState(call).catch(() => 'unknown') === 'signed-out') {
      throw new Error((local ? DSH_LOCAL_SIGN_IN_REQUIRED : DSH_SIGN_IN_REQUIRED) + ' (ACCOUNT_SIGN_IN_REQUIRED)');
    }
    sessionId = input.engineSessionId || wireText((await call('session/create', { cwd: input.cwd })).sessionId);
    if (!sessionId) throw new Error('DeepSeek 未返回会话标识');
    const values = wireObject((await call('session/projections', { sessionId })).values);
    if (wireObject(values.permissions).currentValue !== 'read-only' ||
      !wireText(values.workingDirectory) || resolve(wireText(values.workingDirectory)).toLowerCase() !== resolve(input.cwd).toLowerCase()) {
      throw new Error('failed to resume DeepSeek session：历史会话权限或工作区与当前只读任务不符');
    }
    const state = await call('session/state', { sessionId });
    if (state.running === true || (Array.isArray(state.queue) && state.queue.length > 0)) {
      throw new Error('DeepSeek 会话已有运行或待消费的消息');
    }
    cursor = typeof state.cursor === 'number' ? state.cursor : -1;
    io.emit({ type: 'native.session', sessionId });
    const turnPrompt = input.workspaceTool
      ? input.workspaceTool.readOnly ? input.prompt + '\n\n' + (input.workspaceTool.review?reviewToolHint:readToolHint)
          : input.prompt + '\n\nUse the Tape workspace_action tool when available. It returns the actual execution result in this turn. Use a tape-actions proposal only if the tool is unavailable.'
      : input.prompt;
    await prompt(turnPrompt, randomUUID(), 'queue', input.imagePaths);
    const address = { kind: 'session', sessionId };
    while (!done && !lifetime.signal.aborted) {
      const page = await call('session/events', { address });
      if (!Array.isArray(page.records)) throw new Error('DeepSeek Host 返回了无法识别的事件流');
      for (const record of page.records) await update(wireObject(wireObject(record).event));
      if (!done) await delay(220, undefined, { signal: lifetime.signal });
    }
  }

  return {
    start() {
      startup = setTimeout(() => io.finish('DeepSeek Host 未能启动'), 15_000);
    },
    receive(line) {
      if (done || !startup) return;
      const url = dshHostUrl(line);
      if (!url) return;
      clearTimeout(startup);
      startup = undefined;
      void run(url).catch((error: Error) => {
        if (lifetime.signal.aborted) return;
        setReady(false);
        for (const id of guidance.keys()) releaseGuidance(id, new Error('TAPE_NATIVE_GUIDANCE_UNVERIFIABLE'));
        io.finish(redactText(error.message).slice(0, 1000));
      });
    },
    async steer(text, requestId, imagePaths) {
      const targetTurn = turn;
      let content: ReturnType<typeof dshContent>;
      try {
        if (!ready || done || targetTurn === undefined) throw new Error();
        const state = await call('session/state', { sessionId });
        if (!ready || done || turn !== targetTurn || state.running !== true) throw new Error();
        content = dshContent(text, imagePaths);
      } catch {
        throw new Error('TAPE_NATIVE_GUIDANCE_NOT_SENT');
      }
      return new Promise<void>((resolveGuidance, reject) => {
        guidance.set(requestId, { resolve: resolveGuidance, reject });
        // A transport error can lose the reply after the Host has queued the
        // request. Keep listening for the original request's consumption event.
        void call('session/prompt', { sessionId, requestId, mode: 'steer', content }, requestId).then((result) => {
          if (result.accepted === false) releaseGuidance(requestId, new Error('TAPE_NATIVE_GUIDANCE_NOT_SENT'));
        }, () => undefined);
      });
    },
    close() {
      lifetime.abort();
      clearTimeout(startup);
      for (const id of guidance.keys()) releaseGuidance(id, new Error('TAPE_NATIVE_GUIDANCE_UNVERIFIABLE'));
    },
  };
}
