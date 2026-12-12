import { AGENT_LABELS } from '../shared/agents';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type {
  AgentId,
  BlackboardArtifactPointer,
  BlackboardCheckpoint,
  BlackboardDecision,
  ChatMessage,
  ChatSession,
  CouncilEntry,
  LeadSubtask,
  MemoryCategory,
  MemorySuggestion,
  SessionBlackboard,
  ToolEventItem,
  WorkspaceMemoryEntry,
} from '../shared/types';
import { digest, newId, nowIso } from './fsjson';
import { isCleanDurableMemoryLine } from './workspace-memory';

export interface BlackboardDecisionPatch {
  goal?: string;
  addDecision?: string;
  removeDecisionId?: string;
  toggleDecisionId?: string;
}

export interface UpstreamSubtaskHandoff {
  id: string;
  title: string;
  agent: AgentId;
  status: string;
  summary: string;
  artifactPath?: string;
}

export interface BlackboardCapsuleOptions {
  session: ChatSession;
  mode: 'handoff' | 'council' | 'worker';
  maxChars?: number;
  upstreamSubtasks?: UpstreamSubtaskHandoff[];
}

export interface BlackboardCapsuleResult {
  text: string;
  includedPinnedDecisions: number;
  checkpointCount: number;
}

const MAX_MODIFIED_FILES = 40;
const MAX_CAPSULE_MODIFIED_FILES = 12;
const MAX_ARTIFACTS = 25;
const MAX_CAPSULE_ARTIFACTS = 5;
const MAX_BLOCKERS = 12;
const MAX_GOAL_CHARS = 1000;
const DEFAULT_CAPSULE_MAX_CHARS = 2400;
const DEFAULT_REFERENCE_MAX_CHARS = 1800;
const CHECKPOINT_MAX_CHARS = 900;



const BUILD_COMMAND_RE =
  /(?:npm(?:\.cmd)?(?:\s+run)?\s+(?:build|test|typecheck|type-check|lint)|pnpm(?:\s+run)?\s+[\w:@./-]+|yarn(?:\s+run)?\s+[\w:@./-]+|npx\s+[\w@./:-]+(?:\s+[\w@./:-]+)*|tsc(?:\s+--[\w-]+)*|vitest(?:\s+run)?|jest|pytest|node\s+--test(?:\s+[\w@./:-]+)*|cargo\s+(?:build|test|check)|go\s+(?:build|test)|dotnet\s+(?:build|test)|mvn\s+[\w:-]+|gradle\s+[\w:-]+)/i;

// Package-manager housekeeping is not a build/test/typecheck result.
const NON_BUILD_COMMAND_RE =
  /\b(?:npm(?:\.cmd)?|pnpm|yarn)\s+(?:install|i|add|remove|rm|uninstall|publish|init|create|link|unlink|prune|audit|outdated|why|pack|version|login|logout|ci)\b/i;

// A write/edit tool event is identified by its structured label only. Paths are
// always read from `ToolEventItem.filePaths`, never scraped out of prose.
const WRITE_TOOL_LABEL_RE =
  /写入文件|编辑文件|修改文件|创建文件|删除文件|重命名文件|apply_patch|\bstr_replace(?:_based_edit_tool|_editor)?\b|\breplace_file_content\b|\b(?:write|edit|patch|create_file|delete_file|multi_edit|insert|replace)(?:[_-]?(?:file|content|text))?\b/i;

const COMMAND_LABEL_RE = /执行命令|command/i;

// Ephemeral progress reports (status updates, one-off fixes, build/run output)
// are session state, not durable project memory. Reject the whole clause when it
// carries any of these markers so a passing test can never become a memory rule.
const EPHEMERAL_TASK_REPORT_RE =
  /本次|本轮|上一轮|上轮|刚刚|刚才|已完成|已修复|已落地|已构建|已验证|已提交|已更新|已新增|已修改|已删除|已改完|排查了|定位了|测试通过|全部通过|通过率|报错|闪退|重试|修复了|修好了|改好了|解决了|搞定了|完成了|处理了|重构了|移除了|\bWave\s*\d+|\bRound\s*\d+|\bPhase\s*\d+|\d+\s*\/\s*\d+\s*(?:通过|passed)|耗时|duration|subtask|job-|sess-|msg-/i;

const MAX_MEMORY_SUGGESTIONS = 1;
const MEMORY_SUGGESTION_MAX_CHARS = 120;
const MEMORY_SUGGESTION_BUILD_RESULT_RE =
  /\b\d+\s*\/\s*\d+\b|\b\d+\s+(?:errors?|warnings?|failures?|tests?|cases?)\s+(?:passed|failed|failing)\b|(?<![\w])\d+\s*(?:个)?\s*(?:错误|失败|警告)(?![\w])|(?:构建|编译|测试|类型检查)[^。；\n]{0,16}(?:通过|成功|失败|完成)/i;

