import { TAPE_VERSION } from '../../shared/version';
import { existsSync, mkdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { ModelOption, NativeToolApproval, OpenCodeEngineConfig } from '../../shared/types';
import { engineRuntimeEnv } from '../engine-profile';
import { startLocalBrowserSignIn } from '../engine-browser-sign-in';
import { writeJsonAtomic } from '../fsjson';
import { readToolHint, reviewToolHint, acpWorkspaceTools, type WorkspaceToolEndpoint } from '../workspace-tool';
import { jsonRpcTurn, nativeImageBlocks, wireObject, wireText, type WireObject } from '../native-turn';
import type { NativeTurnIO, SpawnSpec } from '../runner';

interface OpenCodeTurn {
  cwd: string;
  prompt: string;
  sessionId?: string | null;
  model?: string;
  imagePaths?: string[];
  workspaceTool?: WorkspaceToolEndpoint;
  bindWorkspaceToolPause?: (pause?: (waiting: boolean) => void) => void;
  onPermission?: (operation: NativeToolApproval, signal: AbortSignal) => Promise<PermissionDecision>;
}

type PermissionReceipt = (status: 'applied' | 'failed' | 'canceled', error?: string) => void;
type PermissionDecision = { decision: 'approve'; receipt: PermissionReceipt } | { decision: 'deny' | 'cancel' };
const READ_TOOLS = ['read', 'glob', 'grep', 'list'];
const TAPE_WORKSPACE_ACTION = 'tape_workspace_action';

function permissionAction(call: WireObject): NativeToolApproval['action'] | undefined {
  const name = wireText(call.name);
  if (name === 'webfetch' || call.title === 'webfetch' || call.kind === 'fetch') return 'webfetch';
  if (call.title === 'external_directory' || READ_TOOLS.includes(name)) return 'external_directory';
}

function permissionOperation(call: WireObject, update: WireObject): NativeToolApproval | undefined {
  const raw = wireObject(call.rawInput);
  const input = wireObject(update.rawInput);
  const action = permissionAction(call);
  if (action === 'webfetch') {
    const target = wireText(raw.url) || wireText(input.url);
    if (!target || target.length > 2000 || /[\r\n\0]/.test(target)) return;
    try {
      const url = new URL(target);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return;
      return { action: 'webfetch', target };
    } catch { return; }
  }
  if (action !== 'external_directory') return;
  if (['edit', 'execute', 'delete', 'move'].includes(wireText(update.kind))) return;
  const locations = call.locations ?? update.locations;
  const location = Array.isArray(locations) && locations.length === 1 ? wireObject(locations[0]) : {};
  const target = [raw.filepath, raw.filePath, raw.path, raw.directory, input.filePath, input.path, location.path]
    .map(wireText).find(Boolean);
  if (!target || !isAbsolute(target) || target.length > 2000 || /[\r\n\0*?]/.test(target)) return;
  return { action: 'external_directory', target };
}

type Rpc = Parameters<Parameters<typeof jsonRpcTurn>[1]>[0];

function configOptions(value: Record<string, unknown>): Record<string, unknown>[] {
  return Array.isArray(value.configOptions) ? value.configOptions.map(wireObject) : [];
}

function optionValues(option?: Record<string, unknown>): Record<string, unknown>[] {
  return Array.isArray(option?.options) ? option.options.flatMap((item) => {
    const entry = wireObject(item);
    return Array.isArray(entry.options) ? entry.options.map(wireObject) : [entry];
  }) : [];
}

export function supportsManagedOpenCode(version: string): boolean {
  return /^(?:opencode\s+)?v?2\.(?:[4-9]|[1-9]\d+)\.\d+$/i.test(version.trim());
}

async function initialize(rpc: Rpc) {
  const hello = await rpc.call('initialize', {
    protocolVersion: 1, clientInfo: { name: 'Tape', version: TAPE_VERSION }, clientCapabilities: {},
  });
  if (hello.protocolVersion !== 1) throw new Error('OpenCode did not negotiate ACP v1');
  const version = wireText(wireObject(hello.agentInfo).version);
  if (!supportsManagedOpenCode(version)) {
    throw new Error('Tape managed mode requires OpenCode 2.4 or later in the 2.x series');
  }
  return wireObject(hello.agentCapabilities);
}

export async function checkOpenCodeConnection(config: OpenCodeEngineConfig, dataDir: string): Promise<string> {
  // Capability negotiation already validates ACP. Listing native history here
  // can register the launch config directory as a user project.
  return connectOpenCode(config, dataDir, async () => 'ACP');
}

export function openCodePath(config: OpenCodeEngineConfig): string {
  const path = config.exePath?.trim() || '';
  if (!isAbsolute(path) || (process.platform === 'win32' && !/\.exe$/i.test(path)) || !existsSync(path)) return '';
  return path;
}

/** Some builds print the catalog, then hang on server cleanup. Drop a partial last line. */
export function openCodeCatalog(output: { code: number; stdout: string }): ModelOption[] {
  if (output.code !== 0 && output.code !== 124) return [];
  const text = output.code === 124 ? output.stdout.slice(0, output.stdout.lastIndexOf('\n') + 1) : output.stdout;
  return [...new Set(text.split(/\r?\n/).map(line => line.trim()))]
    .filter(id => /^[\w.-]+\/[\w./:+-]+$/.test(id)).map(id => ({ id, label: id }));
}

export function openCodeNativeTurn(io: NativeTurnIO, input: OpenCodeTurn, temporary = false) {
  return jsonRpcTurn(io, (rpc) => {
    let sessionId = '';
    let prompting = false;
    let hasText = false;
    let permissionStopped: 'deny' | 'cancel' | undefined;
    let pendingPermissions = 0;
    let waitingForWorkspaceTool = false;
    const updateWaiting = () => io.waitingForApproval?.(pendingPermissions > 0 || waitingForWorkspaceTool);
    const toolUpdates = new Map<string, WireObject>();
    const receipts = new Map<string, PermissionReceipt[]>();
    const run = async () => {
        if (temporary && input.sessionId != null) throw new Error('OpenCode 本机临时任务不允许使用旧会话。');
        const capabilities = await initialize(rpc);
        const removal = wireObject(capabilities.sessionCapabilities).delete;
        if (temporary && (!removal || typeof removal !== 'object' || Array.isArray(removal))) {
          throw new Error('OpenCode 未声明 ACP session/delete 能力，尚未发送任务。请更新 OpenCode 或使用 Tape 独立账户。');
        }
        const options = { cwd: input.cwd, mcpServers: acpWorkspaceTools(input.workspaceTool, capabilities) };
        if (options.mcpServers.length) input.bindWorkspaceToolPause?.((waiting) => {
          waitingForWorkspaceTool = waiting;
          updateWaiting();
        });
        const resume = wireObject(capabilities.sessionCapabilities).resume;
        if (!temporary && input.sessionId && !resume && capabilities.loadSession !== true) {
          throw new Error('OpenCode cannot resume this session with the available ACP capabilities');
        }
        if (!temporary && input.sessionId) sessionId = input.sessionId;
        const session = temporary
          ? await rpc.call('session/new', options).catch(() => {
            throw new Error('OpenCode 新会话创建未获确认，可能残留空会话。未发送任务，未尝试删除。');
          })
          : await rpc.call(input.sessionId ? resume ? 'session/resume' : 'session/load' : 'session/new',
            input.sessionId ? { ...options, sessionId } : options);
        if (temporary && (!/^ses_[a-zA-Z0-9]{26}$/.test(wireText(session.sessionId)) ||
            'session_id' in session || 'id' in session)) {
          throw new Error('OpenCode 未返回唯一有效的新会话标识，可能残留空会话。未发送任务，未尝试删除。');
        }
        sessionId = wireText(session.sessionId) || sessionId;
        if (!sessionId) throw new Error('OpenCode did not return a session ID');
        if (!temporary) io.emit({ type: 'native.session', sessionId });
        const modelOption = configOptions(session)
          .find((option) => option.category === 'model' || option.id === 'model');
        const legacy = wireObject(session.models);
        const choices = modelOption ? optionValues(modelOption)
          : Array.isArray(legacy.availableModels) ? legacy.availableModels : [];
        const models: ModelOption[] = choices.flatMap((choice) => {
          const item = wireObject(choice);
          const id = wireText(item.value ?? item.modelId);
          return id ? [{ id, label: wireText(item.name) || id }] : [];
        });
        let model = wireText(modelOption?.currentValue ?? legacy.currentModelId);
        let selectedOptions = configOptions(session);
        let effort: string | undefined;
        if (input.model && input.model !== model) {
          const selected = input.model;
          const base = models.find(({ id }) => id === selected) ?? models
            .filter(({ id }) => selected.startsWith(id + '/')).sort((a, b) => b.id.length - a.id.length)[0];
          if (!base) throw new Error('The selected OpenCode model is not available');
          if (modelOption) {
            const settings = await rpc.call('session/set_config_option', { sessionId, configId: modelOption.id, value: base.id });
            selectedOptions = configOptions(settings);
            if (selected !== base.id) {
              const option = selectedOptions.find((entry) => entry.category === 'thought_level');
              effort = selected.slice(base.id.length + 1);
              if (!option || !optionValues(option).some((entry) => entry.value === effort)) {
                throw new Error('The selected OpenCode reasoning option is not available');
              }
              await rpc.call('session/set_config_option', { sessionId, configId: option.id, value: effort });
            }
          } else {
            await rpc.call('session/set_model', { sessionId, modelId: base.id });
          }
          model = base.id;
        }
        const effortOption = selectedOptions.find((entry) => entry.category === 'thought_level');
        const variants = model ? optionValues(effortOption).flatMap((entry) => {
          const value = wireText(entry.value);
          const baseLabel = models.find(({ id }) => id === model)?.label ?? model;
          return value && value !== 'default' ? [{ id: model + '/' + value, label: baseLabel + ' · ' + (wireText(entry.name) || value) }] : [];
        }) : [];
        io.emit({ type: 'native.models', models: [...models, ...variants] });
        if (model) io.emit({ type: 'native.routing', model, effort: effort ?? wireText(effortOption?.currentValue) });
        const images = nativeImageBlocks(input.imagePaths);
        io.emit({ type: 'native.capabilities', images: wireObject(capabilities.promptCapabilities).image === true });
        if (images.length && wireObject(capabilities.promptCapabilities).image !== true) {
          throw new Error('This OpenCode connection does not support image inputs');
        }
        prompting = true;
        const reply = await rpc.call('session/prompt', { sessionId, prompt: [
          { type: 'text', text: [
            input.prompt,
            options.mcpServers.length ? input.workspaceTool?.readOnly ? (input.workspaceTool.review?reviewToolHint:readToolHint).replace('workspace_action','tape_workspace_action') : 'Use tape_workspace_action to request edits or commands and wait for the actual result in this turn. Use a tape-actions proposal only if this tool is unavailable.' : '',
            input.onPermission ? 'Use native webfetch for a known URL. Tape asks for approval before the fetch.' : '',
          ].filter(Boolean).join('\n\n') }, ...images,
        ] }, 0).catch((error: Error) => {
          if (/auth_required|authentication required|not (?:authenticated|signed in)/i.test(error.message)) {
            throw new Error('OpenCode 需要登录。请先运行 opencode auth login。');
          }
          throw error;
        });
        prompting = false;
        const usage = wireObject(reply.usage);
        const counters = ['inputTokens', 'outputTokens', 'cachedInputTokens', 'thinkingTokens', 'totalTokens'] as const;
        const tokens = Object.fromEntries(counters.flatMap((key) => {
          const amount = usage[key];
          return typeof amount === 'number' && Number.isFinite(amount) && amount >= 0 ? [[key, amount]] : [];
        }));
        if (Object.keys(tokens).length > 0) io.emit({ type: 'native.usage', usage: tokens });
        const stopReason = wireText(reply.stopReason);
        if (stopReason === 'cancelled' && permissionStopped) {
          if (!hasText) io.emit({ type: 'native.text_delta', text: permissionStopped === 'deny'
            ? 'OpenCode 工具未获批准，本轮已停止。' : 'OpenCode 工具审批已取消，本轮已停止。' });
          return;
        }
        if (!['end_turn', 'max_tokens'].includes(stopReason)) throw new Error('OpenCode stopped: ' + stopReason);
    };
    let started = false;
    return {
      async start() {
        if (started) return;
        started = true;
        let failure: string | undefined;
        try { await run(); }
        catch (error) { failure = error instanceof Error ? error.message : 'OpenCode 执行失败'; }
        prompting = false;
        // Only this connection's validated session/new result can reach here.
        // Do not enumerate sessions or try another ID on timeout or failure.
        if (temporary && sessionId) {
          try {
            const receipt = await rpc.call('session/delete', { sessionId }, 5000);
            if (Object.keys(receipt).length) throw new Error('Unexpected delete receipt');
          } catch {
            failure = [failure, 'OpenCode 未确认清理本次临时会话，原生历史可能残留。'].filter(Boolean).join(' ');
          }
        }
        rpc.finish(failure);
      },
      async steer() {
        throw new Error('OpenCode follow-ups are sent after the current turn');
      },
      notify(method, params) {
        if (method !== 'session/update' || params.sessionId !== sessionId || !prompting) return;
        const update = wireObject(params.update);
        const content = wireObject(update.content);
        if (update.sessionUpdate === 'agent_message_chunk') {
          hasText ||= Boolean(wireText(content.text).trim());
          io.emit({ type: 'native.text_delta', text: content.text });
        }
        if (update.sessionUpdate === 'agent_thought_chunk') io.emit({ type: 'native.thinking_delta', text: content.text });
        if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
          const toolId = wireText(update.toolCallId);
          if (toolId) toolUpdates.set(toolId, { ...toolUpdates.get(toolId), ...update });
          const tool = toolUpdates.get(toolId) ?? update;
          const output = wireText(update.rawOutput) || wireText(wireObject(update.rawOutput).error);
          if (update.status === 'completed' || update.status === 'failed') {
            for (const receipt of receipts.get(toolId) ?? []) {
              receipt(update.status === 'completed' ? 'applied' : 'failed',
                update.status === 'failed' ? output.slice(-1200) || 'OpenCode 工具报告执行失败。' : undefined);
            }
            receipts.delete(toolId);
            toolUpdates.delete(toolId);
          }
          io.emit({ type: 'native.tool', id: update.toolCallId, label: tool.title ?? '工具操作',
            status: update.status === 'completed' ? 'done' : update.status === 'failed' ? 'error' : 'running',
            detail: output ? output.slice(-2400) : undefined,
          });
        }
      },
      request(method, params, signal) {
        if (method !== 'session/request_permission') return;
        const canceled = { outcome: { outcome: 'cancelled' } };
        if (!prompting || params.sessionId !== sessionId || !input.onPermission) return canceled;
        const call = wireObject(params.toolCall);
        const id = wireText(call.toolCallId);
        const options = Array.isArray(params.options) ? params.options.map(wireObject) : [];
        const optionId = (kind: string) => {
          const id = wireText(options.find((option) => option.kind === kind)?.optionId);
          return id && options.filter((option) => option.optionId === id).length === 1 ? id : '';
        };
        const allow = optionId('allow_once');
        const reject = optionId('reject_once');
        const rejected = reject ? { outcome: { outcome: 'selected', optionId: reject } } : canceled;
        if (!id || !allow) return rejected;
        if (!permissionAction(call)) return rejected;
        const approve = input.onPermission;
        return (async () => {
          let operation = permissionOperation(call, toolUpdates.get(id) ?? {});
          if (!operation || operation.action === 'external_directory') {
            // OpenCode can send the tool kind and input immediately after its request.
            await new Promise<void>((resolve) => setTimeout(resolve, 75));
            operation = permissionOperation(call, toolUpdates.get(id) ?? {});
          }
          if (signal.aborted) return canceled;
          if (!operation) return rejected;
          pendingPermissions += 1;
          updateWaiting();
          try {
            const result = await approve(operation, signal);
            if (result.decision !== 'approve') {
              permissionStopped = result.decision;
              return result.decision === 'deny' && !signal.aborted ? rejected : canceled;
            }
            const { receipt } = result;
            if (signal.aborted) {
              receipt('canceled', 'OpenCode 在收到审批决定前结束。');
              return canceled;
            }
            const record: PermissionReceipt = (status, error) => {
              signal.removeEventListener('abort', interrupted);
              receipt(status, error);
            };
            const interrupted = () => record('canceled', 'OpenCode 结束前未确认工具执行结果。');
            signal.addEventListener('abort', interrupted, { once: true });
            receipts.set(id, [...(receipts.get(id) ?? []), record]);
            return { outcome: { outcome: 'selected', optionId: allow } };
          } finally {
            pendingPermissions -= 1;
            updateWaiting();
          }
        })();
      },
    };
  });
}

