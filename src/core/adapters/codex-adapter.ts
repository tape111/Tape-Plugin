import { shellDiagnostic } from '../shell-diagnostics';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { CodexEngineConfig, TokenUsage, ToolEventMeta } from '../../shared/types';
import { CODEX_IMAGE_GENERATION } from '../../shared/artifact-kind';
import { resolveCodexImageOutput } from '../codex-image-output';
import { findLatestCodexExe } from '../detect';
import type { JobStore } from '../job-store';
import { reportEngineRouting, type BaseJobPayload, type ReportedRouting, type RunnerState, type SpawnSpec } from '../runner';
import { compactToolPreview, shortToolPath, type ToolActionSummary } from './dsh-adapter';
import { detectRateLimit, isBenignCodexConfigWarning } from './rate-limit';
import { emitThinking, thinkingText } from './thinking';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Detects the Codex CLI failure raised when the desktop app still holds the
 * write lock of the thread we are trying to resume via `codex exec resume`.
 */
export function isCodexThreadLockConflict(text: string): boolean {
  const s = String(text ?? '');
  if (!s) return false;
  return /already has an active writer/i.test(s) || /thread-store conflict/i.test(s);
}

/** Non-benign stderr error lines emitted by the Codex CLI. */
function isCodexStderrErrorLine(text: string): boolean {
  const s = text.trim();
  if (!s) return false;
  return (
    /^\s*(?:\[[^\]]*\]\s*)?(?:error|fatal)\b/i.test(s) ||
    /\[(?:error|fatal)\]/i.test(s) ||
    /(?:^|\s)(?:ERROR|FATAL)\b/.test(s)
  );
}

/** Records a real error while keeping a thread lock conflict authoritative. */
function recordCodexError(state: RunnerState, text: string): void {
  if (!text) return;
  if (!state.errorText || isCodexThreadLockConflict(text) || !isCodexThreadLockConflict(state.errorText)) {
    state.errorText = text;
  }
}

export interface CodexJobPayload extends BaseJobPayload {
  prompt: string;
  sandbox?: 'read-only' | 'workspace-write' | 'danger-full-access';
  /** Per-turn network override for the workspace-write sandbox. */
  allowNetworkAccess?: boolean;
  model?: string;
  reasoningEffort?: '' | 'low' | 'medium' | 'high' | 'xhigh';
  imagePaths?: string[];
}

/**
 * Resolves whether this Codex turn may reach the network. Network is only
 * possible inside the workspace-write sandbox; a per-turn value wins over the
 * engine-wide default so a single turn can opt in or out without changing the
 * saved configuration.
 */
export function resolveCodexNetworkAccess(
  config: CodexEngineConfig,
  payload: Pick<CodexJobPayload, 'sandbox' | 'allowNetworkAccess'>,
): boolean {
  const sandbox = payload.sandbox ?? config.defaultSandbox;
  if (sandbox === 'danger-full-access') return true;
  if (sandbox !== 'workspace-write') return false;
  if (payload.allowNetworkAccess !== undefined) return payload.allowNetworkAccess === true;
  return config.allowNetworkAccess !== false;
}

export interface CodexEmitHooks {
  onRouting?: (routing: ReportedRouting) => void;
  onSessionBound: (threadId: string) => void;
  onTextReplace: (fullText: string, appendBlock?: boolean) => void;
  onThinkingDelta: (delta: string) => void;
  onToolEvent: (
    label: string,
    detail?: string,
    status?: 'running' | 'done' | 'error',
    meta?: ToolEventMeta,
  ) => void;
  onUsage: (usage: TokenUsage) => void;
}

export function resolveCodexExe(config: CodexEngineConfig): string {
  if (config.exePath && existsSync(config.exePath)) return config.exePath;
  if (config.autoDiscover) {
    const found = findLatestCodexExe();
    if (found) return found;
  }
  throw new Error(`Codex CLI (codex.exe) not found at: ${config.exePath || '(empty)'}`);
}