// Suggestions are shorter than memory lines, so two path-like tokens are
// already a file list rather than a single concrete reference.
const MEMORY_SUGGESTION_PATH_TOKEN_RE =
  /(?:[A-Za-z]:[\\/][^\s，。；、）)]*|(?:^|[\s（(`"'=:：、，,;；])(?:\.{1,2}\/)?[\w@.~-]+(?:\/[\w@.~-]+)+|[\w@.~-]+\.(?:tsx?|jsx?|mjs|cjs|json|md|css|scss|less|html|vue|svelte|py|go|rs|java|kt|cs|cpp|c|h|yml|yaml|toml|sh|ps1|lock|txt|png|jpe?g|svg))\b/gi;

// A file-diff summary lists what changed in this turn; it has no reuse value
// unless it also contains an explicit durable rule/command/preference.
const FILE_DIFF_SUMMARY_RE =
  /(?:修改|更改|改动|更新|新增|删除|重命名|移动|创建|写入|编辑)(?:了|过)?\s*(?:文件|以下文件)?\s*[:：]?\s*[\w@./\\-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|css|scss|less|html|vue|svelte|py|go|rs|java|kt|cs|cpp|c|h|yml|yaml|toml|sh|ps1)\b/i;

// Memory suggestions are now limited to genuine, durable personal habits and
// explicit user preferences. These two detectors are the ONLY accepted signals;
// generic commands, shell caveats, "必须/不要" constraints, architecture notes
// and conventions must never produce a popup on their own.
const PERSONAL_HABIT_RE =
  /记住|帮我记住|以后都|以后一律|以后默认|以后请|之后都|每次都|我习惯|我的习惯|个人习惯|我偏好|我的偏好|我喜欢|始终保持|严格遵循|展示名必须|用户偏好|remember\s+that|my\s+preference|i\s+prefer|from\s+now\s+on|always\s+reply\s+in|always\s+respond\s+in/i;

const DURABLE_PREFERENCE_RE =
  /偏好|界面.*一律|统一显示|不要使用.*作为|不要用.*作为|回答.*用|回复.*用|沟通.*用|默认优先|优先使用|一律使用|统一使用|默认使用|默认显示/i;

// Questions and one-off task phrasing are requests about this turn, not a
// durable habit the user wants Tape to remember.
const MEMORY_QUESTION_RE = /[?？]\s*$|吗[?？]|是不是|能不能|可不可以|为什么/;
const MEMORY_ONE_OFF_TASK_RE = /帮我改|这次|今天|现在先|刚才|刚刚|上一轮|已完成|已修复/;

const NON_MEANINGFUL_PROMPT_RE =
  /^(?:继续|继续吧|继续执行|接着来|开始|go\s+on|continue|ok|okay|好|好的|嗯|yes|y)[\s!！。.,，?？]*$/i;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function flattenText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim();
}

function clip(value: string, max: number): string {
  if (max <= 0) return '';
  if (value.length <= max) return value;
  if (max === 1) return '…';
  return `${value.slice(0, max - 1).trimEnd()}…`;
}

function normalizeForCompare(value: string): string {
  return value
    .toLowerCase()
    .replace(/[`*_~#>|]/g, '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。；：、,.!?！？:;'"“”‘’()[\]{}<>-]/g, '');
}

function uniqueStrings(values: readonly string[], cap: number, keepNewest = false): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  if (result.length <= cap) return result;
  return keepNewest ? result.slice(result.length - cap) : result.slice(0, cap);
}

/**
 * Keeps the last occurrence of each path (so a re-modified old file moves to
 * the newest end) and returns at most `cap` entries in chronological order.
 */
function newestUniquePaths(values: readonly string[], cap: number): string[] {
  const seen = new Set<string>();
  const newestFirst: string[] = [];
  for (let index = values.length - 1; index >= 0 && newestFirst.length < cap; index -= 1) {
    const trimmed = (values[index] ?? '').trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    newestFirst.push(trimmed);
  }
  return newestFirst.reverse();
}

function isCompletedConversationMessage(message: ChatMessage): boolean {
  if (!message || (message.role !== 'user' && message.role !== 'assistant')) return false;
  if (message.status !== undefined && message.status !== 'completed') return false;
  return typeof message.text === 'string' && message.text.trim().length > 0;
}

function agentLabel(agent: AgentId | undefined): string {
  return agent ? AGENT_LABELS[agent] : '助手';
}

function messageTimestamp(message: ChatMessage, fallback?: string): string {
  return message.finishedAt || message.createdAt || fallback || nowIso();
}

function normalizeWorkspaceText(workspacePath: string | undefined): string {
  return (workspacePath ?? '').trim().replace(/\\/g, '/').replace(/\/+$/g, '');
}

function normalizePathCandidate(raw: string, workspacePath: string | undefined): string | null {
  let path = raw.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (!path) return null;
  path = path.replace(/^file:\/\//i, '');
  if (path.includes('://')) return null;
  path = path.replace(/^[`"'([{<]+/g, '').replace(/[`"')\]}>.,;:]+$/g, '');
  path = path.replace(/^\.\//, '').replace(/\/+$/g, '');
  if (!path || path === '.' || path === '..') return null;
  if (path.startsWith('../') || path.includes('/../') || path.startsWith('/') || /^[A-Za-z]:\//.test(path)) {
    const workspace = normalizeWorkspaceText(workspacePath);
    if (!workspace) return null;
    const lowerPath = path.toLowerCase();
    const lowerWorkspace = workspace.toLowerCase();
    if (!lowerPath.startsWith(`${lowerWorkspace}/`)) return null;
    path = path.slice(workspace.length + 1);
  }
  if (!path || path.includes('*') || path.includes('?')) return null;
  if (path.startsWith('node_modules/') || path.includes('/node_modules/')) return null;
  if (path.startsWith('.git/') || path.includes('/.git/')) return null;
  if (path.startsWith('.tape/') || path.includes('/.tape/')) return null;
  return path;
}

function isWriteToolEvent(event: ToolEventItem): boolean {
  const label = typeof event.label === 'string' ? event.label : '';
  return label.length > 0 && WRITE_TOOL_LABEL_RE.test(label);
}

function isCommandToolEvent(event: ToolEventItem): boolean {
  if (event.isCommand === true) return true;
  const label = typeof event.label === 'string' ? event.label : '';
  return COMMAND_LABEL_RE.test(label);
}

function eventGroupsOfMessage(message: ChatMessage): ToolEventItem[][] {
  const groups: ToolEventItem[][] = [];
  if (Array.isArray(message.toolEvents)) groups.push(message.toolEvents);
  for (const subtask of Array.isArray(message.subtasks) ? message.subtasks : []) {
    if (Array.isArray(subtask.toolEvents)) groups.push(subtask.toolEvents);
  }
  for (const entry of Array.isArray(message.councilEntries) ? message.councilEntries : []) {
    if (Array.isArray(entry.toolEvents)) groups.push(entry.toolEvents);
  }
  return groups;
}

function detectBuildOutcome(text: string): boolean | null {
  if (!text) return null;
  const countMatch = text.match(/(\d+)\s+(?:errors?|failures?|failed|failing)\b/i);
  if (countMatch) return Number(countMatch[1]) === 0;
  if (/❌/.test(text)) return false;
  if (/\bnpm\s+ERR!/i.test(text)) return false;
  if (/\bFAIL(?:ED|URE|S)?\b/i.test(text) || /\bnot\s+ok\b/i.test(text)) return false;
  if (/\bexit(?:\s*code)?\s*[:=]?\s*[1-9]\d*\b/i.test(text)) return false;
  if (/\bTS\d{3,}\b/.test(text)) return false;
  if (/(?:构建|编译|测试|类型检查)[^。；;\n]{0,24}(?:失败|未通过|报错|错误)/.test(text)) return false;
  if (/(?:失败|未通过|报错|错误)/.test(text) && !/(?:无|没有|0\s*)(?:错误|失败)/.test(text)) {
    return false;
  }
  if (/✅/.test(text)) return true;
  if (/\b(?:PASS(?:ED|ES)?|SUCCESS(?:FUL|FULLY)?|OK)\b/i.test(text)) return true;
  if (/\bno\s+(?:errors?|failures?)\b/i.test(text)) return true;
  if (/\bexit(?:\s*code)?\s*[:=]?\s*0\b/i.test(text)) return true;
  if (/(?:全部)?通过|成功|无错误|无失败|正常/.test(text)) return true;
  if (/\berrors?\b/i.test(text)) return false;
  return null;
}

function extractBuildCommand(text: string): string | undefined {
  const match = text.match(BUILD_COMMAND_RE);
  return match ? flattenText(match[0]) : undefined;
}

function resolveCommandOutcome(event: ToolEventItem, text: string): boolean | null {
  if (event.status === 'error') return false;
  if (typeof event.exitCode === 'number' && Number.isFinite(event.exitCode)) {
    return event.exitCode === 0;
  }
  const detected = detectBuildOutcome(text);
  if (detected !== null) return detected;
  // A finished command event is an explicit terminal state; a still-running
  // event never reaches this function.
  if (event.status === 'done') return true;
  return null;
}

function buildStatusFromEvent(
  event: ToolEventItem,
  at: string,
): NonNullable<SessionBlackboard['lastBuildStatus']> | null {
  if (!isCommandToolEvent(event)) return null;
  const detail = typeof event.detail === 'string' ? event.detail : '';
  if (!detail || !BUILD_COMMAND_RE.test(detail) || NON_BUILD_COMMAND_RE.test(detail)) return null;
  const ok = resolveCommandOutcome(event, detail);
  if (ok === null) return null;
  const command = extractBuildCommand(detail);
  return {
    ok,
    ...(command ? { command } : {}),
    summary: clip(`${ok ? '通过' : '失败'}${command ? `（${command}）` : ''}`, 180),
    at,
    source: 'tool',
    stale: false,
  };
}

interface BuildStatusDetection {
  status: NonNullable<SessionBlackboard['lastBuildStatus']>;
  /** Timestamp of the actual command event (status.at is the extraction time). */
  observedAt: string;
}

/**
 * Only real command tool events can change build state. Council messages and
 * assistant prose that merely discusses `npm test` are intentionally ignored.
 */
function detectLatestBuildStatus(messages: readonly ChatMessage[]): BuildStatusDetection | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message) continue;
    if (message.sourceUntrusted === true) continue;
    if (message.mode === 'council') continue;
    const fallbackAt = messageTimestamp(message);
    const candidates: Array<{ event: ToolEventItem; at: string }> = [];
    for (const group of eventGroupsOfMessage(message)) {
      for (const event of group) {
        if (!event || event.status === 'running') continue;
        candidates.push({ event, at: event.ts || fallbackAt });
      }
    }
    candidates.sort((left, right) => right.at.localeCompare(left.at));
    for (const candidate of candidates) {
      const status = buildStatusFromEvent(candidate.event, nowIso());
      if (status) return { status, observedAt: candidate.at };
    }
  }
  return null;
}

function isTimestampAfter(candidate: string | undefined, reference: string | undefined): boolean {
  if (!candidate || !reference) return false;
  const candidateMs = Date.parse(candidate);
  const referenceMs = Date.parse(reference);
  if (Number.isFinite(candidateMs) && Number.isFinite(referenceMs)) return candidateMs > referenceMs;
  return candidate.localeCompare(reference) > 0;
}

function normalizeDecision(value: unknown, fallbackAt: string): BlackboardDecision | null {
  const record = asRecord(value);
  if (!record) return null;
  const text = flattenText(record.text);
  if (!text) return null;
  const createdAt = asString(record.createdAt) || fallbackAt;
  const source = record.source === 'user' || record.source === 'auto' ? record.source : 'auto';
  return {
    id: asString(record.id) || `dec-${digest(text).slice(7, 15)}`,
    text,
    pinned: asBoolean(record.pinned) ?? false,
    source,
    createdAt,
    updatedAt: asString(record.updatedAt) || createdAt,
  };
}

function normalizeArtifact(value: unknown, fallbackAt: string): BlackboardArtifactPointer | null {
  const record = asRecord(value);
  if (!record) return null;
  const path = asString(record.path);
  if (!path) return null;
  const label = asString(record.label) || path;
  const kind =
    record.kind === 'subtask' || record.kind === 'council' || record.kind === 'file' || record.kind === 'other'
      ? record.kind
      : 'other';
  const agentValue = record.agent;
  const agent =
    agentValue === 'anti' || agentValue === 'codex' || agentValue === 'dsh' ? agentValue : undefined;
  return {
    id: asString(record.id) || `artifact-${digest(`${kind}|${path}|${label}`).slice(7, 15)}`,
    label,
    path,
    ...(agent ? { agent } : {}),
    kind,
    ...(asString(record.summary) ? { summary: clip(flattenText(record.summary), 240) } : {}),
    createdAt: asString(record.createdAt) || fallbackAt,
  };
}

function normalizeCheckpoint(value: unknown, fallbackAt: string): BlackboardCheckpoint | null {
  const record = asRecord(value);
  if (!record) return null;
  const summary = flattenText(record.summary);
  if (!summary) return null;
  const fromRaw = Number(record.fromIndex);
  const toRaw = Number(record.toIndex);
  const fromIndex = Number.isFinite(fromRaw) ? Math.max(0, Math.trunc(fromRaw)) : 0;
  const toIndex = Number.isFinite(toRaw) ? Math.max(fromIndex, Math.trunc(toRaw)) : fromIndex;
  const messageIds = uniqueStrings(
    asArray(record.messageIds).filter((id): id is string => typeof id === 'string'),
    500,
  );
  const generator = record.generator === 'dsh' ? 'dsh' : 'deterministic';
  return {
    id: asString(record.id) || `ckpt-${fromIndex}-${toIndex}-${digest(summary).slice(7, 15)}`,
    fromIndex,
    toIndex,
    messageIds,
    summary,
    generator,
    digest: asString(record.digest) || digest(summary),
    createdAt: asString(record.createdAt) || fallbackAt,
  };
}

export function createEmptyBlackboard(): SessionBlackboard {
  return {
    decisions: [],
    modifiedFiles: [],
    artifacts: [],
    openBlockers: [],
    checkpoints: [],
    updatedAt: nowIso(),
  };
}

/**
 * Defensive normalizer used on every read/write path. Session files are plain
 * JSON on disk, so older or hand-edited sessions may miss fields or carry
 * unexpected types. Normalization never throws and keeps array order stable so
 * the compiled capsule remains a cache-friendly prefix.
 */
export function normalizeBlackboard(raw?: SessionBlackboard | null): SessionBlackboard {
  const source: Record<string, unknown> = asRecord(raw) ?? {};
  const fallbackAt = asString(source.updatedAt) || nowIso();
  const decisions: BlackboardDecision[] = [];
  const decisionIds = new Set<string>();
  const decisionTexts = new Set<string>();
  for (const value of asArray(source.decisions)) {
    const decision = normalizeDecision(value, fallbackAt);
    if (!decision) continue;
    const key = normalizeForCompare(decision.text) || decision.id;
    if (decisionIds.has(decision.id) || decisionTexts.has(key)) continue;
    decisionIds.add(decision.id);
    decisionTexts.add(key);
    decisions.push(decision);
  }

  const artifacts: BlackboardArtifactPointer[] = [];
  const artifactIds = new Set<string>();
  const artifactPaths = new Set<string>();
  for (const value of asArray(source.artifacts)) {
    const artifact = normalizeArtifact(value, fallbackAt);
    if (!artifact) continue;
    const pathKey = `${artifact.kind}:${artifact.path.toLowerCase()}`;
    if (artifactIds.has(artifact.id) || artifactPaths.has(pathKey)) continue;
    artifactIds.add(artifact.id);
    artifactPaths.add(pathKey);
    artifacts.push(artifact);
  }

  const checkpoints: BlackboardCheckpoint[] = [];
  const checkpointKeys = new Set<string>();
  for (const value of asArray(source.checkpoints)) {
    const checkpoint = normalizeCheckpoint(value, fallbackAt);
    if (!checkpoint) continue;
    const key = `${checkpoint.id}|${checkpoint.fromIndex}|${checkpoint.toIndex}|${checkpoint.digest}`;
    if (checkpointKeys.has(key)) continue;
    checkpointKeys.add(key);
    checkpoints.push(checkpoint);
  }

  const rawBuild = asRecord(source.lastBuildStatus);
  let lastBuildStatus: SessionBlackboard['lastBuildStatus'];
  if (rawBuild) {
    const summary = flattenText(rawBuild.summary);
    const ok = asBoolean(rawBuild.ok);
    if (summary && ok !== undefined) {
      const command = asString(rawBuild.command);
      const buildSource = rawBuild.source;
      const sourceValue =
        buildSource === 'tool' || buildSource === 'command' || buildSource === 'manual'
          ? buildSource
          : undefined;
      const stale = asBoolean(rawBuild.stale);
      lastBuildStatus = {
        ok,
        ...(command ? { command } : {}),
        summary: clip(summary, 400),
        at: asString(rawBuild.at) || fallbackAt,
        ...(sourceValue ? { source: sourceValue } : {}),
        ...(stale !== undefined ? { stale } : {}),
      };
    }
  }

  const goal = clip(flattenText(source.goal), MAX_GOAL_CHARS);
  const currentTask = clip(flattenText(source.currentTask), MAX_GOAL_CHARS);
  return {
    ...(goal ? { goal } : {}),
    ...(currentTask ? { currentTask } : {}),
    decisions,
    modifiedFiles: uniqueStrings(
      asArray(source.modifiedFiles).filter((path): path is string => typeof path === 'string'),
      MAX_MODIFIED_FILES,
      true,
    ),
    ...(lastBuildStatus ? { lastBuildStatus } : {}),
    artifacts: artifacts.slice(-MAX_ARTIFACTS),
    openBlockers: uniqueStrings(
      asArray(source.openBlockers).filter((blocker): blocker is string => typeof blocker === 'string'),
      MAX_BLOCKERS,
      true,
    ),
    checkpoints,
    updatedAt: fallbackAt,
  };
}

function isMeaningfulUserPrompt(text: string): boolean {
  const flat = flattenText(text);
  if (flat.length < 2) return false;
  return !NON_MEANINGFUL_PROMPT_RE.test(flat);
}

function mergeMessages(session: ChatSession, latestMessage?: ChatMessage): ChatMessage[] {
  const messages = Array.isArray(session.messages) ? [...session.messages] : [];
  if (!latestMessage) return messages;
  const indexById = latestMessage.id
    ? messages.findIndex((message) => message.id === latestMessage.id)
    : -1;
  const index = indexById >= 0 ? indexById : messages.indexOf(latestMessage);
  if (index >= 0) {
    messages[index] = latestMessage;
  } else {
    messages.push(latestMessage);
  }
  return messages;
}

interface ModifiedFileObservation {
  path: string;
  at: string;
  source: 'scope' | 'event';
}

function isGlobLike(value: string): boolean {
  return /[*?{}[\]]/.test(value);
}

function filterExistingModifiedFiles(files: readonly string[], workspacePath: string | undefined): string[] {
  const workspace = (workspacePath ?? '').trim();
  if (!workspace || !existsSync(workspace)) return [...files];
  return files.filter((file) => existsSync(resolve(workspace, file)));
}

/**
 * `modifiedFiles` is derived exclusively from structured fields
 * (`subtasks[].writeScopes` and `ToolEventItem.filePaths` on write/edit tool
 * events). Prose and clipped tool labels are never scraped for paths.
 */
function collectModifiedFiles(
  messages: readonly ChatMessage[],
  workspacePath: string | undefined,
): ModifiedFileObservation[] {
  const observations: ModifiedFileObservation[] = [];
  const push = (raw: string, at: string, source: 'scope' | 'event'): void => {
    if (!raw || isGlobLike(raw)) return;
    const normalized = normalizePathCandidate(raw, workspacePath);
    if (!normalized || isGlobLike(normalized)) return;
    observations.push({ path: normalized, at, source });
  };

  for (const message of messages) {
    const fallbackAt = messageTimestamp(message);
    for (const subtask of Array.isArray(message.subtasks) ? message.subtasks : []) {
      const at = subtask.finishedAt || subtask.createdAt || fallbackAt;
      for (const scope of Array.isArray(subtask.writeScopes) ? subtask.writeScopes : []) {
        if (typeof scope === 'string') push(scope, at, 'scope');
      }
    }

    for (const group of eventGroupsOfMessage(message)) {
      for (const event of group) {
        if (!event || !isWriteToolEvent(event)) continue;
        if (!Array.isArray(event.filePaths)) continue;
        const at = event.ts || fallbackAt;
        for (const path of event.filePaths) {
          if (typeof path === 'string') push(path, at, 'event');
        }
      }
    }
  }
  return observations;
}

function artifactFromSubtask(subtask: LeadSubtask, fallbackAt: string): BlackboardArtifactPointer | null {
  if (subtask.status !== 'completed') return null;
  const artifactPath = asString(subtask.artifactPath);
  const jobId = asString(subtask.jobId);
  if (!artifactPath && !jobId) return null;
  const path = artifactPath || jobId;
  const label = flattenText(subtask.title) || subtask.id;
  return {
    id: `artifact-subtask-${subtask.id}`,
    label,
    path,
    agent: subtask.agent,
    kind: 'subtask',
    ...(flattenText(subtask.text) ? { summary: clip(flattenText(subtask.text), 240) } : {}),
    createdAt: subtask.finishedAt || subtask.createdAt || fallbackAt,
  };
}

function artifactFromCouncilEntry(entry: CouncilEntry, fallbackAt: string): BlackboardArtifactPointer | null {
  if (entry.status !== 'completed') return null;
  const withPath = entry as CouncilEntry & { artifactPath?: unknown };
  const artifactPath = asString(withPath.artifactPath);
  const jobId = asString(entry.jobId);
  if (!artifactPath && !jobId) return null;
  const path = artifactPath || jobId;
  const label = flattenText(entry.text) ? clip(flattenText(entry.text), 80) : `${agentLabel(entry.agent)} 议会结论`;
  return {
    id: `artifact-council-${entry.id}`,
    label,
    path,
    agent: entry.agent,
    kind: 'council',
    ...(flattenText(entry.text) ? { summary: clip(flattenText(entry.text), 240) } : {}),
    createdAt: entry.finishedAt || entry.createdAt || fallbackAt,
  };
}

function collectArtifacts(
  messages: readonly ChatMessage[],
  existing: readonly BlackboardArtifactPointer[],
): BlackboardArtifactPointer[] {
  const result: BlackboardArtifactPointer[] = [...existing];
  const ids = new Set(result.map((artifact) => artifact.id));
  const paths = new Set(result.map((artifact) => `${artifact.kind}:${artifact.path.toLowerCase()}`));
  const push = (artifact: BlackboardArtifactPointer | null): void => {
    if (!artifact) return;
    const pathKey = `${artifact.kind}:${artifact.path.toLowerCase()}`;
    if (ids.has(artifact.id) || paths.has(pathKey)) return;
    ids.add(artifact.id);
    paths.add(pathKey);
    result.push(artifact);
  };

  for (const message of messages) {
    const fallbackAt = messageTimestamp(message);
    for (const subtask of Array.isArray(message.subtasks) ? message.subtasks : []) {
      push(artifactFromSubtask(subtask, fallbackAt));
    }
    for (const entry of Array.isArray(message.councilEntries) ? message.councilEntries : []) {
      push(artifactFromCouncilEntry(entry, fallbackAt));
    }
  }
  return result.length <= MAX_ARTIFACTS ? result : result.slice(result.length - MAX_ARTIFACTS);
}

function blockerFromSubtask(subtask: LeadSubtask): string | null {
  if (subtask.status !== 'failed') return null;
  const title = flattenText(subtask.title) || subtask.id;
  const error = flattenText(subtask.error);
  return `子任务「${title}」失败${error ? `：${error}` : ''}`;
}

function blockerFromCouncilEntry(entry: CouncilEntry): string | null {
  if (entry.status !== 'failed') return null;
  const error = flattenText(entry.error);
  return `议会成员 ${agentLabel(entry.agent)} 执行失败${error ? `：${error}` : ''}`;
}

function blockersFromMessage(message: ChatMessage): string[] {
  const blockers: string[] = [];
  const isAssistant = message.role === 'assistant';

  if (isAssistant) {
    const error = flattenText(message.error);
    if (message.status === 'failed') {
      blockers.push(error ? `助手执行失败：${error}` : '助手执行失败');
    } else if (error) {
      blockers.push(`助手错误：${error}`);
    }
    for (const subtask of Array.isArray(message.subtasks) ? message.subtasks : []) {
      const blocker = blockerFromSubtask(subtask);
      if (blocker) blockers.push(blocker);
    }
    for (const entry of Array.isArray(message.councilEntries) ? message.councilEntries : []) {
      const blocker = blockerFromCouncilEntry(entry);
      if (blocker) blockers.push(blocker);
    }
  }

  for (const event of Array.isArray(message.toolEvents) ? message.toolEvents : []) {
    if (event.status !== 'error') continue;
    const label = flattenText(event.label) || '工具调用';
    const detail = flattenText(event.detail);
    blockers.push(`工具错误：${label}${detail ? `：${clip(detail, 160)}` : ''}`);
  }
  return blockers;
}

function isCleanCompletion(message: ChatMessage): boolean {
  if (message.role !== 'assistant') return false;
  if (message.status !== undefined && message.status !== 'completed') return false;
  if (flattenText(message.error)) return false;
  if (blockersFromMessage(message).length > 0) return false;
  if (flattenText(message.text)) return true;
  if (Array.isArray(message.subtasks) && message.subtasks.some((subtask) => subtask.status === 'completed')) {
    return true;
  }
  return Array.isArray(message.councilEntries) && message.councilEntries.some((entry) => entry.status === 'completed');
}

function collectBlockers(
  messages: readonly ChatMessage[],
  existing: readonly string[],
): string[] {
  const failureEvents: Array<{ index: number; blockers: string[] }> = [];
  const cleanIndices: number[] = [];

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message) continue;
    const blockers = blockersFromMessage(message);
    if (blockers.length > 0) {
      failureEvents.push({ index, blockers });
    } else if (isCleanCompletion(message)) {
      cleanIndices.push(index);
    }
  }

  const lastFailureIndex = failureEvents.length > 0 ? failureEvents[failureEvents.length - 1]?.index ?? -1 : -1;
  const lastCleanIndex = cleanIndices.length > 0 ? cleanIndices[cleanIndices.length - 1] ?? -1 : -1;

  let blockers: string[] = [];
  if (failureEvents.length > 0 && lastFailureIndex > lastCleanIndex) {
    blockers = failureEvents
      .filter((event) => event.index > lastCleanIndex)
      .flatMap((event) => event.blockers);
  }

  // Any clean completion at or after the newest failure resolves the blockers
  // observed in earlier extractions as well. If the session still ends on a
  // failure, previously known blockers are carried forward.
  const cleanCompletionResolvesExisting =
    cleanIndices.length > 0 && (failureEvents.length === 0 || lastCleanIndex > lastFailureIndex);
  if (existing.length > 0 && !cleanCompletionResolvesExisting) {
    blockers = [...existing, ...blockers];
  }

  return uniqueStrings(blockers, MAX_BLOCKERS, true);
}

