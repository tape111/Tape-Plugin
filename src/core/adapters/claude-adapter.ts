import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { ManagedCliEngineConfig, TokenUsage } from '../../shared/types';
import { engineRuntimeEnv, engineProfilePath } from '../engine-profile';
import { readToolHint, reviewToolHint, WORKSPACE_TOOL, type WorkspaceToolEndpoint } from '../workspace-tool';
import { nativeImageBlocks, wireObject, wireText } from '../native-turn';
import type { NativeTurnIO, SpawnSpec } from '../runner';

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const READ_TOOLS = 'Read,Glob,Grep';

export const CLAUDE_MODELS = [
  { id: 'sonnet', label: 'Claude Sonnet' },
  { id: 'opus', label: 'Claude Opus' },
  { id: 'haiku', label: 'Claude Haiku' },
];

interface ClaudeTurn {
  workspaceTool?: WorkspaceToolEndpoint;
  bindWorkspaceToolPause?: (pause?: (waiting: boolean) => void) => void;
  cwd: string;
  prompt: string;
  sessionId?: string | null;
  model?: string;
  imagePaths?: string[];
}

export function isClaudeSessionId(value: string) {
  return SESSION_ID.test(value);
}

export function claudePath(config: ManagedCliEngineConfig): string {
  const path = config.exePath?.trim() || '';
  if (!isAbsolute(path) || (process.platform === 'win32' && !/\.exe$/i.test(path))) return '';
  try { return statSync(path).isFile() ? path : ''; } catch { return ''; }
}

export function supportsManagedClaude(version: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)(?: \([^\r\n]+\))?$/.exec(version.trim());
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major === 2 && (minor > 1 || (minor === 1 && patch >= 286));
}

export function claudeHasApiKey(): boolean {
  return Boolean(process.env.ANTHROPIC_API_KEY?.trim());
}

export function buildClaudeSpawnSpec(config: ManagedCliEngineConfig, input: ClaudeTurn, dataDir: string): SpawnSpec {
  const command = claudePath(config);
  if (!config.enabled || !command) throw new Error('请启用 Claude 并设置 Claude Code 可执行文件路径。');
  const local = config.connectionMode === 'local';
  if (!local && !claudeHasApiKey()) throw new Error('Claude 需要 ANTHROPIC_API_KEY。设置后重启 Tape。');

  const root = engineProfilePath(dataDir, 'claude');
  const env = engineRuntimeEnv(dataDir, 'claude', config);
  if (!local) env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY?.trim();
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  if (local) env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';

  // Earlier releases of bare mode still start background features.
  const verified = spawnSync(command, ['--version'], {
    cwd: root, env: { ...env, ANTHROPIC_API_KEY: undefined }, encoding: 'utf8', timeout: 5000, windowsHide: true,
  });
  if (verified.status !== 0 || !supportsManagedClaude(verified.stdout || '')) {
    throw new Error('Tape 需要支持完整裸模式的 Claude Code 2.1.286 或更新的 2.x 版本。');
  }
  const endpoint = input.workspaceTool;
  const mcpServers = endpoint ? { tape: { type: endpoint.type, url: endpoint.url, headers: endpoint.headers } } : {};
  const args = [
    ...(local ? ['--no-session-persistence'] : ['--bare']), '--restricted', '--print', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--include-partial-messages', '--setting-sources', '', '--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers }),
    '--tools', READ_TOOLS, '--allowedTools', input.workspaceTool ? READ_TOOLS + ',' + WORKSPACE_TOOL : READ_TOOLS,
    ...(!input.workspaceTool ? ['--disallowedTools', 'mcp__*'] : []),
    '--permission-mode', 'dontAsk', '--disable-slash-commands', '--no-chrome',
  ];
  const model = input.model || config.defaultModel;
  if (model) {
    if (!/^[a-z0-9][a-z0-9._:-]{0,159}$/i.test(model)) throw new Error('无效的 Claude 模型标识。');
    args.push('--model', model);
  }
  if (!local && input.sessionId) {
    if (!isClaudeSessionId(input.sessionId)) throw new Error('无效的 Claude 会话标识。');
    args.push('--resume', input.sessionId);
  }
  const images = nativeImageBlocks(input.imagePaths).map(({ mimeType, data }) =>
    ({ type: 'image', source: { type: 'base64', media_type: mimeType, data } }));
  const prompt = input.workspaceTool
    ? input.workspaceTool.readOnly ? input.prompt + '\n\n' + (input.workspaceTool.review?reviewToolHint:readToolHint)
        : input.prompt + '\n\nUse the Tape workspace_action tool when available. It returns the actual execution result in this turn. Use a tape-actions proposal only if the tool is unavailable.'
    : input.prompt;
  return { command, args, cwd: input.cwd, env,
    nativeTurn: (io) => {
      input.bindWorkspaceToolPause?.(io.waitingForApproval);
      return claudeNativeTurn(io, [{ type: 'text', text: prompt }, ...images]);
    } };
}

