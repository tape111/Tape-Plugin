import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { engineProfilePath } from '../engine-profile';
import type { AntiEngineConfig, ModelOption, QuotaLine, TokenUsage, ToolEventMeta } from '../../shared/types';
import { reportEngineRouting, type BaseJobPayload, type ReportedRouting, type RunnerState, type SpawnSpec } from '../runner';
import type { JobStore } from '../job-store';
import { summarizeToolAction } from './dsh-adapter';
import { detectRateLimit } from './rate-limit';
import { emitThinking, thinkingRecord, thinkingText } from './thinking';

export interface AntiJobPayload extends BaseJobPayload {
  imagePaths?: string[];
  prompt: string;
  mode?: 'accept-edits' | 'auto' | 'plan';
  effort?: '' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  model?: string;
  /** Per-turn sandbox override; undefined keeps the configured default. */
  sandbox?: boolean;
}

/**
 * Antigravity exposes reasoning effort either as a dedicated `--effort` flag or
 * baked into a model variant id (e.g. `gemini-3-pro-high`). Passing both makes
 * `agy.exe` fail with `--model ... conflicts with --effort=...`, so a model that
 * already carries an effort suffix must never be combined with `--effort`.
 */
export const ANTI_MODEL_EFFORT_SUFFIX_RE = /-(minimal|low|medium|high|xhigh|max)$/i;

export function isAgyExecutable(path: string): boolean {
  return /(?:^|[\\/])agy(?:\.exe)?$/i.test(path);
}

/** ACP uses USERPROFILE/.gemini even when GEMINI_CLI_HOME is set. Keep the
 * ordinary OS login backend, but route both ACP and its worker to a Tape root.
 * --app-data-dir is a relative subdirectory, not an absolute path on Windows. */
export function buildAntiAcpArgs(config: Pick<AntiEngineConfig, 'connectionMode'>, dataDir: string): string[] {
  const args = ['acp', '--sandbox'];
  if (config.connectionMode === 'local') {
    const root = join(engineProfilePath(dataDir, 'anti'), 'local-runtime', '.gemini');
    mkdirSync(root, { recursive: true });
    args.push('--process-per-session', '--gemini-dir', root, '--disable-telemetry');
  }
  return args;
}

export function supportsIsolatedAgy(version: string): boolean {
  const match = /^(?:agy\s+)?v?1\.(\d+)\.(\d+)(?:\s|$)/i.exec(version.trim());
  return !!match && (Number(match[1]) > 5 || (Number(match[1]) === 5 && Number(match[2]) >= 16));
}

const verifiedAgy = new Map<string, number>();

export function requireIsolatedAgy(path: string, env: NodeJS.ProcessEnv): void {
  if (!isAgyExecutable(path)) return;
  const modified = statSync(path).mtimeMs;
  if (verifiedAgy.get(path) === modified) return;
  const version = spawnSync(path, ['--version'], { env, cwd: env.HOME, windowsHide: true, encoding: 'utf8', timeout: 5000 });
  if (version.status !== 0 || !supportsIsolatedAgy(version.stdout || '')) {
    throw new Error('Tape 的独立登录需要 Antigravity CLI 1.5.16 或更新的 1.x 版本。');
  }
  verifiedAgy.set(path, modified);
}

/**
 * Resolves a model + effort pair for `agy.exe` so the two can never conflict.
 *
 * When the model id ends in an effort suffix and an effort is requested we try
 * to switch to the matching variant only if the caller supplied a known model
 * list that actually contains it. Otherwise the model id is kept verbatim and
 * the separate effort is dropped, guaranteeing `--model <variant>` and
 * `--effort <level>` are never emitted together.
 */
export function resolveAntiModelAndEffort(
  model: string | undefined,
  effort: AntiJobPayload['effort'] | undefined,
  availableModels?: ReadonlyArray<{ id: string; label?: string }>,
): { model?: string; effort?: AntiJobPayload['effort'] } {
  if (!model) return { model, effort };
  const match = ANTI_MODEL_EFFORT_SUFFIX_RE.exec(model);
  if (!match) return { model, effort };
  if (!effort) return { model, effort: undefined };

  const variant = `${model.slice(0, match.index)}-${effort}`;
  const known = Array.isArray(availableModels) ? availableModels : [];
  const variantExists =
    known.length > 0 && known.some((candidate) => candidate?.id === variant);
  if (variantExists) return { model: variant, effort: undefined };
  return { model, effort: undefined };
}