export function buildCodexSpawnSpec(
  config: CodexEngineConfig,
  payload: CodexJobPayload,
  jobsDir: string,
  jobId: string,
): SpawnSpec {
  const exe = resolveCodexExe(config);
  const outFile = resolve(jobsDir, jobId, 'codex-last.txt');
  const model = payload.model || config.defaultModel;
  const sandbox = payload.sandbox ?? config.defaultSandbox;
  const threadId = config.connectionMode === 'local' ? null : payload.engineSessionId;
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;

  // These options belong to `exec` and must precede its `resume` subcommand.
  const args = ['exec', '--sandbox', sandbox, '-C', payload.cwd];
  if (config.connectionMode === 'local') args.push('--ephemeral');
  const reasoningEffort =
    payload.reasoningEffort !== undefined
      ? payload.reasoningEffort
      : (config.defaultReasoningEffort ?? '');
  if (reasoningEffort) {
    args.push('-c', `model_reasoning_effort="${reasoningEffort}"`);
  }
  // Codex's workspace-write sandbox blocks outbound network by default, which
  // breaks SSH / git / API calls. Re-enable it unless this turn (or the saved
  // engine default) explicitly disables it.
  if (sandbox === 'workspace-write') {
    args.push('-c', `sandbox_workspace_write.network_access=${resolveCodexNetworkAccess(config, payload)}`);
  }
  if (threadId) args.push('resume');
  args.push('--json', '--skip-git-repo-check', '-o', outFile);
  if (model) args.push('-m', model);
  if (Array.isArray(payload.imagePaths)) {
    for (const imgPath of payload.imagePaths) {
      if (typeof imgPath === 'string' && imgPath.trim() && existsSync(imgPath.trim())) {
        args.push('--image', imgPath.trim());
      }
    }
  }
  if (threadId) args.push(threadId, '-');

  return {
    command: exe,
    args,
    cwd: payload.cwd,
    env,
    stdin: payload.prompt,
    outFile,
  };
}

function maybeThreadId(event: Record<string, unknown>): string | null {
  const candidates = [
    event.thread_id,
    event.threadId,
    event.session_id,
    event.sessionId,
    (event.thread as Record<string, unknown> | undefined)?.id,
    (event.session as Record<string, unknown> | undefined)?.id,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && UUID_RE.test(c)) return c;
  }
  return null;
}

function mapCodexUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const u = raw as Record<string, unknown>;
  const inputTokens = typeof u.input_tokens === 'number' ? u.input_tokens : undefined;
  const outputTokens = typeof u.output_tokens === 'number' ? u.output_tokens : undefined;
  const cachedInputTokens = typeof u.cached_input_tokens === 'number' ? u.cached_input_tokens : undefined;
  const thinkingTokens = typeof u.reasoning_output_tokens === 'number' ? u.reasoning_output_tokens : undefined;
  if (inputTokens === undefined && outputTokens === undefined) return undefined;
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    thinkingTokens,
    totalTokens: (inputTokens ?? 0) + (outputTokens ?? 0),
  };
}

function asCodexRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function describeCodexFileChanges(item: Record<string, unknown>): {
  detail: string;
  filePaths?: string[];
} {
  const changes = Array.isArray(item.changes) ? item.changes : [];
  const parts: string[] = [];
  const rawPaths: string[] = [];
  const seenPaths = new Set<string>();
  const addPath = (value: unknown): void => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (!trimmed || seenPaths.has(trimmed)) return;
    seenPaths.add(trimmed);
    rawPaths.push(trimmed);
  };
  for (let index = 0; index < changes.length; index += 1) {
    const change = changes[index];
    const record = asCodexRecord(change);
    if (!record) {
      const raw = String(change ?? '').trim();
      addPath(raw);
      if (index >= 3) continue;
      const path = shortToolPath(raw);
      if (path) parts.push(path);
      continue;
    }
    const rawPath = record.path ?? record.file ?? record.filename ?? record.file_path ?? record.filePath;
    addPath(rawPath);
    if (index >= 3) continue;
    const path = shortToolPath(typeof rawPath === 'string' ? rawPath : '');
    const kindRaw = String(record.kind ?? record.type ?? '').toLowerCase();
    const kind =
      kindRaw === 'add' || kindRaw === 'create' || kindRaw === 'created'
        ? '新增'
        : kindRaw === 'delete' || kindRaw === 'remove' || kindRaw === 'deleted'
          ? '删除'
          : kindRaw === 'update' || kindRaw === 'modify' || kindRaw === 'edit' || kindRaw === 'updated'
            ? '更新'
            : kindRaw;
    if (path) {
      if (kind && kindRaw && kind !== kindRaw) parts.push(`${kind} ${path} (${kindRaw})`);
      else parts.push(kind ? `${kind} ${path}` : path);
    }
  }
  if (parts.length === 0) {
    const fallbackPath = item.path ?? item.file_path ?? item.filePath ?? item.filename;
    addPath(fallbackPath);
    const path = shortToolPath(typeof fallbackPath === 'string' ? fallbackPath : '');
    if (path) parts.push(path);
  }
  return {
    detail: parts.join('，').slice(0, 140),
    ...(rawPaths.length > 0 ? { filePaths: rawPaths } : {}),
  };
}

function summarizeCodexToolItem(
  itemType: string,
  item: Record<string, unknown>,
  phase: 'started' | 'completed',
): ToolActionSummary {
  if (itemType === 'command_execution') {
    const command =
      typeof item.command === 'string' ? item.command : typeof item.cmd === 'string' ? item.cmd : '';
    let detail = command.slice(0, 140);
    if (phase === 'completed') {
      const exitCode =
        typeof item.exit_code === 'number'
          ? item.exit_code
          : typeof item.exitCode === 'number'
            ? item.exitCode
            : undefined;
      const output = String(item.aggregated_output ?? item.aggregatedOutput ?? item.error ?? '');
      if (exitCode !== undefined) {
        const hint = exitCode !== 0 && shellDiagnostic(output);
        const suffix = ` (exit ${exitCode})${hint ? ' · ' + hint : ''}`;
        detail = detail
          ? `${detail.slice(0, Math.max(0, 140 - suffix.length))}${suffix}`
          : suffix.trim();
      }
    }
    return { label: '执行命令', detail, isCommand: true };
  }
  if (itemType === 'file_change') {
    const change = describeCodexFileChanges(item);
    return {
      label: '修改文件',
      detail: change.detail,
      ...(change.filePaths ? { filePaths: change.filePaths } : {}),
    };
  }
  if (itemType === 'mcp_tool_call' || itemType === 'tool_call') {
    return {
      label: String(item.tool ?? item.name ?? itemType),
      detail: compactToolPreview(item.arguments ?? item.input, 140),
    };
  }
  if (itemType === 'web_search') {
    return { label: '网页搜索', detail: String(item.query ?? '').slice(0, 120) };
  }
  const detail =
    typeof item.command === 'string'
      ? item.command.slice(0, 140)
      : typeof item.name === 'string'
        ? item.name.slice(0, 140)
        : compactToolPreview(item.arguments ?? item.input ?? item.text, 140);
  return { label: itemType, detail };
}

function codexToolStatus(
  item: Record<string, unknown>,
  phase: 'started' | 'completed',
): 'running' | 'done' | 'error' {
  if (phase === 'started') return 'running';
  const status = String(item.status ?? '').toLowerCase();
  if (status === 'failed' || status === 'error') return 'error';
  if ((codexExitCode(item) ?? 0) !== 0) return 'error';
  return 'done';
}

function codexExitCode(item: Record<string, unknown>): number | undefined {
  const value =
    typeof item.exit_code === 'number'
      ? item.exit_code
      : typeof item.exitCode === 'number'
        ? item.exitCode
        : undefined;
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : undefined;
}