function claudeUsage(value: unknown): TokenUsage | undefined {
  const data = wireObject(value);
  function tokens(key: string): number | undefined {
    const count = data[key];
    return typeof count === 'number' && Number.isFinite(count) && count >= 0 ? count : undefined;
  }
  const input = tokens('input_tokens');
  const outputTokens = tokens('output_tokens');
  const cachedInputTokens = tokens('cache_read_input_tokens');
  const created = tokens('cache_creation_input_tokens');
  const inputTokens = input === undefined && cachedInputTokens === undefined && created === undefined
    ? undefined : (input ?? 0) + (cachedInputTokens ?? 0) + (created ?? 0);
  if (inputTokens === undefined && outputTokens === undefined) return;
  return { inputTokens, outputTokens, cachedInputTokens,
    totalTokens: (inputTokens ?? 0) + (outputTokens ?? 0) };
}

export function claudeNativeTurn(io: NativeTurnIO, input: unknown[]) {
  const partials = new Map<number, string>();
  const tools = new Map<string, { label: string; filePaths?: string[] }>();
  let emittedText = false;
  let done = false;
  let sessionId = '';
  function emitBlock(kind: 'text' | 'thinking', value: unknown, index: number, snapshot = false) {
    const text = wireText(value);
    if (!text) return;
    const previous = partials.get(index) ?? '';
    const delta = snapshot ? (text.startsWith(previous) ? text.slice(previous.length) : '') : text;
    if (!delta) return;
    partials.set(index, previous + delta);
    if (kind === 'text') emittedText = true;
    io.emit({ type: kind === 'text' ? 'native.text_delta' : 'native.thinking_delta', text: delta });
  }
  return {
    start() {
      io.write({ type: 'user', message: { role: 'user', content: input }, parent_tool_use_id: null, session_id: '' });
    },
    receive(line: string) {
      if (done) return;
      let event;
      try { event = wireObject(JSON.parse(line)); } catch { return; }
      if (event.parent_tool_use_id) return;
      if ((event.type === 'system' && event.subtype === 'init') || event.type === 'result') {
        const id = wireText(event.session_id);
        if (isClaudeSessionId(id) && id !== sessionId) {
          sessionId = id;
          io.emit({ type: 'native.session', sessionId });
        }
      }
      if (event.type === 'stream_event') {
        const stream = wireObject(event.event);
        if (stream.type === 'message_start') partials.clear();
        if (stream.type !== 'content_block_delta' || typeof stream.index !== 'number') return;
        const delta = wireObject(stream.delta);
        if (delta.type === 'text_delta') emitBlock('text', delta.text, stream.index);
        if (delta.type === 'thinking_delta') emitBlock('thinking', delta.thinking, stream.index);
        return;
      }
      if (event.type === 'assistant' || event.type === 'user') {
        const message = wireObject(event.message);
        if (event.type === 'assistant' && typeof message.model === 'string') {
          io.emit({ type: 'native.routing', model: message.model });
        }
        const content = Array.isArray(message.content) ? message.content : [];
        content.map(wireObject).forEach((block, index) => {
          if (event.type === 'assistant' && block.type === 'text') emitBlock('text', block.text, index, true);
          if (event.type === 'assistant' && block.type === 'thinking') emitBlock('thinking', block.thinking, index, true);
          if (event.type === 'assistant' && block.type === 'tool_use' && typeof block.id === 'string') {
            const label = wireText(block.name) || '工具操作';
            const file = wireText(wireObject(block.input).file_path);
            const tool = { label, ...(label === 'Read' && file ? { filePaths: [file] } : {}) };
            tools.set(block.id, tool);
            io.emit({ type: 'native.tool', id: block.id, status: 'running', ...tool });
          } else if (event.type === 'user' && block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
            const tool = tools.get(block.tool_use_id);
            if (!tool) return;
            io.emit({ type: 'native.tool', id: block.tool_use_id, status: block.is_error ? 'error' : 'done', ...tool });
            tools.delete(block.tool_use_id);
          }
        });
        if (event.type === 'assistant') partials.clear();
        return;
      }
      if (event.type !== 'result') return;
      const usage = claudeUsage(event.usage);
      if (usage) io.emit({ type: 'native.usage', usage });
      done = true;
      if (event.is_error || event.subtype !== 'success') {
        const error = Array.isArray(event.errors) ? event.errors.map(wireText).filter(Boolean).join('\n') : '';
        io.finish(error || wireText(event.result) || 'Claude 未正常结束本轮。');
        return;
      }
      if (!emittedText) emitBlock('text', event.result, -1);
      io.finish();
    },
    async steer() { throw new Error('Claude 的补充消息会在当前轮结束后发送。'); },
    close() { done = true; },
  };
}