export function openCodeProcess(config: OpenCodeEngineConfig, dataDir: string, allowPermissionRequests = false,
  allowWorkspaceTool = false): SpawnSpec {
  const command = openCodePath(config);
  if (!command) throw new Error('OpenCode executable not found');
  const env = engineRuntimeEnv(dataDir, 'opencode', config);
  const configDir = allowWorkspaceTool ? join(env.OPENCODE_CONFIG_DIR!, 'workspace-tool')
    : allowPermissionRequests ? join(env.OPENCODE_CONFIG_DIR!, 'approval') : env.OPENCODE_CONFIG_DIR!;
  mkdirSync(configDir, { recursive: true });
  Object.assign(env, {
    OPENCODE_PURE: '1',
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
    OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
    OPENCODE_CONFIG_DIR: configDir,
    OPENCODE_CONFIG: join(configDir, 'opencode.json'),
  });
  const allowedReads = READ_TOOLS.map((action) =>
    ({ action, resource: '*', effect: 'allow' }));
  const approvalTools = allowPermissionRequests ? ['external_directory', 'webfetch'] : [];
  const workspaceActions = allowWorkspaceTool ? [TAPE_WORKSPACE_ACTION] : [];
  writeJsonAtomic(join(configDir, 'opencode.json'), {
    share: 'disabled',
    permissions: [{ action: '*', resource: '*', effect: 'deny' }, ...allowedReads,
      ...workspaceActions.map((action) => ({ action, resource: '*', effect: 'allow' })),
      ...approvalTools.map((action) => ({ action, resource: '*', effect: 'ask' }))],
    policies: [
      { action: 'tool.use', resource: '*', effect: 'deny' },
      ...[...allowedReads.map(({ action }) => action), ...approvalTools]
        .map((action) => ({ action: 'tool.use', resource: action + ':*', effect: 'allow' })),
      ...['mcp.use', 'skill.use', 'plugin.use', 'websearch.use'].map((action) =>
        ({ action, resource: '*', effect: 'deny' })),
      ...(allowWorkspaceTool ? [
        { action: 'mcp.use', resource: 'tape', effect: 'allow' },
        { action: 'tool.use', resource: TAPE_WORKSPACE_ACTION + ':*', effect: 'allow' },
      ] : []),
    ],
  });
  return { command, args: ['acp'], env, cwd: configDir };
}