export interface AntiEmitHooks {
  onRouting?: (routing: ReportedRouting) => void;
  onSessionBound: (engineSessionId: string) => void;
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

export function buildAntiSpawnSpec(config: AntiEngineConfig, payload: AntiJobPayload): SpawnSpec {
  if (!config.exePath || !existsSync(config.exePath)) {
    throw new Error(`Antigravity CLI (agy.exe) not found at: ${config.exePath || '(empty)'}`);
  }
  // .cmd/.bat wrappers are executed through cmd.exe, which treats newlines as
  // command separators. Flatten multi-line prompts for those transports; real
  // agy.exe runs receive the structured prompt unchanged.
  const prompt = /\.(cmd|bat)$/i.test(config.exePath)
    ? payload.prompt.replace(/\r?\n/g, ' ')
    : payload.prompt;
  const args: string[] = ['-p', prompt, '--output-format', 'stream-json'];
  if (payload.engineSessionId) {
    args.push('--resume', payload.engineSessionId);
  }
  const requestedModel = payload.model || config.defaultModel;
  const requestedEffort = payload.effort ?? config.defaultEffort;
  const resolved = resolveAntiModelAndEffort(requestedModel, requestedEffort);
  if (resolved.model) args.push('--model', resolved.model);
  // Belt and braces: a suffixed model variant must never be paired with
  // `--effort`, even if resolveAntiModelAndEffort is bypassed in the future.
  const effortConflictsWithModel = Boolean(
    resolved.model && ANTI_MODEL_EFFORT_SUFFIX_RE.test(resolved.model),
  );
  if (resolved.effort && !effortConflictsWithModel) args.push('--effort', resolved.effort);
  const mode = payload.mode || config.defaultMode;
  // `agy.exe` silently downgrades `--mode auto` to `request-review` for some
  // accounts (it logs "warning: --mode auto is not available for this account").
  // The CLI's documented headless equivalent of auto-accept is this flag; using
  // it avoids a silent approval block that would otherwise finish with no text.
  if (mode === 'auto') args.push('--dangerously-skip-permissions');
  else if (mode) args.push('--mode', mode);
  if (payload.sandbox ?? config.sandbox) args.push('--sandbox');

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;

  return {
    command: config.exePath,
    args,
    cwd: payload.cwd,
    env,
  };
}

function mapAntiUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const u = raw as Record<string, unknown>;
  const inputTokens = typeof u.input_tokens === 'number' ? u.input_tokens : undefined;
  const outputTokens = typeof u.output_tokens === 'number' ? u.output_tokens : undefined;
  const cachedInputTokens = typeof u.cache_read_tokens === 'number' ? u.cache_read_tokens : undefined;
  const thinkingTokens = typeof u.thinking_tokens === 'number' ? u.thinking_tokens : undefined;
  const totalTokens = typeof u.total_tokens === 'number' ? u.total_tokens : undefined;
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) return undefined;
  return { inputTokens, outputTokens, cachedInputTokens, thinkingTokens, totalTokens };
}

function normalizeAntiToolName(rawToolName: string, stepType: string): string {
  const haystack = `${rawToolName} ${stepType}`.toLowerCase();
  if (/web[_ ]?search|websearch|browser|fetch|url/.test(haystack)) return 'web_search';
  if (/grep|search|glob|find|query/.test(haystack)) return 'grep';
  if (/read|view|open|cat\b/.test(haystack)) return 'read';
  if (/write|create|save|new_file/.test(haystack)) return 'write';
  if (/edit|replace|patch|modify|update|change/.test(haystack)) return 'edit';
  if (/bash|shell|command|exec|terminal|run/.test(haystack)) return 'bash';
  return rawToolName || stepType;
}