/**
 * Recomputes the deterministic blackboard layers from session history. It makes
 * zero LLM calls: goal, current task, touched files, build/test outcome,
 * artifacts and blockers are all derived from structured fields and explicit
 * tool-event state.
 */
export function extractDeterministicBlackboardUpdate(
  session: ChatSession,
  latestMessage?: ChatMessage,
): SessionBlackboard {
  const base = normalizeBlackboard(session.blackboard);
  const messages = mergeMessages(session, latestMessage);

  let goal = base.goal;
  if (!goal) {
    const firstUser = messages.find(
      (message) =>
        message.role === 'user' &&
        message.sourceUntrusted !== true &&
        isMeaningfulUserPrompt(message.text),
    );
    if (firstUser) goal = clip(flattenText(firstUser.text), MAX_GOAL_CHARS);
  }

  // `goal` stays the original session objective for short sessions.
  let currentTask = base.currentTask;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== 'user') continue;
    if (message.sourceUntrusted === true) continue;
    if (!isMeaningfulUserPrompt(message.text)) continue;
    currentTask = clip(flattenText(message.text), MAX_GOAL_CHARS);
    break;
  }

  // A long session that has visibly shifted topic promotes the newest
  // substantive user request so model/mode handoffs do not keep handing over a
  // stale objective.
  if (
    currentTask &&
    messages.length >= 12 &&
    normalizeForCompare(currentTask) !== normalizeForCompare(goal ?? '')
  ) {
    goal = clip(currentTask, MAX_GOAL_CHARS);
  }

  const observations = collectModifiedFiles(messages, session.workspacePath);
  const modifiedFiles = filterExistingModifiedFiles(
    newestUniquePaths(
      [...base.modifiedFiles, ...observations.map((observation) => observation.path)],
      MAX_MODIFIED_FILES,
    ),
    session.workspacePath,
  );

  // Actual write/edit tool events carry the most reliable modification time.
  // Declared subtask scopes are only a fallback for older sessions without them.
  const eventObservations = observations.filter((observation) => observation.source === 'event');
  const stalenessObservations = eventObservations.length > 0 ? eventObservations : observations;
  const newestModifiedAt = stalenessObservations.reduce<string | undefined>((latest, observation) => {
    if (!observation.at) return latest;
    if (!latest) return observation.at;
    return isTimestampAfter(observation.at, latest) ? observation.at : latest;
  }, undefined);

  const detectedBuild = detectLatestBuildStatus(messages);
  let lastBuildStatus = detectedBuild?.status ?? base.lastBuildStatus;
  if (lastBuildStatus) {
    const referenceAt = detectedBuild ? detectedBuild.observedAt : base.lastBuildStatus?.at;
    const staleFromNewFiles = isTimestampAfter(newestModifiedAt, referenceAt);
    lastBuildStatus = {
      ...lastBuildStatus,
      stale: detectedBuild ? staleFromNewFiles : lastBuildStatus.stale === true || staleFromNewFiles,
    };
  }

  return {
    ...(goal ? { goal } : {}),
    ...(currentTask ? { currentTask } : {}),
    decisions: base.decisions,
    modifiedFiles,
    ...(lastBuildStatus ? { lastBuildStatus } : {}),
    artifacts: collectArtifacts(messages, base.artifacts),
    openBlockers: collectBlockers(messages, base.openBlockers),
    checkpoints: base.checkpoints,
    updatedAt: nowIso(),
  };
}