function codexToolMeta(
  summary: ToolActionSummary,
  id: unknown,
  exitCode?: number,
): ToolEventMeta | undefined {
  const meta: ToolEventMeta = {};
  if (typeof id === 'string' && id) meta.id = id;
  if (summary.filePaths && summary.filePaths.length > 0) meta.filePaths = summary.filePaths;
  if (summary.isCommand) meta.isCommand = true;
  if (typeof exitCode === 'number') meta.exitCode = exitCode;
  return Object.keys(meta).length > 0 ? meta : undefined;
}

export function parseCodexJsonEvent(
  event: Record<string, unknown>,
  jobId: string,
  state: RunnerState,
  store: JobStore,
  hooks: CodexEmitHooks,
  codexHome?: string,
): void {
  const threadId = maybeThreadId(event);
  if (threadId && threadId !== state.engineSessionId) {
    state.engineSessionId = threadId;
    store.setEngineSession(jobId, threadId);
    hooks.onSessionBound(threadId);
  }

  const type = String(event.type ?? '');
  const reasoningItem = asCodexRecord(event.item);
  const reasoningType = /reasoning|thinking/.test(type);
  const isReasoningItem = /^(?:reasoning|thinking)(?:_|$)/.test(String(reasoningItem?.type ?? ''));
  if (reasoningType || isReasoningItem || type === 'turn.completed') {
    const explicitDelta = thinkingText(event.reasoning_delta, event.thinking_delta, reasoningItem?.reasoning_delta);
    const completed = /completed|done/.test(type);
    const delta = explicitDelta || thinkingText(
      event.delta, reasoningItem?.delta,
      !completed ? reasoningItem?.reasoning_content : undefined,
    );
    const text = delta || thinkingText(
      reasoningItem?.text, reasoningItem?.summary, reasoningItem?.content, reasoningItem?.reasoning_content,
      event.reasoning_content, event.reasoning, event.thinking,
      reasoningType ? event : undefined,
    );
    emitThinking(
      state, hooks.onThinkingDelta, text, reasoningItem?.id ?? event.item_id ?? event.itemId,
      !delta && (completed || isReasoningItem),
    );
  } else if (event.reasoning_delta !== undefined || event.reasoning_content !== undefined) {
    emitThinking(state, hooks.onThinkingDelta, thinkingText(event.reasoning_delta, event.reasoning_content), event.item_id);
  }

  if (type === 'turn.started' || type === 'turn.completed' || type === 'turn.failed') {
    reportEngineRouting(hooks.onRouting, event, event.turn);
  }

  if (type === 'item.completed' && event.item && typeof event.item === 'object') {
    const item = event.item as Record<string, unknown>;
    const itemType = String(item.type ?? '');

    if (['agent_message', 'assistant_message', 'message'].includes(itemType) && typeof item.text === 'string') {
      reportEngineRouting(hooks.onRouting, item);
      state.finalText = item.text;
      state.streamedText = item.text;
      hooks.onTextReplace(item.text, true);
    } else if (itemType === 'error') {
      const msg = String(item.message ?? '');
      if (!isBenignCodexConfigWarning(msg, false) && msg) {
        recordCodexError(state, msg);
        const rl = detectRateLimit(msg);
        if (rl) {
          state.rateLimited = true;
          state.rateLimitReason = rl;
        }
      }
    } else if (itemType && !isReasoningItem) {
      const summary = summarizeCodexToolItem(itemType, item, 'completed');
      let status = codexToolStatus(item, 'completed');
      if (itemType === CODEX_IMAGE_GENERATION) {
        // A completed notification can also report an unsuccessful generation.
        if (item.status && item.status !== 'completed') status = 'error';
        if (status === 'done') {
          const path = resolveCodexImageOutput(state.engineSessionId, item.id, item.savedPath ?? item.saved_path, codexHome);
          if (path) summary.filePaths = [path];
        }
      }
      const output = String(item.aggregated_output ?? item.aggregatedOutput ?? item.error ?? '');
      if (
        (itemType === 'command_execution' || itemType === 'file_change') &&
        status === 'error' && item.approvalHandledInTurn !== true &&
        /read-only (?:file system|sandbox)|sandbox (?:access )?(?:denied|blocked)|approval (?:was )?(?:denied|rejected)/i.test(output)
      ) {
        const action = typeof item.command === 'string' ? item.command : (summary.filePaths ?? []).join(', ');
        state.failureKind = 'approval_blocked';
        state.errorText = output.trim();
        state.deniedActions = [...(state.deniedActions ?? []), action || output].slice(-20);
      }
      hooks.onToolEvent(
        summary.label,
        summary.detail,
        status,
        codexToolMeta(summary, item.id, itemType === 'command_execution' ? codexExitCode(item) : undefined),
      );
    }

    const usage = mapCodexUsage(event.usage ?? item.usage);
    if (usage) {
      state.usage = usage;
      hooks.onUsage(usage);
    }
    return;
  }

  if ((type === 'item.started' || type === 'item.updated') && event.item && typeof event.item === 'object') {
    const item = event.item as Record<string, unknown>;
    const itemType = String(item.type ?? '');
    if (itemType && !isReasoningItem && !['agent_message', 'assistant_message', 'message', 'error'].includes(itemType)) {
      const summary = summarizeCodexToolItem(itemType, item, 'started');
      hooks.onToolEvent(
        summary.label,
        summary.detail,
        codexToolStatus(item, 'started'),
        codexToolMeta(summary, item.id, itemType === 'command_execution' ? codexExitCode(item) : undefined),
      );
    }
    return;
  }

  if (type === 'agent_message' && typeof event.text === 'string') {
    state.finalText = event.text;
    state.streamedText = event.text;
    hooks.onTextReplace(event.text, true);
    return;
  }

  if (type === 'turn.completed') {
    const usage = mapCodexUsage(event.usage);
    if (usage) {
      state.usage = usage;
      hooks.onUsage(usage);
    }
    return;
  }

  if (type === 'error' || type === 'turn.failed') {
    const rawErr = event.message ?? (event.error as Record<string, unknown> | undefined)?.message ?? event.error;
    const msg = typeof rawErr === 'string' ? rawErr : JSON.stringify(rawErr ?? 'codex error');
    if (type === 'turn.failed' || !isBenignCodexConfigWarning(msg, false)) {
      recordCodexError(state, msg || 'Codex turn failed');
      const rl = detectRateLimit(msg);
      if (rl) {
        state.rateLimited = true;
        state.rateLimitReason = rl;
      }
    }
  }
}