function inferAntiToolFromInput(input: unknown): string {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return '';
  const record = input as Record<string, unknown>;
  if (typeof record.command === 'string' || typeof record.cmd === 'string') return 'bash';
  if (
    typeof record.pattern === 'string' ||
    typeof record.query === 'string' ||
    typeof record.glob === 'string'
  ) {
    return 'grep';
  }
  if (typeof record.content === 'string') return 'write';
  if (typeof record.old_string === 'string' || typeof record.new_string === 'string') return 'edit';
  if (
    typeof record.file_path === 'string' ||
    typeof record.filePath === 'string' ||
    typeof record.path === 'string'
  ) {
    return 'read';
  }
  return '';
}

function mapAntiStepStatus(stepState: string): 'running' | 'done' | 'error' {
  const normalized = stepState.toUpperCase();
  if (normalized === 'DONE' || normalized === 'COMPLETED' || normalized === 'SUCCESS') return 'done';
  if (normalized === 'ERROR' || normalized === 'FAILED' || normalized === 'FAILURE') return 'error';
  return 'running';
}

function asAntiRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

const ANTI_FILE_PATH_KEYS = [
  'file_path',
  'filePath',
  'path',
  'target_file',
  'targetFile',
  'filename',
  'file',
  'files',
  'paths',
] as const;

/**
 * Collects raw (never shortened) file paths from a tool payload. Only the
 * well-known path keys are inspected so command text or search patterns are
 * never mistaken for files.
 */
function collectAntiFilePaths(
  source: unknown,
  out: string[],
  seen: Set<string>,
  depth = 0,
): void {
  if (depth > 2 || source === null || source === undefined) return;
  if (Array.isArray(source)) {
    for (const item of source) {
      if (typeof item === 'string') {
        const trimmed = item.trim();
        if (trimmed && !seen.has(trimmed)) {
          seen.add(trimmed);
          out.push(trimmed);
        }
      } else {
        collectAntiFilePaths(item, out, seen, depth + 1);
      }
    }
    return;
  }
  const record = asAntiRecord(source);
  if (!record) return;
  for (const key of ANTI_FILE_PATH_KEYS) {
    const value = record[key];
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item !== 'string') continue;
        const trimmed = item.trim();
        if (trimmed && !seen.has(trimmed)) {
          seen.add(trimmed);
          out.push(trimmed);
        }
      }
    }
  }
  if (record.parameters !== undefined) {
    collectAntiFilePaths(record.parameters, out, seen, depth + 1);
  }
}

function describeDeniedAction(item: unknown): string {
  if (typeof item === 'string') return item.trim();
  const record = asAntiRecord(item);
  if (!record) return String(item ?? '').trim();
  const details = new Set<string>();
  for (const key of [
    'tool_name',
    'toolName',
    'name',
    'action',
    'tool',
    'command',
    'cmd',
    'path',
    'file_path',
    'filePath',
    'operation',
  ]) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) details.add(value.trim());
  }
  if (details.size > 0) return [...details].join(' · ');
  try {
    return JSON.stringify(record).slice(0, 180);
  } catch {
    return '未知操作';
  }
}