/**
 * Applies a user-authored decision patch. Pinned decisions and the goal form
 * Layer A of every compiled capsule, so they are edited by ID rather than by
 * rewriting whole arrays from the renderer.
 */
export function mutateBlackboardDecisions(
  bb: SessionBlackboard,
  patch: BlackboardDecisionPatch,
): SessionBlackboard {
  const current = normalizeBlackboard(bb);
  const now = nowIso();
  let decisions = [...current.decisions];
  let goal = current.goal;

  if (patch.goal !== undefined) {
    const nextGoal = clip(flattenText(patch.goal), MAX_GOAL_CHARS);
    goal = nextGoal || undefined;
  }

  if (patch.removeDecisionId) {
    const removeId = patch.removeDecisionId.trim();
    decisions = decisions.filter((decision) => decision.id !== removeId);
  }

  if (patch.toggleDecisionId) {
    const toggleId = patch.toggleDecisionId.trim();
    decisions = decisions.map((decision) =>
      decision.id === toggleId
        ? { ...decision, pinned: !decision.pinned, updatedAt: now }
        : decision,
    );
  }

  if (patch.addDecision !== undefined) {
    const text = clip(flattenText(patch.addDecision), 1000);
    if (text) {
      const existingIndex = decisions.findIndex(
        (decision) => normalizeForCompare(decision.text) === normalizeForCompare(text),
      );
      if (existingIndex >= 0) {
        const existing = decisions[existingIndex];
        if (existing) {
          decisions[existingIndex] = {
            ...existing,
            pinned: true,
            source: 'user',
            updatedAt: now,
          };
        }
      } else {
        decisions.push({
          id: newId('dec'),
          text,
          pinned: true,
          source: 'user',
          createdAt: now,
          updatedAt: now,
        });
      }
    }
  }

  const next: SessionBlackboard = {
    ...current,
    decisions,
    updatedAt: now,
  };
  if (goal) {
    next.goal = goal;
  } else {
    delete next.goal;
  }
  return normalizeBlackboard(next);
}