export function parseCodexStderrLine(
  line: string,
  jobId: string,
  state: RunnerState,
  store: JobStore,
  hooks: Pick<CodexEmitHooks, 'onSessionBound'>,
): void {
  const raw = String(line ?? '');
  const match = raw.match(/session id:\s*([0-9a-f-]{36})/i);
  if (match && UUID_RE.test(match[1]) && match[1] !== state.engineSessionId) {
    state.engineSessionId = match[1];
    store.setEngineSession(jobId, match[1]);
    hooks.onSessionBound(match[1]);
  }
  const text = raw.trim();
  if (isBenignCodexConfigWarning(text)) return;
  if (text && (isCodexThreadLockConflict(text) || isCodexStderrErrorLine(text))) {
    // Keep a lock conflict as the authoritative root cause even if the CLI
    // prints follow-up noise after it; otherwise surface the latest real error.
    recordCodexError(state, text);
  }
  const rl = detectRateLimit(raw);
  if (rl) {
    state.rateLimited = true;
    state.rateLimitReason = rl;
  }
}

export function finalizeCodexOutput(state: RunnerState, outFile?: string): { finalText?: string } {
  try {
    if (outFile && existsSync(outFile)) {
      const text = readFileSync(outFile, 'utf8').trim();
      if (text) return { finalText: text };
    }
  } catch {
    // fallback to streamed text
  }
  return { finalText: state.finalText ?? state.streamedText ?? '' };
}