export function parseAntiJsonEvent(
  event: Record<string, unknown>,
  jobId: string,
  state: RunnerState,
  store: JobStore,
  hooks: AntiEmitHooks,
): void {
  const kind = String(event.event ?? event.type ?? '');

  const convId =
    (typeof event.conversation_id === 'string' && event.conversation_id) ||
    (typeof (event.step_update as Record<string, unknown> | undefined)?.conversation_id === 'string' &&
      String((event.step_update as Record<string, unknown>).conversation_id)) ||
    (typeof (event.result as Record<string, unknown> | undefined)?.conversation_id === 'string' &&
      String((event.result as Record<string, unknown>).conversation_id)) ||
    null;

  if (convId && convId !== state.engineSessionId) {
    state.engineSessionId = convId;
    store.setEngineSession(jobId, convId);
    hooks.onSessionBound(convId);
  }

  if (kind === 'step_update') {
    const su = thinkingRecord(event.step_update) ?? event;
    const stepType = String(su.step_type ?? su.stepType ?? '').toLowerCase();
    const stepState = String(su.state ?? '');
    if (stepType === 'agent_response' || stepType === 'assistant_message' || stepType === 'response') {
      reportEngineRouting(hooks.onRouting, su, event);
    }

    const reasoningStep = /thought|thinking|reason/.test(stepType);
    const block = su.thought ?? su.thinking ?? su.reasoning ?? su.reasoning_content;
    const reasoning = thinkingRecord(block);
    const delta = thinkingText(
      su.thinking_delta, su.reasoning_delta, reasoning?.text_delta, reasoning?.thinking_delta,
      reasoningStep ? su.text_delta : undefined,
    );
    const snapshot = thinkingText(block, reasoningStep ? su.summary : undefined, reasoningStep ? su.content : undefined);
    emitThinking(state, hooks.onThinkingDelta, delta || snapshot, su.step_id ?? su.id, !delta);
    if (!reasoningStep && typeof su.text_delta === 'string' && su.text_delta &&
      (stepType === 'agent_response' || stepType === 'assistant_message' || !stepType)) {
      state.streamedText += su.text_delta;
      hooks.onTextDelta(su.text_delta);
    }

    const rawToolName = String(su.tool_name ?? su.name ?? '');
    const isResponseStep =
      stepType === 'user_input' ||
      stepType === 'agent_response' ||
      stepType === 'assistant_message' ||
      stepType === 'response' ||
      reasoningStep || Boolean(!stepType && (delta || snapshot));

    if (!isResponseStep && (stepType !== '' || rawToolName !== '')) {
      let toolName = normalizeAntiToolName(rawToolName, stepType);
      const toolInfo = asAntiRecord(su.tool_info);
      const toolParameters = toolInfo ? toolInfo.parameters : undefined;
      const rawInput = su.args ?? su.input ?? toolParameters ?? su.command ?? su.file_path;
      if (['tool_call', 'tool_use', 'tool', 'step', 'mcp_tool_call'].includes(toolName.toLowerCase())) {
        const inferred = inferAntiToolFromInput(rawInput);
        if (inferred) toolName = inferred;
      }
      const inputValue = rawInput !== undefined ? rawInput : typeof su.summary === 'string' ? su.summary : undefined;
      const action = summarizeToolAction(toolName, inputValue);
      const fallbackDetail = typeof su.summary === 'string' ? su.summary.slice(0, 140) : '';
      const metaFilePaths: string[] = [];
      const seenPaths = new Set<string>();
      for (const source of [toolParameters, su.args, su.input]) {
        collectAntiFilePaths(source, metaFilePaths, seenPaths);
      }
      if (typeof su.file_path === 'string') {
        const trimmed = su.file_path.trim();
        if (trimmed && !seenPaths.has(trimmed)) {
          seenPaths.add(trimmed);
          metaFilePaths.push(trimmed);
        }
      }
      if (rawInput !== undefined) {
        for (const filePath of action.filePaths ?? []) {
          const trimmed = filePath.trim();
          if (trimmed && !seenPaths.has(trimmed)) {
            seenPaths.add(trimmed);
            metaFilePaths.push(trimmed);
          }
        }
      }
      const meta: ToolEventMeta = {};
      const stepId = su.step_id ?? su.id ?? su.step_index;
      if (typeof stepId === 'string' || typeof stepId === 'number') meta.id = String(stepId);
      if (metaFilePaths.length > 0) meta.filePaths = metaFilePaths;
      if (action.isCommand) meta.isCommand = true;
      hooks.onToolEvent(
        action.label,
        action.detail || fallbackDetail,
        mapAntiStepStatus(stepState),
        Object.keys(meta).length > 0 ? meta : undefined,
      );
    }

    const usage = mapAntiUsage(su.usage);
    if (usage) {
      state.usage = usage;
      hooks.onUsage(usage);
    }
    return;
  }

  if (kind === 'result' && event.result && typeof event.result === 'object') {
    const res = event.result as Record<string, unknown>;
    emitThinking(
      state, hooks.onThinkingDelta,
      thinkingText(res.thinking, res.thought, res.reasoning_content, res.reasoning),
      res.step_id, true,
    );
    reportEngineRouting(hooks.onRouting, res, event);
    const usage = mapAntiUsage(res.usage);
    if (usage) {
      state.usage = usage;
      hooks.onUsage(usage);
    }
    const status = String(res.status ?? '').toUpperCase();
    if (typeof res.response === 'string' && res.response.length > 0) {
      state.finalText = res.response;
      if (!state.streamedText.trim()) {
        hooks.onTextReplace(res.response);
      }
    }
    if ((status && status !== 'SUCCESS' && status !== 'OK') || (!status && res.error)) {
      recordAntiFailure(res, state, `Antigravity result status: ${status}`);
    }
    const deniedActions = res.denied_actions;
    if (Array.isArray(deniedActions) && deniedActions.length > 0) {
      const deniedNames = deniedActions
        .map((action) => describeDeniedAction(action))
        .filter((name) => name.length > 0);
      state.deniedActions = deniedNames;
      const deniedList =
        deniedNames.length > 0 ? deniedNames.join('、') : `${deniedActions.length} 个操作`;
      state.errorText = `Antigravity 拒绝了以下操作（自动审批未通过或被权限策略拦截）：${deniedList}。请在权限模式中允许这些操作后重试。`;
      state.failureKind = 'approval_blocked';
    }
    return;
  }

  if (kind === 'error' || (!kind && event.error)) {
    recordAntiFailure(event, state, 'Antigravity error');
  }
}