function checkpointId(fromIndex: number, toIndex: number, summaryDigest: string): string {
  return `ckpt-${fromIndex}-${toIndex}-${summaryDigest.slice(7, 15)}`;
}

/**
 * Distills completed user/assistant messages in `[fromIndex, toIndex]`
 * (inclusive on both ends) into a compact Chinese checkpoint.
 */
export function buildDeterministicCheckpoint(
  messages: ChatMessage[],
  fromIndex: number,
  toIndex: number,
): BlackboardCheckpoint | null {
  const list = Array.isArray(messages) ? messages : [];
  if (!Number.isFinite(fromIndex) || !Number.isFinite(toIndex)) return null;
  const fromRaw = Math.trunc(fromIndex);
  const toRaw = Math.trunc(toIndex);
  if (list.length === 0 || toRaw < fromRaw || toRaw < 0 || fromRaw >= list.length) return null;
  const start = Math.max(0, fromRaw);
  const end = Math.min(list.length - 1, toRaw);
  if (end < start) return null;
  const selected: ChatMessage[] = [];
  for (let index = start; index <= end; index += 1) {
    const message = list[index];
    if (message && isCompletedConversationMessage(message)) selected.push(message);
  }
  if (selected.length === 0) return null;

  const perMessage = Math.max(
    48,
    Math.min(220, Math.floor((CHECKPOINT_MAX_CHARS - 80) / selected.length)),
  );
  const lines = selected.map((message) => {
    const role = message.role === 'user' ? '用户' : agentLabel(message.agent);
    return `- ${role}：${clip(flattenText(message.text), perMessage)}`;
  });
  const header = `检查点摘要（第 ${start + 1}–${end + 1} 条消息）：`;
  const summary = clip([header, ...lines].join('\n'), CHECKPOINT_MAX_CHARS);
  const summaryDigest = digest(summary);

  return {
    id: checkpointId(start, end, summaryDigest),
    fromIndex: start,
    toIndex: end,
    messageIds: selected.map((message) => message.id),
    summary,
    generator: 'deterministic',
    digest: summaryDigest,
    createdAt: nowIso(),
  };
}

