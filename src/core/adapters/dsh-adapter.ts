import { shellDiagnostic } from '../shell-diagnostics';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { engineProfilePath, engineRuntimeEnv } from '../engine-profile';
import type { DshEngineConfig, TokenUsage, ToolEventMeta } from '../../shared/types';
import type { JobStore } from '../job-store';
import { reportEngineRouting, type BaseJobPayload, type ReportedRouting, type RunnerState, type SpawnSpec } from '../runner';
import { detectRateLimit } from './rate-limit';
import { emitThinking, thinkingRecord, thinkingText } from './thinking';

export interface DshJobPayload extends BaseJobPayload {
  dshEffort?: 'low'|'high';
  imagePaths?: string[];
  prompt: string;
  model?: string;
  permissionMode?: 'read-only' | 'workspace-write' | 'danger-full-access';
  approvalPolicy?: 'ask' | 'never';
}

const DSH_MODEL_RE = /^[a-zA-Z0-9._:-]+$/;

export function isSafeDshModel(model: string): boolean {
  return model.length > 0 && DSH_MODEL_RE.test(model);
}

function dshModelOverlayYaml(model: string, effort?:'low'|'high'): string {
  return [
    '- id: credentials',
    '  disabled: false',
    '- id: authorization',
    '  disabled: false',
    '- id: deepseek-account',
    '  disabled: false',
    '- id: agent-default-model',
    '  config:',
    '    provider: deepseek-account',
    `    model: ${JSON.stringify(model)}`,
    ...(effort?['    reasoningEffort: '+JSON.stringify(effort)]:[]),
    '',
  ].join('\n');
}

export function isLegacyDshAccountPatch(path: string): boolean {
  if (!/[\\/]config[\\/]dsh-headless-auth\.yml$/i.test(path)) return false;
  try {
    return readFileSync(path, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim()
      .replace(/^( +model: )deepseek-flash$/m, '$1"deepseek-flash"')
      === dshModelOverlayYaml('deepseek-flash').trim();
  } catch {
    return false;
  }
}

/**
 * Generates (or reuses) a project-local DSH overlay for the requested model.
 * The overlay always lives under `<dataDir>/patches`; `~/.dsh` is never touched.
 */
export function ensureDshModelOverlay(dataDir: string, model: string, effort?:'low'|'high'): string | null {
  try {
    const requestedModel = model.trim();
    if (!isSafeDshModel(requestedModel)) return null;
    const safeModel = requestedModel.replace(/[^a-zA-Z0-9._-]/g, '_') || 'model';
    const patchDir = resolve(dataDir, 'patches');
    const patchPath = resolve(patchDir, `dsh-model-${safeModel}${effort?'.'+effort:''}.yml`);
    const yaml = dshModelOverlayYaml(requestedModel,effort);
    let current: string | null = null;
    try {
      current = existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : null;
    } catch {
      current = null;
    }
    if (current !== yaml) {
      mkdirSync(patchDir, { recursive: true });
      writeFileSync(patchPath, yaml, 'utf8');
    }
    return patchPath;
  } catch {
    return null;
  }
}

export function dshPatchArgs(config: DshEngineConfig, dataDir: string | undefined, model?: string, usesDefaultAccount = false, effort?:'low'|'high'): string[] {
  const basePatch = config.patchPath?.trim();
  if (basePatch && !existsSync(basePatch)) throw new Error('DeepSeek 配置文件不存在：' + basePatch);
  const args = basePatch ? ['--patch', basePatch] : [];
  // DSH replaces the whole plugin config. Only override a provider/model pair
  // owned by Tape. A custom patch owns its provider, model and reasoning settings.
  if (!dataDir || !model?.trim() || (basePatch && !usesDefaultAccount)) return args;
  const modelPatch = ensureDshModelOverlay(dataDir, model,effort);
  if (!modelPatch) throw new Error('无法为 DeepSeek 应用模型设置。');
  return [...args, '--patch', modelPatch];
}

export interface DshEmitHooks {
  onRouting?: (routing: ReportedRouting) => void;
  onSessionBound: (sessionId: string) => void;
  onTextDelta: (delta: string) => void;
  onTextReplace: (fullText: string) => void;
  onThinkingDelta: (delta: string) => void;
  onToolEvent: (
    label: string,
    detail?: string,
    status?: 'running' | 'done' | 'error',
    meta?: ToolEventMeta,
  ) => void;
  onUsage: (usage: TokenUsage) => void;
}

export function buildDshEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of Object.keys(env)) {
    if (key === 'DSH_HOME') continue;
    if (key.startsWith('DSH_')) delete env[key];
  }
  env.ELECTRON_RUN_AS_NODE = '1';
  env.ELECTRON_NO_ATTACH_CONSOLE = '1';
  return env;
}