function recordAntiFailure(event: Record<string, unknown>, state: RunnerState, fallback: string): void {
  const value = event.error ?? event.message ?? fallback;
  const reason = typeof value === 'string' ? value : JSON.stringify(value);
  const metadata = {
    code: event.code ?? event.status,
    resetAt: event.resetAt ?? event.reset_at,
    retryAfter: event.retryAfter ?? event.retry_after,
  };
  const details = JSON.stringify(metadata);
  const diagnostic = details === '{}' ? reason : `${reason}\n${details}`;
  state.errorText = diagnostic;
  const limit = detectRateLimit(diagnostic);
  if (limit) {
    state.rateLimited = true;
    state.rateLimitReason = limit;
  }
}

/**
 * Parses `agy models` output. Real output is tab-separated `<id>\t<label>`;
 * progress lines such as `Fetching available models...` have no tab and are
 * ignored. Duplicate ids keep their first occurrence.
 */
export function parseAgyModelsOutput(stdout: string): ModelOption[] {
  const models: ModelOption[] = [];
  const seen = new Set<string>();
  for (const raw of String(stdout ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || !line.includes('\t')) continue;
    const parts = line.split('\t').map((part) => part.trim());
    const id = parts[0];
    const label = parts.slice(1).filter(Boolean).join(' ');
    if (!id || !label || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, label });
  }
  return models;
}

export function parseAgyUsageOutput(stdout: string): QuotaLine[] {
  const lines: QuotaLine[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const parts = trimmed.split('\t').map((p) => p.trim());
    if (parts.length >= 3) {
      lines.push({
        group: parts[0],
        window: parts[1],
        remaining: parts[2],
        resetAt: parts[3] || '',
      });
    }
  }
  return lines;
}

/**
 * Classifies Antigravity stderr. `agy.exe` exits 0 after silently blocking a
 * tool in headless mode, so an explicit approval/denial signal must be
 * recorded or the run would look like an empty successful answer.
 */
export function parseAntiStderrLine(line: string, state: RunnerState): void {
  const text = String(line ?? '').trim();
  if (!text) return;

  const rl = detectRateLimit(text);
  if (rl) {
    state.rateLimited = true;
    state.rateLimitReason = rl;
  }

  const approvalBlocked =
    /jetski:\s*no output produced/i.test(text) ||
    /permission/i.test(text) ||
    /auto[-_ ]?denied/i.test(text) ||
    /\bdenied\b/i.test(text);
  if (!approvalBlocked) return;

  state.failureKind = 'approval_blocked';
  const diagnostic = `Antigravity 无头模式操作被权限/审批拦截：${text}`;
  const existing = state.errorText?.trim();
  if (!existing) {
    state.errorText = diagnostic;
  } else if (!existing.includes(text)) {
    state.errorText = `${existing}\n${diagnostic}`;
  }
}