/**
 * Builds the optional cheap-`dsh` checkpoint prompt. EngineManager can decide
 * whether a model-generated checkpoint is worth the extra call; this module
 * itself never invokes an engine.
 */
export function buildDshCheckpointPrompt(
  messages: ChatMessage[],
  fromIndex: number,
  toIndex: number,
): string {
  const list = Array.isArray(messages) ? messages : [];
  if (!Number.isFinite(fromIndex) || !Number.isFinite(toIndex)) return '';
  const fromRaw = Math.trunc(fromIndex);
  const toRaw = Math.trunc(toIndex);
  if (list.length === 0 || toRaw < fromRaw || toRaw < 0 || fromRaw >= list.length) return '';
  const start = Math.max(0, fromRaw);
  const end = Math.min(list.length - 1, toRaw);
  if (end < start) return '';
  const selected: ChatMessage[] = [];
  for (let index = start; index <= end; index += 1) {
    const message = list[index];
    if (message && isCompletedConversationMessage(message)) selected.push(message);
  }
  if (selected.length === 0) return '';

  const transcript = selected
    .map((message) => {
      const role = message.role === 'user' ? '用户' : agentLabel(message.agent);
      return `[${message.id}] ${role}：${clip(flattenText(message.text), 420)}`;
    })
    .join('\n');

  return [
    '你是上下文检查点压缩器。请把下面这段会话压缩成不超过 800 字的中文检查点摘要。',
    '必须保留：当前目标、已完成的改动、涉及的文件、构建/测试结果、未解决的阻塞、用户固定决策。',
    '不要调用工具，不要编造未出现的信息，不要输出 Markdown 代码块，只输出摘要正文。',
    `消息范围：第 ${start + 1}–${end + 1} 条（共 ${selected.length} 条已完成消息）。`,
    '--- 会话片段开始 ---',
    clip(transcript, 5600),
    '--- 会话片段结束 ---',
  ].join('\n');
}

interface PinnedLayer {
  text: string;
  included: number;
}

function buildPinnedLayer(
  bb: SessionBlackboard,
  budget: number,
  pinnedOnly = false,
): PinnedLayer {
  if (budget <= 0) return { text: '', included: 0 };
  const pinned = bb.decisions.filter((decision) => decision.pinned && decision.text.trim().length > 0);
  const header = pinnedOnly ? '[Blackboard 固定决策]' : '[Blackboard 目标与固定决策]';
  if (pinnedOnly ? pinned.length === 0 : !bb.goal && !bb.currentTask && pinned.length === 0) {
    return { text: '', included: 0 };
  }

  if (header.length >= budget) {
    return { text: clip(header, budget), included: 0 };
  }

  let text = header;
  let included = 0;
  const pushBlock = (block: string): boolean => {
    if (text.length + block.length <= budget) {
      text += block;
      return true;
    }
    const room = budget - text.length;
    if (room > 0) text += clip(block, room);
    return false;
  };

  if (!pinnedOnly) {
    if (bb.goal && !pushBlock(`\n目标：${bb.goal}`)) {
      return { text: clip(text, budget), included: 0 };
    }
    if (bb.currentTask && !pushBlock(`\n当前任务：${bb.currentTask}`)) {
      return { text: clip(text, budget), included: 0 };
    }
  }

  if (pinned.length > 0) {
    if (!pushBlock('\n固定决策：')) {
      return { text: clip(text, budget), included: 0 };
    }
    for (let index = 0; index < pinned.length; index += 1) {
      const decision = pinned[index];
      if (!decision) continue;
      if (!pushBlock(`\n${index + 1}. ${decision.text}`)) break;
      included += 1;
    }
  }

  return { text: clip(text, budget), included };
}

function appendWithinBudget(current: string, block: string, budget: number): string {
  if (!block || budget <= 0) return current;
  const separator = current.length > 0 ? 1 : 0;
  const candidate = current.length > 0 ? `${current}\n${block}` : block;
  if (candidate.length <= budget) return candidate;
  const room = budget - current.length - separator;
  if (room <= 0) return current;
  return `${current}${current.length > 0 ? '\n' : ''}${clip(block, room)}`;
}

/** Priority 2: blockers must always be attempted before optional artifacts. */
function buildBlockerLayer(bb: SessionBlackboard, budget: number): string {
  if (budget <= 0 || bb.openBlockers.length === 0) return '';
  let text = '[Blackboard 未解决阻塞]';
  for (const blocker of bb.openBlockers) {
    const line = flattenText(blocker);
    if (!line) continue;
    const before = text.length;
    text = appendWithinBudget(text, `- ${line}`, budget);
    if (text.length === before) break;
  }
  return clip(text, budget);
}

/** Priority 3: active build status plus the newest modified files. */
function buildStateLayer(bb: SessionBlackboard, budget: number): string {
  if (budget <= 0) return '';
  const sections: string[] = [];
  const build = bb.lastBuildStatus;
  // A failed build that has been superseded by newer edits carries no useful
  // signal; a stale pass is still shown but explicitly marked.
  if (build && !(build.stale === true && !build.ok)) {
    const staleTag = build.stale ? '[已过期]' : '';
    const command = build.command ? `命令 ${build.command}；` : '';
    sections.push(`构建状态${staleTag}：${build.ok ? '通过' : '失败'}；${command}${build.summary}`);
  }

  const files = bb.modifiedFiles.slice(-MAX_CAPSULE_MODIFIED_FILES);
  if (files.length > 0) {
    sections.push(`修改文件（${files.length}）：${files.join('、')}`);
  }

  if (sections.length === 0) return '';
  let text = '[Blackboard 事实状态]';
  for (const section of sections) {
    text = appendWithinBudget(text, section, budget);
    if (text.length >= budget) break;
  }
  return clip(text, budget);
}