/** The stock DSH credentials provider accepts a path independently of
 * DSH_HOME. The provider still handles its own login/refresh under its lock.
 * Tape passes a filename only: no credential reads, copies or symlinks.
 * Custom profiles and their patches own their storage and credential schema. */
export function dshLaunchEnv(config: DshEngineConfig, dataDir: string, patches: string[]): NodeJS.ProcessEnv {
  const env = engineRuntimeEnv(dataDir, 'dsh', config);
  if (config.connectionMode !== 'local' || config.patchPath?.trim() ||
      !/app\.asar[\\/].*dsh-desktop-host[\\/].*cli\.js$/i.test(config.cliPath) ||
      !/(?:^|[\\/])deepseek[ -]?harness(?:\.exe)?$/i.test(config.exePath)) return env;
  const account = resolve(env.DSH_HOME!, '.credentials.yaml');
  env.DSH_HOME = resolve(engineProfilePath(dataDir, 'dsh'), 'local-runtime');
  mkdirSync(env.DSH_HOME, { recursive: true });
  // DSH initializes a missing credentials file on startup, even for probes.
  // A signed-out profile should never acquire a new file under native DSH_HOME.
  if (!existsSync(account)) return env;
  env.TAPE_DSH_CREDENTIALS_PATH = account;
  const dir = resolve(dataDir, 'patches');
  mkdirSync(dir, { recursive: true });
  const path = resolve(dir, 'dsh-local-account.yml');
  const overlay = '- id: credentials\n  config:\n    path: !!js process.env.TAPE_DSH_CREDENTIALS_PATH\n';
  if (!existsSync(path) || readFileSync(path, 'utf8') !== overlay) writeFileSync(path, overlay, 'utf8');
  patches.push('--patch', path);
  return env;
}

export function buildDshSpawnSpec(config: DshEngineConfig, payload: DshJobPayload, dataDir?: string, usesDefaultAccount = false): SpawnSpec {
  if (!config.exePath || !existsSync(config.exePath)) {
    throw new Error(`DeepSeek Harness executable not found at: ${config.exePath || '(empty)'}`);
  }
  const args: string[] = ['--expose-internals', config.cliPath, config.profile || 'headless'];
  args.push(...dshPatchArgs(config, dataDir, payload.model, usesDefaultAccount, payload.dshEffort));
  const env = dataDir ? dshLaunchEnv(config, dataDir, args) : buildDshEnv();
  args.push('--json');
  if (payload.permissionMode) {
    args.push('--permission-mode', payload.permissionMode);
    env.DSH_PERMISSION_MODE = payload.permissionMode;
    // Headless DSH has no interactive approval channel; default to never
    // asking so a write is either executed or fails closed instead of hanging.
    args.push('--approval-policy', payload.approvalPolicy ?? 'never');
  }
  if (payload.engineSessionId) {
    args.push('--session-id', payload.engineSessionId);
  }

  return {
    command: config.exePath,
    args,
    cwd: payload.cwd,
    env,
    stdin: payload.prompt,
  };
}

function mapDshUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const u = raw as Record<string, unknown>;
  const inputTokens = typeof u.inputTokens === 'number' ? u.inputTokens : undefined;
  const outputTokens = typeof u.outputTokens === 'number' ? u.outputTokens : undefined;
  const cachedInputTokens = typeof u.cacheReadTokens === 'number' ? u.cacheReadTokens : undefined;
  const totalTokens = typeof u.totalTokens === 'number' ? u.totalTokens : undefined;
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) return undefined;
  return { inputTokens, outputTokens, cachedInputTokens, totalTokens };
}

export interface ToolActionSummary {
  label: string;
  detail: string;
  /** Raw, unclipped paths used by the action (never derived from display text). */
  filePaths?: string[];
  isCommand?: boolean;
}

const MAX_TOOL_DETAIL = 140;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function clipSingleLine(value: string, max: number): string {
  const flat = String(value).replace(/\s+/g, ' ').trim();
  if (max <= 0) return '';
  if (flat.length <= max) return flat;
  return `${flat.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function firstStringField(
  source: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  if (!source) return undefined;
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}

function toPositiveInt(value: unknown): number | undefined {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return Math.floor(parsed);
}

/** Keeps at most the last two path segments so tool details stay glanceable. */
export function shortToolPath(rawPath: string): string {
  const normalized = String(rawPath).trim().replace(/\\/g, '/');
  if (!normalized) return '';
  const segments = normalized.split('/').filter((segment) => segment.length > 0);
  if (segments.length <= 2) return segments.join('/');
  return segments.slice(-2).join('/');
}

function compactValue(value: unknown, max: number, depth: number): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return clipSingleLine(value, max);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    const items = value
      .slice(0, 6)
      .map((item) => compactValue(item, 48, depth + 1))
      .filter((item) => item.length > 0);
    return clipSingleLine(items.join(', '), max);
  }
  const record = asRecord(value);
  if (!record) {
    if (depth > 2) return '';
    try {
      return clipSingleLine(JSON.stringify(value) ?? '', max);
    } catch {
      return '';
    }
  }
  const parts: string[] = [];
  let used = 0;
  for (const [key, raw] of Object.entries(record)) {
    const rendered =
      typeof raw === 'string'
        ? clipSingleLine(raw, 56)
        : typeof raw === 'number' || typeof raw === 'boolean'
          ? String(raw)
          : raw === null || raw === undefined || depth >= 2
            ? ''
            : compactValue(raw, 56, depth + 1);
    if (!rendered) continue;
    const part = `${key}: ${rendered}`;
    const nextUsed = used + part.length + (parts.length > 0 ? 2 : 0);
    if (parts.length > 0 && nextUsed > max) break;
    parts.push(part);
    used = nextUsed;
    if (used >= max) break;
  }
  return clipSingleLine(parts.join('; '), max);
}

/** Compact, single-line key/value preview that never leaks huge content blobs. */
export function compactToolPreview(value: unknown, max = MAX_TOOL_DETAIL): string {
  return compactValue(value, max, 0);
}

/**
 * Turns a raw tool invocation into a crisp label/detail pair for the activity
 * rail, e.g. `读取文件 / src/renderer/App.tsx (L150-205)`. Pure and exported so
 * adapter behaviour can be unit-tested without spawning an engine.
 */
export function summarizeToolAction(toolName: string, input: unknown): ToolActionSummary {
  const rawName = String(toolName).trim();
  const normalized = rawName.toLowerCase().replace(/[\s-]+/g, '_');
  let record = asRecord(input);
  if (!record && typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        record = asRecord(JSON.parse(trimmed));
      } catch {
        record = undefined;
      }
    }
  }
  const plainInput = typeof input === 'string' ? input.trim() : '';
  const pathValue = firstStringField(record, [
    'file_path',
    'filePath',
    'path',
    'target_file',
    'targetFile',
    'filename',
    'file',
  ]);
  const rawPathValue = pathValue ?? (record ? undefined : plainInput);
  const shortPath = shortToolPath(rawPathValue ?? '');
  const filePaths =
    rawPathValue && rawPathValue.trim().length > 0 ? [rawPathValue.trim()] : undefined;
  const offset = toPositiveInt(record?.offset ?? record?.start_line ?? record?.startLine);
  const limit = toPositiveInt(record?.limit ?? record?.line_count ?? record?.lineCount);

  const isRead =
    ['read', 'view_file', 'read_file', 'readfile', 'view', 'open_file'].includes(normalized) ||
    normalized.startsWith('read_');
  const isWrite =
    ['write', 'write_file', 'create_file', 'save_file', 'new_file'].includes(normalized) ||
    normalized.startsWith('write_');
  const isEdit =
    [
      'edit',
      'multi_edit',
      'replace_file_content',
      'edit_file',
      'apply_patch',
      'str_replace',
      'str_replace_editor',
      'patch_file',
    ].includes(normalized) ||
    normalized.startsWith('edit_') ||
    normalized.includes('replace') ||
    normalized.includes('change');
  const isBash =
    ['bash', 'shell', 'run_command', 'command', 'exec', 'execute_command', 'terminal', 'run_shell_command'].includes(
      normalized,
    ) ||
    normalized.includes('command') ||
    normalized.includes('shell');
  const isWeb =
    normalized.includes('web_search') || normalized.includes('websearch') || normalized.includes('browser_search');
  const isSearch =
    ['grep', 'grep_search', 'glob', 'find_by_name', 'search', 'search_code', 'file_search', 'find_files', 'find'].includes(
      normalized,
    ) ||
    normalized.includes('grep') ||
    normalized.includes('search') ||
    normalized.includes('glob');

  if (isRead) {
    let detail = shortPath;
    if (offset !== undefined) {
      detail += ` (L${offset}${limit !== undefined ? `-${offset + limit}` : ''})`;
    }
    return {
      label: '读取文件',
      detail: clipSingleLine(detail || compactToolPreview(record ?? input, MAX_TOOL_DETAIL), MAX_TOOL_DETAIL),
      ...(filePaths ? { filePaths } : {}),
    };
  }
  if (isWrite) {
    return {
      label: '写入文件',
      detail: clipSingleLine(
        shortPath || compactToolPreview(record ?? input, MAX_TOOL_DETAIL),
        MAX_TOOL_DETAIL,
      ),
      ...(filePaths ? { filePaths } : {}),
    };
  }
  if (isEdit) {
    return {
      label: '编辑文件',
      detail: clipSingleLine(
        shortPath || compactToolPreview(record ?? input, MAX_TOOL_DETAIL),
        MAX_TOOL_DETAIL,
      ),
      ...(filePaths ? { filePaths } : {}),
    };
  }
  if (isBash) {
    const command = firstStringField(record, ['description', 'command', 'cmd', 'script']);
    return {
      label: '执行命令',
      detail:
        clipSingleLine(command ?? plainInput, MAX_TOOL_DETAIL) ||
        compactToolPreview(record ?? input, MAX_TOOL_DETAIL),
      isCommand: true,
    };
  }
  if (isWeb) {
    const query = firstStringField(record, ['query', 'url', 'pattern', 'search']);
    return {
      label: '网页搜索',
      detail: clipSingleLine(query ?? plainInput, 120) || compactToolPreview(record ?? input, 120),
    };
  }
  if (isSearch) {
    const query = firstStringField(record, ['pattern', 'query', 'glob', 'file_pattern', 'search']);
    return {
      label: '搜索代码',
      detail: clipSingleLine(query ?? plainInput, 120) || compactToolPreview(record ?? input, 120),
    };
  }
  return {
    label: rawName || '工具调用',
    detail: compactToolPreview(record ?? input, MAX_TOOL_DETAIL),
    ...(filePaths ? { filePaths } : {}),
  };
}

function summarizeToolResultSnippet(value: unknown): string {
  if (typeof value === 'string') {
    const lines = value.split(/\r?\n/).map(line => line.trim());
    const firstLine = lines.find(line => line && !/^\[(?:stdout|stderr)\]$/i.test(line)) ?? '';
    return clipSingleLine(firstLine, MAX_TOOL_DETAIL);
  }
  return compactToolPreview(value, MAX_TOOL_DETAIL);
}

function readDshExitCode(
  event: Record<string, unknown>,
  data?: Record<string, unknown>,
): number | undefined {
  for (const value of [event.exit_code, event.exitCode, data?.exit_code, data?.exitCode]) {
    if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  }
  return undefined;
}

function buildDshToolMeta(
  summary: ToolActionSummary | null,
  exitCode?: number,
): { filePaths?: string[]; isCommand?: boolean; exitCode?: number } | undefined {
  const meta: { filePaths?: string[]; isCommand?: boolean; exitCode?: number } = {};
  if (summary?.filePaths && summary.filePaths.length > 0) meta.filePaths = summary.filePaths;
  if (summary?.isCommand) meta.isCommand = true;
  if (typeof exitCode === 'number') meta.exitCode = exitCode;
  return Object.keys(meta).length > 0 ? meta : undefined;
}

export function parseDshJsonEvent(
  event: Record<string, unknown>,
  jobId: string,
  state: RunnerState,
  store: JobStore,
  hooks: DshEmitHooks,
): void {
  const type = String(event.type ?? '');
  const data = (event.data && typeof event.data === 'object' ? event.data : undefined) as
    | Record<string, unknown>
    | undefined;

  if (type === 'session') {
    const sid =
      (typeof event.sessionId === 'string' && event.sessionId) ||
      (typeof event.session_id === 'string' && event.session_id) ||
      (typeof data?.sessionId === 'string' && data.sessionId) ||
      (typeof data?.session_id === 'string' && data.session_id) ||
      null;
    if (sid && sid !== state.engineSessionId) {
      state.engineSessionId = sid;
      store.setEngineSession(jobId, sid);
      hooks.onSessionBound(sid);
    }
    return;
  }

  const block = thinkingRecord(event.delta ?? data?.delta ?? event.content_block ?? data?.content_block);
  const isThinking = /^(?:thinking|reasoning)(?:$|[_.])/.test(type);
  const isThinkingBlock = /^(?:thinking|reasoning)(?:$|[_.])/.test(String(block?.type ?? ''));
  const explicitThinking = thinkingText(
    event.thinking_delta, event.reasoning_delta, event.thinking, event.reasoning_content, event.reasoning,
    data?.thinking_delta, data?.reasoning_delta, data?.thinking, data?.reasoning_content, data?.reasoning,
    block?.thinking_delta, block?.reasoning_delta, block?.thinking, block?.reasoning_content, block?.reasoning,
    isThinkingBlock ? block : undefined,
  );
  const thought = explicitThinking || (isThinking ? thinkingText(event, data) : '');
  emitThinking(
    state, hooks.onThinkingDelta, thought, event.index ?? data?.index ?? event.block_id ?? data?.block_id,
    /final|completed|done/.test(type),
  );
  if (isThinking) {
    return;
  }

  if (type === 'text') {
    reportEngineRouting(hooks.onRouting, event, data);
    const txt = typeof event.text === 'string' ? event.text : typeof data?.text === 'string' ? data.text : '';
    if (txt) {
      state.streamedText += txt;
      hooks.onTextDelta(txt);
    }
    return;
  }

  if (type === 'status') {
    const usage = mapDshUsage(event.usage ?? data?.usage);
    if (usage) {
      state.usage = usage;
      hooks.onUsage(usage);
    }
    return;
  }

  if (type === 'tool_call' || type === 'tool_start' || type === 'tool_result' || type === 'tool_end') {
    const rawTool = event.tool ?? event.name ?? event.toolName ?? data?.tool ?? data?.name;
    const toolName = rawTool === undefined || rawTool === null ? '' : String(rawTool).trim();
    const input = event.input ?? event.arguments ?? data?.input ?? data?.arguments;
    const exitCode = readDshExitCode(event, data);
    const failed =
      (exitCode !== undefined && exitCode !== 0) ||
      event.error === true || data?.error === true ||
      event.status === 'error' || event.status === 'failed' ||
      event.isError === true ||
      data?.status === 'error' ||
      data?.isError === true;
    const isResult = type === 'tool_result' || type === 'tool_end';
    const callId = event.toolCallId ?? event.tool_call_id ?? event.tool_use_id ?? event.callId ?? event.call_id
      ?? data?.toolCallId ?? data?.tool_call_id ?? data?.tool_use_id ?? data?.call_id ?? data?.id ?? event.id;
    const identity = typeof callId === 'string' || typeof callId === 'number' ? { id: String(callId) } : undefined;

    if (!isResult) {
      const action = summarizeToolAction(toolName || type, input);
      hooks.onToolEvent(
        action.label,
        action.detail,
        failed ? 'error' : 'running',
        identity ? { ...buildDshToolMeta(action), ...identity } : buildDshToolMeta(action),
      );
      return;
    }

    const result = event.result ?? event.output ?? data?.result ?? data?.output;
    const hint = typeof result === 'string' && (failed || /^\[stderr\]/m.test(result)) ? shellDiagnostic(result) : undefined;
    const snippet = hint || summarizeToolResultSnippet(result);
    if (failed) {
      const error = JSON.stringify([event.error ?? data?.error, result]);
      if (/FS_SANDBOX_DENIED|file access denied under (?:read-only|workspace-write) mode|approval (?:was )?(?:denied|rejected)|sandbox (?:access )?(?:denied|blocked)|no approval channel|grantWrite|SetNamedSecurityInfoW|Win32 (?:error )?5\b|requires approval|permission denied|permission_denied|not allowed in read-only/i.test(error)) {
        state.failureKind = 'approval_blocked';
        state.errorText = snippet || 'DSH permission policy blocked a tool';
        state.deniedActions = [...(state.deniedActions ?? []), ...[toolName, snippet].filter(Boolean)].slice(-20);
      }
    }
    const action = toolName ? summarizeToolAction(toolName, input) : null;
    const meta: ToolEventMeta = buildDshToolMeta(action, exitCode) ?? {};
    if (!failed && identity && event.nativeRead===true && /^(?:read|read_file|readfile|view_file)$/i.test(toolName)) {
      meta.workspaceRead={source:'native-read',operation:'read',status:'completed',summary:'DeepSeek 返回了工作区文件读取结果。'};
    }
    hooks.onToolEvent(
      action ? action.label : '工具完成',
      snippet || (action ? action.detail : ''),
      failed ? 'error' : 'done',
      identity ? { ...meta, ...identity } : meta,
    );
    return;
  }

  if (type === 'final') {
    reportEngineRouting(hooks.onRouting, event, data);
    const sid = typeof event.sessionId === 'string' ? event.sessionId : null;
    if (sid && sid !== state.engineSessionId) {
      state.engineSessionId = sid;
      store.setEngineSession(jobId, sid);
      hooks.onSessionBound(sid);
    }
    const raw = event.text ?? event.final ?? data?.final ?? data?.text;
    const finalText = typeof raw === 'string' ? raw : raw ? JSON.stringify(raw) : '';
    if (finalText) {
      state.finalText = finalText;
      if (!state.streamedText.trim()) {
        hooks.onTextReplace(finalText);
      }
    }
    return;
  }

  if (type === 'error') {
    const rawErr = event.message ?? event.error ?? data?.message ?? 'DSH error';
    const msg = typeof rawErr === 'string' ? rawErr : JSON.stringify(rawErr);
    state.errorText = msg;
    const rl = detectRateLimit(msg);
    if (rl) {
      state.rateLimited = true;
      state.rateLimitReason = rl;
    }
  }
}

export function parseDshStderrLine(line: string, state: RunnerState): void {
  const rl = detectRateLimit(line);
  if (rl) {
    state.rateLimited = true;
    state.rateLimitReason = rl;
  }
}