export function buildOpenCodeSpawnSpec(config: OpenCodeEngineConfig, input: OpenCodeTurn, dataDir: string): SpawnSpec {
  if (!config.enabled) throw new Error('OpenCode is disabled');
  const temporary = config.connectionMode === 'local';
  return { ...openCodeProcess(config, dataDir, Boolean(input.onPermission), Boolean(input.workspaceTool)),
    cwd: input.cwd,
    nativeTurn: (io) => openCodeNativeTurn(io, input, temporary) };
}

export function startOpenCodeBrowserSignIn(config: OpenCodeEngineConfig, dataDir: string) {
  const spec = openCodeProcess(config, dataDir);
  const password = randomBytes(32).toString('hex');
  const authorization = 'Basic ' + Buffer.from('opencode:' + password).toString('base64');
  return startLocalBrowserSignIn(
    'OpenCode',
    { ...spec, args: ['serve', '--hostname', '127.0.0.1', '--port', '0'], env: { ...spec.env, OPENCODE_PASSWORD: password } },
    (line) => URL.parse(line.match(/^server listening on (http:\/\/127\.0\.0\.1:\d+)\s*$/i)?.[1] ?? '') ?? undefined,
    async (local, signal) => {
      const response = await fetch(new URL('/api/pair', local), {
        method: 'POST', headers: { authorization }, redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error('OpenCode 无法创建登录链接（HTTP ' + response.status + '）。');
      }
      const code = wireText(wireObject(await response.json()).code);
      if (!/^[A-Za-z0-9_-]+$/.test(code)) throw new Error('OpenCode 没有返回有效的登录链接。');
      return openCodeProviderPage(local, code, signal);
    },
  );
}

// Pairing normally redirects to the workspace. Relay the native HttpOnly
// cookie on the same loopback host, then send the browser to Providers.
async function openCodeProviderPage(local: URL, code: string, signal: AbortSignal): Promise<URL> {
  const entry = '/connect/' + randomBytes(24).toString('hex');
  const providers = new URL('/settings?tab=providers', local);
  let port: number;
  let redeemed = false;
  const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    if (request.method !== 'GET' || request.url !== entry ||
        request.headers.host !== '127.0.0.1:' + port || redeemed) {
      response.writeHead(404).end();
      return;
    }
    redeemed = true;
    try {
      const session = await fetch(new URL('/auth/connect/' + code, local), {
        headers: { accept: 'text/html' }, redirect: 'manual',
        signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
      });
      const cookie = session.headers.getSetCookie().find((value) =>
        value.startsWith('opencode_session_' + local.port + '=') && /;\s*HttpOnly(?:;|$)/i.test(value));
      await session.body?.cancel();
      if (session.status !== 302 || !cookie) throw new Error('Pairing failed');
      response.writeHead(303, { Location: providers.href, 'Set-Cookie': cookie }).end();
    } catch {
      response.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' })
        .end('无法打开 OpenCode 的提供商页面，请返回 Tape 后重试。\nCould not open OpenCode providers. Return to Tape and try again.');
    } finally {
      close();
    }
  });
  server.requestTimeout = 10_000;
  const expiry = setTimeout(close, 90_000);
  expiry.unref();
  function close() {
    clearTimeout(expiry);
    signal.removeEventListener('abort', close);
    server.close();
  }
  server.on('error', close);
  signal.addEventListener('abort', close, { once: true });
  try {
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host: '127.0.0.1', port: 0, signal }, () => {
        server.off('error', reject);
        resolve();
      });
      server.once('close', () => reject(new Error('OpenCode 登录链接已关闭。')));
    });
    port = (server.address() as import('node:net').AddressInfo).port;
    return new URL(entry, 'http://127.0.0.1:' + port);
  } catch (error) {
    close();
    throw error;
  }
}