/** Priority 5: at most five newest artifacts, compact one-line pointers. */
function buildArtifactLayer(bb: SessionBlackboard, budget: number): string {
  const artifacts = bb.artifacts.slice(-MAX_CAPSULE_ARTIFACTS);
  if (budget <= 0 || artifacts.length === 0) return '';
  let text = '[Blackboard 产物]';
  for (const artifact of artifacts) {
    const label = clip(flattenText(artifact.label) || artifact.path, 80);
    const path = clip(flattenText(artifact.path), 180);
    const agent = artifact.agent ? ` (${agentLabel(artifact.agent)})` : '';
    const before = text.length;
    text = appendWithinBudget(text, `${label} -> ${path}${agent}`, budget);
    if (text.length === before) break;
  }
  return clip(text, budget);
}

interface CheckpointLayer {
  text: string;
  count: number;
}

function buildCheckpointLayer(bb: SessionBlackboard, budget: number): CheckpointLayer {
  if (budget <= 0) return { text: '', count: 0 };
  const checkpoints = bb.checkpoints.filter((checkpoint) => flattenText(checkpoint.summary).length > 0);
  if (checkpoints.length === 0) return { text: '', count: 0 };

  const header = '[Blackboard 检查点摘要]';
  if (header.length >= budget) return { text: clip(header, budget), count: 0 };

  let text = header;
  let count = 0;
  for (const checkpoint of checkpoints) {
    const line = `- ${flattenText(checkpoint.summary)}`;
    const separator = 1;
    if (text.length + separator + line.length <= budget) {
      text += `\n${line}`;
      count += 1;
      continue;
    }
    break;
  }
  return { text: clip(text, budget), count };
}

function buildUpstreamLayer(upstream: readonly UpstreamSubtaskHandoff[], budget: number): string {
  if (budget <= 0 || upstream.length === 0) return '';
  const header = '[上游子任务交接]';
  if (header.length >= budget) return clip(header, budget);

  let text = header;
  for (const subtask of upstream) {
    if (!subtask) continue;
    const title = flattenText(subtask.title) || subtask.id;
    let line = `- [${subtask.id}] ${title}（${agentLabel(subtask.agent)}，${flattenText(subtask.status) || 'unknown'}）`;
    if (flattenText(subtask.summary)) line += `：${clip(flattenText(subtask.summary), 220)}`;
    if (flattenText(subtask.artifactPath)) line += `；产物：${flattenText(subtask.artifactPath)}`;
    const before = text.length;
    text = appendWithinBudget(text, line, budget);
    if (text.length === before) break;
  }
  return clip(text, budget);
}

/**
 * Compiles the blackboard into a bounded capsule.
 *
 * Strict priority order: (1) goal + currentTask + pinned decisions, (2) open
 * blockers, (3) active build status + newest modified files, (4) checkpoints,
 * (5) newest artifacts. Layer A is always attempted first and is never dropped
 * for lower layers. Worker capsules intentionally contain only Layer A plus
 * upstream DAG handoff facts - never the full chat history.
 */
export function compileBlackboardCapsule(opts: BlackboardCapsuleOptions): BlackboardCapsuleResult {
  const budgetRaw =
    typeof opts.maxChars === 'number' && Number.isFinite(opts.maxChars)
      ? Math.max(0, Math.floor(opts.maxChars))
      : DEFAULT_CAPSULE_MAX_CHARS;
  if (budgetRaw <= 0) {
    return { text: '', includedPinnedDecisions: 0, checkpointCount: 0 };
  }

  const bb = normalizeBlackboard(opts.session?.blackboard);
  // Worker capsules must never inherit a stale session objective: only the
  // explicitly pinned decisions (plus upstream DAG facts) are trustworthy.
  const pinned = buildPinnedLayer(bb, budgetRaw, opts.mode === 'worker');
  let text = pinned.text;
  let checkpointCount = 0;

  if (opts.mode === 'worker') {
    const upstream = Array.isArray(opts.upstreamSubtasks) ? opts.upstreamSubtasks : [];
    const remaining = budgetRaw - text.length - (text ? 2 : 0);
    if (remaining > 0) {
      const upstreamText = buildUpstreamLayer(upstream, remaining);
      if (upstreamText) text = `${text}${text ? '\n\n' : ''}${upstreamText}`;
    }
    return {
      text: clip(text, budgetRaw),
      includedPinnedDecisions: pinned.included,
      checkpointCount: 0,
    };
  }

  const blockerBudget = budgetRaw - text.length - (text ? 2 : 0);
  if (blockerBudget > 0) {
    const blockerText = buildBlockerLayer(bb, blockerBudget);
    if (blockerText) text = `${text}${text ? '\n\n' : ''}${blockerText}`;
  }

  const stateBudget = budgetRaw - text.length - (text ? 2 : 0);
  if (stateBudget > 0) {
    const stateText = buildStateLayer(bb, stateBudget);
    if (stateText) text = `${text}${text ? '\n\n' : ''}${stateText}`;
  }

  const checkpointBudget = budgetRaw - text.length - (text ? 2 : 0);
  if (checkpointBudget > 0) {
    const checkpointText = buildCheckpointLayer(bb, checkpointBudget);
    if (checkpointText.text) {
      text = `${text}${text ? '\n\n' : ''}${checkpointText.text}`;
      checkpointCount = checkpointText.count;
    }
  }

  const artifactBudget = budgetRaw - text.length - (text ? 2 : 0);
  if (artifactBudget > 0) {
    const artifactText = buildArtifactLayer(bb, artifactBudget);
    if (artifactText) text = `${text}${text ? '\n\n' : ''}${artifactText}`;
  }

  return {
    text: clip(text, budgetRaw),
    includedPinnedDecisions: pinned.included,
    checkpointCount,
  };
}

function completedConclusions(session: ChatSession): ChatMessage[] {
  const messages = Array.isArray(session.messages) ? session.messages : [];
  const conclusions: ChatMessage[] = [];
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    if (message.status !== undefined && message.status !== 'completed') continue;
    if (!flattenText(message.text)) continue;
    conclusions.push(message);
  }
  return conclusions.slice(-2);
}

/**
 * Compiles an explicitly `@`-referenced Tape session. It is intentionally
 * independent from `pinnedContext`: only the referenced session's own title,
 * workspace, blackboard and last two conclusions are included.
 */
export function compileReferencedSessionCapsule(session: ChatSession, maxChars = DEFAULT_REFERENCE_MAX_CHARS): string {
  if (!session) return '';
  const budget =
    typeof maxChars === 'number' && Number.isFinite(maxChars)
      ? Math.max(0, Math.floor(maxChars))
      : DEFAULT_REFERENCE_MAX_CHARS;
  if (budget <= 0) return '';

  const bb = normalizeBlackboard(session.blackboard);
  const title = flattenText(session.title) || '未命名会话';
  const sections: string[] = [`[引用会话: ${title}]`];

  if (flattenText(session.workspacePath)) {
    sections.push(`工作区：${flattenText(session.workspacePath)}`);
  }
  if (bb.goal) {
    sections.push(`目标：${bb.goal}`);
  }
  if (bb.currentTask) {
    sections.push(`当前任务：${bb.currentTask}`);
  }
  if (bb.decisions.length > 0) {
    sections.push(
      `决策：\n${bb.decisions
        .map((decision) => `- ${decision.pinned ? '[固定] ' : ''}${decision.text}`)
        .join('\n')}`,
    );
  }

  const state: string[] = [];
  if (bb.openBlockers.length > 0) state.push(`阻塞：${bb.openBlockers.join('；')}`);
  const build = bb.lastBuildStatus;
  if (build && !(build.stale === true && !build.ok)) {
    state.push(
      `构建状态${build.stale ? '[已过期]' : ''}：${build.ok ? '通过' : '失败'}${build.command ? `（${build.command}）` : ''}；${build.summary}`,
    );
  }
  const files = bb.modifiedFiles.slice(-MAX_CAPSULE_MODIFIED_FILES);
  if (files.length > 0) state.push(`修改文件：${files.join('、')}`);
  if (state.length > 0) sections.push(`状态：\n${state.join('\n')}`);

  const artifacts = bb.artifacts.slice(-MAX_CAPSULE_ARTIFACTS);
  if (artifacts.length > 0) {
    sections.push(
      `产物：\n${artifacts
        .map((artifact) => `- ${artifact.label} -> ${artifact.path}`)
        .join('\n')}`,
    );
  }

  const conclusions = completedConclusions(session);
  if (conclusions.length > 0) {
    sections.push(
      `最近结论：\n${conclusions
        .map((message) => `- ${agentLabel(message.agent)}：${clip(flattenText(message.text), 360)}`)
        .join('\n')}`,
    );
  }

  return clip(sections.join('\n\n'), budget);
}

function stripMemoryLine(line: string): string {
  let text = line.trim();
  text = text.replace(/^>\s*/, '');
  text = text.replace(/^[-*+]\s+/, '');
  text = text.replace(/^\d+[.)、]\s*/, '');
  text = text.replace(/^\[[ xX]\]\s*/, '');
  text = text.replace(/<!--[\s\S]*?-->/g, ' ');
  text = text.replace(/^`+|`+$/g, '');
  text = text.replace(/^[$#>]\s*/, '');
  return flattenText(text);
}

function hasPersonalMemorySignal(text: string): boolean {
  return PERSONAL_HABIT_RE.test(text) || DURABLE_PREFERENCE_RE.test(text);
}

function isQuestionMemoryLine(text: string): boolean {
  return MEMORY_QUESTION_RE.test(text);
}

function isOneOffTaskMemoryLine(text: string): boolean {
  return MEMORY_ONE_OFF_TASK_RE.test(text);
}

function classifyMemorySuggestion(text: string): { category: MemoryCategory; reason: string } | null {
  // Only an explicit personal-habit/durable-preference signal qualifies. A
  // line that merely contains a command, a "必须/不要" constraint, an
  // architecture note or a convention is not a personal memory.
  if (!hasPersonalMemorySignal(text)) return null;
  return { category: 'preference', reason: '识别到你的个人习惯或长期偏好' };
}

function hasDurableMemorySignal(text: string): boolean {
  return hasPersonalMemorySignal(text);
}

function isEphemeralMemoryClause(text: string): boolean {
  if (!text) return true;
  if (EPHEMERAL_TASK_REPORT_RE.test(text)) return true;
  // A change summary is a one-off task record even when it also contains a
  // constraint word; it must not become a project-memory suggestion.
  if (FILE_DIFF_SUMMARY_RE.test(text)) return true;
  if (isOneOffTaskMemoryLine(text)) return true;
  // Long prose is only worth keeping when it encodes a clear personal habit or
  // durable preference; otherwise it is a status narrative.
  if (text.length > 180 && !hasDurableMemorySignal(text)) return true;
  return false;
}

function hasSuggestionPathList(line: string): boolean {
  const matches = line.match(MEMORY_SUGGESTION_PATH_TOKEN_RE);
  return matches !== null && matches.length >= 2;
}

function isCleanMemorySuggestionLine(line: string): boolean {
  if (!line || line.length > MEMORY_SUGGESTION_MAX_CHARS) return false;
  if (!isCleanDurableMemoryLine(line)) return false;
  if (hasSuggestionPathList(line)) return false;
  if (MEMORY_SUGGESTION_BUILD_RESULT_RE.test(line)) return false;
  if (line.length > 60 && (line.match(/[。！？!?；;，,]/g) ?? []).length >= 2) return false;
  return true;
}

function existingMemoryKeys(entries: readonly WorkspaceMemoryEntry[]): Set<string> {
  const keys = new Set<string>();
  for (const entry of entries) {
    if (!entry || typeof entry.text !== 'string') continue;
    const key = normalizeForCompare(entry.text);
    if (key) keys.add(key);
  }
  return keys;
}

/**
 * Deterministically extracts at most one short, durable personal habit or
 * explicit user preference from a completed user/assistant message.
 * Ephemeral task reports, status updates, file-diff summaries, build-result
 * numbers, path lists, long prose, generic commands/constraints/architecture
 * notes, questions and one-off task phrasing are never suggested. The whole
 * source line is rejected before clause splitting so a noisy status line cannot
 * smuggle a fragment into project memory. No model call is involved.
 */
export function extractMemorySuggestions(
  message: ChatMessage,
  existingEntries: WorkspaceMemoryEntry[],
): MemorySuggestion[] {
  if (!message || (message.role !== 'user' && message.role !== 'assistant')) return [];
  if (message.sourceUntrusted === true) return [];
  // Only assistant replies carry a completion status; an incomplete assistant
  // message must never become a memory.
  if (message.role === 'assistant' && message.status !== undefined && message.status !== 'completed') {
    return [];
  }
  if (flattenText(message.error)) return [];

  const existing = existingMemoryKeys(Array.isArray(existingEntries) ? existingEntries : []);
  const seen = new Set<string>();
  const suggestions: MemorySuggestion[] = [];
  const lines = typeof message.text === 'string' ? message.text.split(/\r?\n/) : [];

  for (const rawLine of lines) {
    if (suggestions.length >= MAX_MEMORY_SUGGESTIONS) break;
    const line = rawLine.trim();
    if (!line || /^```/.test(line) || /^#{1,6}\s/.test(line)) continue;
    if (/^\|?[\s:|-]+\|?$/.test(line)) continue;
    if (hasSuggestionPathList(line)) continue;
    // A question or a one-off task request is not a durable habit, even when it
    // happens to contain preference wording such as "以后".
    if (isQuestionMemoryLine(line) || isOneOffTaskMemoryLine(line)) continue;

    // Long, comma-heavy prose is a narrative, not a reusable rule. Do not
    // salvage one clause out of it.
    const clauseBreaks = (line.match(/[。！？!?；;，,]/g) ?? []).length;
    if (line.length > 60 && clauseBreaks >= 2) continue;

    // Reject the whole line when it carries any task-report, diff-summary,
    // build-result or other junk signal. Salvaging one clause from a status
    // narrative is exactly how noisy memory entries get created.
    if (!isCleanDurableMemoryLine(line)) continue;
    if (MEMORY_SUGGESTION_BUILD_RESULT_RE.test(line)) continue;
    if (isEphemeralMemoryClause(line)) continue;

    // At most one suggestion per source line: a single personal preference is
    // enough for one turn.
    let addedFromLine = false;
    const clauses = line.split(/[。；;，,]/).map((part) => stripMemoryLine(part));
    for (const clause of clauses) {
      if (addedFromLine || suggestions.length >= MAX_MEMORY_SUGGESTIONS) break;
      const text = clause.trim();
      if (text.length < 6 || text.length > MEMORY_SUGGESTION_MAX_CHARS) continue;
      if (isQuestionMemoryLine(text) || isOneOffTaskMemoryLine(text)) continue;
      if (!isCleanMemorySuggestionLine(text) || isEphemeralMemoryClause(text)) continue;

      const key = normalizeForCompare(text);
      if (!key || seen.has(key) || existing.has(key)) continue;

      const classified = classifyMemorySuggestion(text);
      if (!classified) continue;

      seen.add(key);
      suggestions.push({
        id: `msugg-${digest(key).slice(7, 15)}`,
        text,
        category: classified.category,
        reason: classified.reason,
      });
      addedFromLine = true;
    }
  }

  return suggestions;
}