/** Check the Tape profile without starting an inference turn. */
function connectOpenCode<T>(
  config: OpenCodeEngineConfig,
  dataDir: string,
  read: (rpc: Rpc, capabilities: Record<string, unknown>) => Promise<T>,
): Promise<T> {
  const spec = openCodeProcess(config, dataDir);
  let close = () => {};
  const result = new Promise<T>((resolve, reject) => {
    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd, env: spec.env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const lines = createInterface({ input: child.stdout });
    const connection = jsonRpcTurn({
      write: (message) => child.stdin.write(JSON.stringify(message) + '\n'),
      emit: () => {},
      ready: () => {},
      finish: (error) => { if (error) reject(new Error(error)); },
    }, (rpc) => ({
      async start() { resolve(await read(rpc, await initialize(rpc))); },
      async steer() {},
      notify() {},
    }));
    const timeout = setTimeout(() => reject(new Error('OpenCode connection check timed out')), 30_000);
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.on('exit', () => reject(new Error('OpenCode closed the ACP connection')));
    lines.on('line', connection.receive);
    connection.start();
    // Every terminal path, including an RPC deadline, closes the child.
    close = () => {
      clearTimeout(timeout);
      connection.close();
      lines.close();
      child.stdin.end();
      child.kill();
    };
  });
  return result.finally(close);
}
