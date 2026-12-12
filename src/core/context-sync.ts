import { AGENT_LABELS } from '../shared/agents';
import type {
  AgentId,
  ChatMessage,
  ContextReceipt,
  LosslessMessagePointer,
  MeetingQuotePreview,
  ThreadSyncState,
} from '../shared/types';
import { getContextBacklog, isHandoffConversationMessage } from '../shared/context-coverage';
import { digest, nowIso } from './fsjson';

export { computeBehindCount, computeThreadBehindCount } from '../shared/context-coverage';

export interface ContextSyncCursor {
  /** Number of messages in ChatSession.messages already seen by each engine */
  lastSyncedCount: Partial<Record<AgentId, number>>;
}

export interface ContextDeltaSummary {
  agent: AgentId;
  behindCount: number;
  capsuleText: string;
  receipt?: ContextReceipt;
}

export interface SharedContextCapsuleResult {
  capsuleText: string;
  receipt: ContextReceipt;
}



export const MEETING_INITIAL_WINDOW = 16;

const DEFAULT_MAX_CHARS = 4800;
const DEFAULT_SHARED_CONTEXT_MAX_CHARS = 5200;
const RECENT_MESSAGE_ALLOWANCE = 2200;
const RECENT_MESSAGE_ALLOWANCE_SMALL_BUDGET = 360;
const OLDER_MESSAGE_ALLOWANCE = 480;
const SMALL_BUDGET_THRESHOLD = 1800;
const SHARED_CONTEXT_HEADER =
  '[Shared pre-Council context — identical for all participants; Round 1 proposals remain isolated]';
const SYNC_FOOTER = '[请基于以上同步背景直接回答用户下面的最新指示，无需复述本摘要]';
const MEETING_SYNC_FOOTER =
  '[请基于以上群聊新增记录直接参与讨论，聚焦新观点与回应，无需复述前文]';
const LOSSLESS_FOOTER_HINT =
  '[部分消息已压缩为摘要；完整原文已保存在上述路径，如需精确细节可按需读取对应无损原文文件]';

function agentLabel(agent: AgentId | undefined): string {
  if (!agent) return '助手';
  return AGENT_LABELS[agent];
}

function flattenText(text: string): string {
  return String(text).replace(/\s+/g, ' ').trim();
}

function truncateText(text: string, max: number): string {
  if (max <= 0) return '';
  if (text.length <= max) return text;
  if (max === 1) return '…';
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

function summarizeMessageExtras(message: ChatMessage): string {
  const parts: string[] = [];
  const subtasks = Array.isArray(message.subtasks) ? message.subtasks : [];
  if (subtasks.length > 0) {
    const items = subtasks.slice(0, 3).map((subtask) => {
      const status =
        subtask.status === 'completed'
          ? '完成'
          : subtask.status === 'failed'
            ? '失败'
            : subtask.status === 'running'
              ? '进行中'
              : '';
      return `${agentLabel(subtask.agent)}:${flattenText(subtask.title)}${status ? `(${status})` : ''}`;
    });
    parts.push(`子任务 ${items.join('；')}`);
  }

  const entries = Array.isArray(message.councilEntries) ? message.councilEntries : [];
  if (entries.length > 0 || message.councilPhase) {
    const stanceSummary = entries
      .filter((entry) => entry.phase === 'propose')
      .slice(0, 4)
      .map((entry) => `${agentLabel(entry.agent)} ${entry.stance}`)
      .join('，');
    const verdict =
      message.councilConverged === true ? '已收敛' : message.councilConverged === false ? '未收敛' : '';
    const chair = message.councilChair ? `主席 ${agentLabel(message.councilChair)}` : '';
    const details = [chair, verdict, stanceSummary].filter((part) => part.length > 0).join('；');
    if (details) parts.push(`议会 ${details}`);
  }

  return parts.join(' ');
}

function formatQuotePrefix(preview: MeetingQuotePreview | undefined): string {
  if (!preview) return '';
  const author =
    flattenText(preview.author) || (preview.agent ? agentLabel(preview.agent) : '用户');
  const excerpt = truncateText(flattenText(preview.excerpt), 80);
  if (!excerpt) return '';
  return `(回复 ${author}: "${excerpt}") `;
}

function formatMissedMessageDetailed(
  message: ChatMessage,
  maxChars: number,
): { text: string; clipped: boolean } {
  const prefix = `[${message.role === 'user' ? '用户' : agentLabel(message.agent)}] `;
  const body = `${formatQuotePrefix(message.replyToPreview)}${flattenText(message.text)}`;
  const extras = summarizeMessageExtras(message);
  const room = Math.max(0, maxChars - prefix.length);
  if (!extras) {
    const clippedBody = truncateText(body, room);
    return { text: `${prefix}${clippedBody}`, clipped: clippedBody.length < body.length };
  }
  const extrasRoom = Math.min(extras.length, Math.max(0, Math.floor(room / 2)));
  const clippedExtras = truncateText(extras, extrasRoom);
  const textRoom = Math.max(0, room - clippedExtras.length - 1);
  const clippedBody = truncateText(body, textRoom);
  return {
    text: `${prefix}${clippedBody}${clippedBody && clippedExtras ? ' ' : ''}${clippedExtras}`,
    clipped: clippedBody.length < body.length || clippedExtras.length < extras.length,
  };
}

/**
 * Builds a compact Chinese handoff preamble for the target engine. Returns an
 * empty capsule when there is nothing new to hand off, keeping same-engine
 * turns at zero extra token cost.
 */
export function buildContextHandoffCapsule(opts: {
  messages: ChatMessage[];
  targetAgent: AgentId;
  lastSyncedCount?: number;
  pinnedContext?: string;
  workspaceMemoryText?: string;
  workspaceMemoryDigest?: string;
  workspaceMemoryCount?: number;
  blackboardText?: string;
  blackboardCheckpointCount?: number;
  referencedSessionsText?: string;
  referencedSessionIds?: string[];
  attachmentCount?: number;
  maxChars?: number;
  sessionId?: string;
  source?: 'direct' | 'lead' | 'meeting';
  engineSessionId?: string | null;
  threadSyncState?: ThreadSyncState | null;
  /**
   * Highest session index already folded into a compacted summary. Fresh
   * threads created after `compactEngineThread` pass the latest checkpoint
   * boundary here so compacted early history is never replayed.
   */
  compactedWatermarkIndex?: number;
  /**
   * Resolves the lossless full-text artifact for a clipped message. Falls back
   * to `message.artifactPath`; when neither exists the summary is still marked
   * `summary_with_pointer` but no pointer line is rendered.
   */
  resolveArtifactPath?: (message: ChatMessage) => string | undefined;
}): ContextDeltaSummary {
  const messages = Array.isArray(opts.messages) ? opts.messages : [];
  const targetAgent = opts.targetAgent;
  const budget =
    typeof opts.maxChars === 'number' && Number.isFinite(opts.maxChars)
      ? Math.max(0, Math.floor(opts.maxChars))
      : DEFAULT_MAX_CHARS;
  const pinned = typeof opts.pinnedContext === 'string' ? flattenText(opts.pinnedContext) : '';
  const workspaceMemory =
    typeof opts.workspaceMemoryText === 'string' ? opts.workspaceMemoryText.trim() : '';
  const workspaceMemoryDigest =
    workspaceMemory && typeof opts.workspaceMemoryDigest === 'string' && opts.workspaceMemoryDigest
      ? opts.workspaceMemoryDigest
      : workspaceMemory
        ? digest(workspaceMemory)
        : '';
  const blackboard = typeof opts.blackboardText === 'string' ? opts.blackboardText.trim() : '';
  const referencedSessions =
    typeof opts.referencedSessionsText === 'string' ? opts.referencedSessionsText.trim() : '';
  const referencedSessionIds = Array.isArray(opts.referencedSessionIds)
    ? opts.referencedSessionIds.filter((id) => typeof id === 'string' && id.trim().length > 0)
    : [];
  const threadSyncState = opts.threadSyncState ?? null;
  const explicitWatermark =
    typeof opts.compactedWatermarkIndex === 'number' &&
    Number.isFinite(opts.compactedWatermarkIndex)
      ? Math.trunc(opts.compactedWatermarkIndex)
      : -1;
  const effectiveThreadSyncState =
    threadSyncState ??
    (explicitWatermark >= 0
      ? {
          agent: targetAgent,
          coveredMessageIds: [],
          lastCoveredIndex: -1,
          compactedWatermarkIndex: explicitWatermark,
          updatedAt: nowIso(),
        }
      : null);
  const freshThread = opts.engineSessionId === null;
  const isMeeting = opts.source === 'meeting';

  const { start, missed: backlogMissed } = getContextBacklog(messages, targetAgent, {
    ...opts,
    threadSyncState: effectiveThreadSyncState,
  });
  let missed = backlogMissed;
  let watermarkDropped = 0;
  if (isMeeting && missed.length > MEETING_INITIAL_WINDOW) {
    const coveredMessageIds =
      effectiveThreadSyncState && Array.isArray(effectiveThreadSyncState.coveredMessageIds)
        ? effectiveThreadSyncState.coveredMessageIds
        : [];
    // A thread that already covered meeting messages is continuing an existing
    // group chat, so it still receives the full backlog. Fresh/legacy handoffs
    // from a long direct conversation only need the recent meeting waterline.
    const isLongHistoryMeetingEntry =
      !threadSyncState ||
      !messages.some(
        (message) =>
          message.mode === 'meeting' && coveredMessageIds.includes(message.id),
      );
    if (isLongHistoryMeetingEntry) {
      const kept = missed.slice(-MEETING_INITIAL_WINDOW);
      watermarkDropped = missed.length - kept.length;
      missed = kept;
    }
  }
  const keptMissedCount = missed.length;
  const behindCount = keptMissedCount + watermarkDropped;
  const watermarkNote =
    watermarkDropped > 0
      ? `[更早的 ${watermarkDropped} 条历史消息已由会话黑板与检查点承接，聚焦以下最近对话]`
      : '';
  const scannedRange = { startIndex: start, endIndex: messages.length };

  const makeReceipt = (params: {
    capsuleText: string;
    includedMessageIds: string[];
    omittedCount: number;
    pinnedIncluded: boolean;
    coverageStates?: Record<string, 'full' | 'summary_with_pointer'>;
    losslessPointers?: LosslessMessagePointer[];
    pinnedDigest?: string;
    workspaceMemoryDigest?: string;
    workspaceMemoryCount?: number;
    blackboardIncluded?: boolean;
    checkpointCount?: number;
    truncated: boolean;
    truncationReasons: string[];
  }): ContextReceipt => ({
    source: opts.source ?? 'direct',
    sessionId: opts.sessionId,
    totalSessionMessages: messages.length,
    scannedRange,
    includedMessageIds: params.includedMessageIds,
    omittedCount: params.omittedCount,
    pinnedIncluded: params.pinnedIncluded,
    ...(params.coverageStates && Object.keys(params.coverageStates).length > 0
      ? { coverageStates: params.coverageStates }
      : {}),
    ...(params.losslessPointers && params.losslessPointers.length > 0
      ? { losslessPointers: params.losslessPointers }
      : {}),
    ...(params.pinnedDigest ? { pinnedDigest: params.pinnedDigest } : {}),
    ...(params.workspaceMemoryDigest ? { workspaceMemoryDigest: params.workspaceMemoryDigest } : {}),
    ...(params.workspaceMemoryCount ? { workspaceMemoryCount: params.workspaceMemoryCount } : {}),
    ...(referencedSessionIds.length > 0 ? { referencedSessionIds } : {}),
    ...(params.blackboardIncluded ? { blackboardIncluded: true } : {}),
    ...(params.checkpointCount ? { checkpointCount: params.checkpointCount } : {}),
    ...(opts.attachmentCount ? { attachmentCount: opts.attachmentCount } : {}),
    truncated: params.truncated,
    truncationReasons: params.truncationReasons,
    deliveredChars: params.capsuleText.length,
    budgetChars: budget,
    capsuleDigest: digest(params.capsuleText),
    deliveredTo: [targetAgent],
    createdAt: nowIso(),
  });

  const pinnedAlreadyDelivered =
    pinned.length > 0 &&
    effectiveThreadSyncState !== null &&
    typeof effectiveThreadSyncState.pinnedDigest === 'string' &&
    digest(pinned) === effectiveThreadSyncState.pinnedDigest;
  const pinnedPending = pinned.length > 0 && !pinnedAlreadyDelivered;

  const memoryAlreadyDelivered =
    workspaceMemory.length > 0 &&
    effectiveThreadSyncState !== null &&
    typeof effectiveThreadSyncState.workspaceMemoryDigest === 'string' &&
    workspaceMemoryDigest === effectiveThreadSyncState.workspaceMemoryDigest;
  const memoryPending = workspaceMemory.length > 0 && !memoryAlreadyDelivered;

  // Include structured blackboard on cross-engine handoffs or fresh threads (not
  // redundant same-thread turns with 0 missed messages).
  const blackboardPending = blackboard.length > 0 && (behindCount > 0 || freshThread);
  const referencedPending = referencedSessions.length > 0;

  if (behindCount === 0 && !pinnedPending && !memoryPending && !blackboardPending && !referencedPending) {
    return {
      agent: targetAgent,
      behindCount: 0,
      capsuleText: '',
      receipt: makeReceipt({
        capsuleText: '',
        includedMessageIds: [],
        omittedCount: 0,
        pinnedIncluded: false,
        truncated: false,
        truncationReasons: [],
      }),
    };
  }
  if (budget <= 0) {
    const reasons: string[] = [];
    if (behindCount > 0) reasons.push(`older_messages_omitted:${behindCount}`);
    if (watermarkDropped > 0) reasons.push(`meeting_watermark_capped:${watermarkDropped}`);
    if (pinnedPending) reasons.push('pinned_context_clipped');
    reasons.push('capsule_budget_reached');
    return {
      agent: targetAgent,
      behindCount,
      capsuleText: '',
      receipt: makeReceipt({
        capsuleText: '',
        includedMessageIds: [],
        omittedCount: behindCount,
        pinnedIncluded: false,
        truncated: true,
        truncationReasons: reasons,
      }),
    };
  }

  // Static workspace memory stays outside the volatile handoff budget so it
  // sits cleanly at the very front of the prompt (maximizing Prompt Cache hit
  // rate) without starving recent conversation handoff lines.
  const staticMemoryBlock = memoryPending ? workspaceMemory : '';
  const referencedBlock = referencedPending ? referencedSessions : '';
  const blackboardBlock = blackboardPending ? blackboard : '';

  const header =
    behindCount > 0
      ? isMeeting
        ? `[会议群聊新增消息：自你上次发言以来新增 ${behindCount} 条发言]`
        : `[跨轨道上下文同步：你在本会话中错过了最近 ${behindCount} 条其他轨道的对话，摘要如下]`
      : '';
  // Reserve room for the pointer footer only when a clipped message could
  // actually expose a lossless artifact; tiny-budget behavior stays identical.
  const hasLosslessCandidates = missed.some(
    (message) => Boolean(message.artifactPath || opts.resolveArtifactPath?.(message)),
  );
  const baseFooter = isMeeting ? MEETING_SYNC_FOOTER : SYNC_FOOTER;
  const footer = hasLosslessCandidates
    ? `${baseFooter}\n${LOSSLESS_FOOTER_HINT}`
    : baseFooter;

  let pinnedBlock = '';
  let pinnedClipped = false;
  if (pinnedPending) {
    const pinnedHeading = '[会话固定背景]\n';
    const pinnedAllowance =
      behindCount > 0
        ? Math.max(0, Math.floor(budget * 0.45))
        : Math.max(0, budget - SYNC_FOOTER.length - 2);
    const contentMax = Math.max(0, pinnedAllowance - pinnedHeading.length);
    const clippedPinned = truncateText(pinned, contentMax);
    if (clippedPinned) {
      pinnedBlock = `${pinnedHeading}${clippedPinned}`.trimEnd();
      pinnedClipped = clippedPinned.length < pinned.length;
    } else {
      pinnedClipped = true;
    }
  }

  if (behindCount === 0 && !pinnedBlock && !staticMemoryBlock && !blackboardBlock && !referencedBlock) {
    // The only pending content is pinned background that cannot fit: return an
    // empty capsule instead of a footer-only prompt.
    const reasons = pinnedClipped ? ['pinned_context_clipped', 'capsule_budget_reached'] : [];
    return {
      agent: targetAgent,
      behindCount,
      capsuleText: '',
      receipt: makeReceipt({
        capsuleText: '',
        includedMessageIds: [],
        omittedCount: 0,
        pinnedIncluded: false,
        truncated: reasons.length > 0,
        truncationReasons: reasons,
      }),
    };
  }

  const fixedLength =
    (pinnedBlock ? pinnedBlock.length + 2 : 0) +
    (watermarkNote ? watermarkNote.length + 2 : 0) +
    (header ? header.length + 2 : 0) +
    footer.length +
    2;
  const bodyBudget = Math.max(0, budget - fixedLength);

  const timeline = projectGuidanceTimeline(messages.filter(Boolean));
  const rowsByMessageId = new Map<string, TimelineMessage[]>();
  for (const row of timeline) {
    if (!row.text?.trim() && !row.replyToPreview && !summarizeMessageExtras(row)) continue;
    const id = row.sourceMessageId ?? row.id;
    const rows = rowsByMessageId.get(id) ?? [];
    rows.push(row);
    rowsByMessageId.set(id, rows);
  }
  const formatRows = (rows: TimelineMessage[], allowance: number) => {
    const full = rows.map((row) => formatMissedMessageDetailed(row, Number.POSITIVE_INFINITY));
    if (full.map((entry) => entry.text).join('\n').length <= allowance) return full;
    const entries: typeof full = [];
    let room = allowance - rows.length + 1;
    for (const [index, row] of rows.entries()) {
      const prefix = `[${row.role === 'user' ? '用户' : agentLabel(row.agent)}] `;
      const share = Math.floor(room / (rows.length - index));
      if (share <= prefix.length) return undefined;
      const entry = formatMissedMessageDetailed(row, share);
      if (!entry.text.slice(prefix.length).replace(/…+$/, '').trim()) return undefined;
      entries.push(entry);
      room -= entry.text.length;
    }
    return entries;
  };
  const rendered = new Map<TimelineMessage, string>();
  const includedMessageIds: string[] = [];
  const coverageStates: Record<string, 'full' | 'summary_with_pointer'> = {};
  const losslessPointers: LosslessMessagePointer[] = [];
  let remainingBody = bodyBudget;
  for (let index = missed.length - 1; index >= 0; index -= 1) {
    const message = missed[index];
    const rows = rowsByMessageId.get(message.id);
    if (!rows?.length) continue;
    const rank = missed.length - 1 - index;
    const separator = rendered.size > 0 ? 1 : 0;
    const tier =
      rank < 2
        ? budget >= SMALL_BUDGET_THRESHOLD
          ? RECENT_MESSAGE_ALLOWANCE
          : RECENT_MESSAGE_ALLOWANCE_SMALL_BUDGET
        : OLDER_MESSAGE_ALLOWANCE;
    const available = remainingBody - separator;
    const allowance = Math.min(tier, available);
    const entries = formatRows(rows, allowance);
    if (!entries) break;
    const clipped = entries.some((entry) => entry.clipped);
    let lines = entries.map((entry) => entry.text);
    const artifactPath = clipped ? message.artifactPath || opts.resolveArtifactPath?.(message) : undefined;
    if (artifactPath) {
      const totalChars = flattenText(message.text).length;
      const suffix = ` [完整原文共${totalChars}字: ${artifactPath}]`;
      const withPointer = lines.join('\n').length + suffix.length <= available
        ? entries
        : formatRows(rows, Math.min(allowance, available - suffix.length));
      if (withPointer) {
        lines = withPointer.map((entry) => entry.text);
        lines[lines.length - 1] += suffix;
        losslessPointers.push({ messageId: message.id, path: artifactPath, totalChars });
      }
    }
    for (const [index, row] of rows.entries()) rendered.set(row, lines[index]);
    coverageStates[message.id] = clipped ? 'summary_with_pointer' : 'full';
    includedMessageIds.push(message.id);
    remainingBody -= lines.join('\n').length + separator;
  }
  includedMessageIds.reverse();
  losslessPointers.reverse();

  const body = timeline.flatMap((row) => rendered.get(row) ?? []).join('\n');
  const bodyClipped = includedMessageIds.some((id) => coverageStates[id] === 'summary_with_pointer');
  const omittedCount =
    Math.max(0, keptMissedCount - includedMessageIds.length) + watermarkDropped;
  const resolvedFooter = losslessPointers.length > 0 ? footer : baseFooter;

  // Dynamic handoff section stays within `budget` (preserving exact M1 behavior)
  const dynamicSections = [pinnedBlock, watermarkNote, header, body, resolvedFooter].filter(
    (section) => section.length > 0,
  );
  let dynamicCapsule =
    behindCount > 0 || pinnedBlock
      ? dynamicSections.join('\n\n')
      : '';
  let capsuleClipped = false;
  if (dynamicCapsule.length > budget) {
    dynamicCapsule = truncateText(dynamicCapsule, budget);
    capsuleClipped = true;
  }

  // Static workspace memory goes FIRST (Prompt Cache friendly), then structured
  // blackboard, then explicit @session pulls, then dynamic handoff tail.
  const allSections = [staticMemoryBlock, blackboardBlock, referencedBlock, dynamicCapsule].filter(
    (section) => section.length > 0,
  );
  const capsuleText = allSections.join('\n\n');

  const reasons: string[] = [];
  if (omittedCount > 0) reasons.push(`older_messages_omitted:${omittedCount}`);
  if (watermarkDropped > 0) reasons.push(`meeting_watermark_capped:${watermarkDropped}`);
  if (bodyClipped) reasons.push('message_clipped');
  if (pinnedClipped) reasons.push('pinned_context_clipped');
  if (omittedCount > 0 || watermarkDropped > 0 || bodyClipped || pinnedClipped || capsuleClipped) {
    reasons.push('capsule_budget_reached');
  }

  return {
    agent: targetAgent,
    behindCount,
    capsuleText,
    receipt: makeReceipt({
      capsuleText,
      includedMessageIds,
      omittedCount,
      pinnedIncluded: pinnedBlock.length > 0,
      ...(includedMessageIds.length > 0 ? { coverageStates } : {}),
      ...(losslessPointers.length > 0 ? { losslessPointers } : {}),
      ...(pinnedBlock.length > 0 && !pinnedClipped && pinned ? { pinnedDigest: digest(pinned) } : {}),
      ...(staticMemoryBlock ? { workspaceMemoryDigest, workspaceMemoryCount: opts.workspaceMemoryCount ?? 1 } : {}),
      ...(blackboardBlock
        ? { blackboardIncluded: true, checkpointCount: opts.blackboardCheckpointCount ?? 0 }
        : {}),
      truncated: reasons.length > 0,
      truncationReasons: reasons,
    }),
  };
}

import { projectGuidanceTimeline, type TimelineMessage } from '../shared/guidance-timeline';

function normalizePinnedContext(pinnedContext?: string): string {
  return typeof pinnedContext === 'string' ? flattenText(pinnedContext) : '';
}

/**
 * Builds the shared pre-Council capsule delivered identically to every
 * participant. Round 1 proposals remain isolated; this only carries the
 * session background so a fresh Council does not lose the latest topic.
 *
 * The newest messages win the budget: they are selected newest-first and then
 * rendered in chronological order, so older turns cannot crowd out the topic
 * that was just being discussed.
 */
export function buildSharedCouncilContextCapsule(opts: {
  sessionId?: string;
  messages: ChatMessage[];
  participants: AgentId[];
  pinnedContext?: string;
  workspaceMemoryText?: string;
  workspaceMemoryDigest?: string;
  workspaceMemoryCount?: number;
  blackboardText?: string;
  blackboardCheckpointCount?: number;
  referencedSessionsText?: string;
  referencedSessionIds?: string[];
  attachmentCount?: number;
  maxChars?: number;
  /**
   * Resolves the lossless full-text artifact for a clipped message. Falls back
   * to `message.artifactPath`.
   */
  resolveArtifactPath?: (message: ChatMessage) => string | undefined;
}): SharedContextCapsuleResult {
  const messages = Array.isArray(opts.messages) ? opts.messages : [];
  const participants = Array.isArray(opts.participants) ? [...opts.participants] : [];
  const budget =
    typeof opts.maxChars === 'number' && Number.isFinite(opts.maxChars)
      ? Math.max(0, Math.floor(opts.maxChars))
      : DEFAULT_SHARED_CONTEXT_MAX_CHARS;
  const pinned = normalizePinnedContext(opts.pinnedContext);
  const workspaceMemory =
    typeof opts.workspaceMemoryText === 'string' ? opts.workspaceMemoryText.trim() : '';
  const workspaceMemoryDigest =
    workspaceMemory && typeof opts.workspaceMemoryDigest === 'string' && opts.workspaceMemoryDigest
      ? opts.workspaceMemoryDigest
      : workspaceMemory
        ? digest(workspaceMemory)
        : '';
  const blackboard = typeof opts.blackboardText === 'string' ? opts.blackboardText.trim() : '';
  const referencedSessions =
    typeof opts.referencedSessionsText === 'string' ? opts.referencedSessionsText.trim() : '';
  const referencedSessionIds = Array.isArray(opts.referencedSessionIds)
    ? opts.referencedSessionIds.filter((id) => typeof id === 'string' && id.trim().length > 0)
    : [];
  const eligible = messages.filter(isHandoffConversationMessage);
  const scannedRange = { startIndex: 0, endIndex: messages.length };

  const finish = (params: {
    capsuleText: string;
    includedMessageIds: string[];
    omittedCount: number;
    pinnedIncluded: boolean;
    coverageStates?: Record<string, 'full' | 'summary_with_pointer'>;
    losslessPointers?: LosslessMessagePointer[];
    truncated: boolean;
    truncationReasons: string[];
  }): SharedContextCapsuleResult => ({
    capsuleText: params.capsuleText,
    receipt: {
      source: 'council',
      sessionId: opts.sessionId,
      totalSessionMessages: messages.length,
      scannedRange,
      includedMessageIds: params.includedMessageIds,
      omittedCount: params.omittedCount,
      pinnedIncluded: params.pinnedIncluded,
      ...(params.coverageStates && Object.keys(params.coverageStates).length > 0
        ? { coverageStates: params.coverageStates }
        : {}),
      ...(params.losslessPointers && params.losslessPointers.length > 0
        ? { losslessPointers: params.losslessPointers }
        : {}),
      ...(workspaceMemory ? { workspaceMemoryDigest, workspaceMemoryCount: opts.workspaceMemoryCount ?? 1 } : {}),
      ...(referencedSessionIds.length > 0 ? { referencedSessionIds } : {}),
      ...(blackboard ? { blackboardIncluded: true, checkpointCount: opts.blackboardCheckpointCount ?? 0 } : {}),
      ...(opts.attachmentCount ? { attachmentCount: opts.attachmentCount } : {}),
      truncated: params.truncated,
      truncationReasons: params.truncationReasons,
      deliveredChars: params.capsuleText.length,
      budgetChars: budget,
      capsuleDigest: digest(params.capsuleText),
      deliveredTo: participants,
      round1PeerIsolated: true,
      createdAt: nowIso(),
    },
  });

  if (eligible.length === 0 && !pinned && !workspaceMemory && !blackboard && !referencedSessions) {
    return finish({
      capsuleText: '',
      includedMessageIds: [],
      omittedCount: 0,
      pinnedIncluded: false,
      truncated: false,
      truncationReasons: [],
    });
  }

  if (budget <= 0) {
    const reasons: string[] = [];
    if (eligible.length > 0) reasons.push(`older_messages_omitted:${eligible.length}`);
    if (pinned) reasons.push('pinned_context_clipped');
    reasons.push('capsule_budget_reached');
    return finish({
      capsuleText: '',
      includedMessageIds: [],
      omittedCount: eligible.length,
      pinnedIncluded: false,
      truncated: true,
      truncationReasons: reasons,
    });
  }

  // The header is useful but not worth starving the actual conversation for.
  const header = budget >= SHARED_CONTEXT_HEADER.length + 80 ? SHARED_CONTEXT_HEADER : '';
  const usable = Math.max(0, budget - (header ? header.length + 2 : 0));

  let pinnedBlock = '';
  let pinnedClipped = false;
  if (pinned) {
    const pinnedHeading = '[会话固定背景]\n';
    // Leave the majority of the budget to the latest conversation when the
    // pinned background is oversized.
    const pinnedAllowance =
      eligible.length > 0 ? Math.max(0, Math.floor(usable * 0.6)) : usable;
    const contentMax = Math.max(0, pinnedAllowance - pinnedHeading.length);
    const clippedPinned = truncateText(pinned, contentMax);
    if (clippedPinned) {
      pinnedBlock = `${pinnedHeading}${clippedPinned}`;
      pinnedClipped = clippedPinned.length < pinned.length;
    } else {
      pinnedClipped = true;
    }
  }

  const messageBudget = Math.max(0, usable - (pinnedBlock ? pinnedBlock.length + 2 : 0));
  const selected: ChatMessage[] = [];
  const selectedLines: string[] = [];
  const coverageStates: Record<string, 'full' | 'summary_with_pointer'> = {};
  const losslessPointers: LosslessMessagePointer[] = [];
  let selectedCost = 0;
  let messageClipped = false;

  for (let index = eligible.length - 1; index >= 0; index -= 1) {
    const message = eligible[index];
    if (!message) continue;
    const prefix = `[${message.role === 'user' ? '用户' : agentLabel(message.agent)}] `;
    const bodyText = flattenText(message.text);
    const fullLine = `${prefix}${bodyText}`;
    const needed = selected.length === 0 ? fullLine.length : fullLine.length + 1;

    if (selectedCost + needed <= messageBudget) {
      selected.push(message);
      selectedLines.push(fullLine);
      coverageStates[message.id] = 'full';
      selectedCost += needed;
      continue;
    }

    if (selected.length === 0) {
      const artifactPath = message.artifactPath || opts.resolveArtifactPath?.(message);
      let suffix = '';
      let clippedBody = messageBudget > prefix.length
        ? truncateText(bodyText, messageBudget - prefix.length)
        : '';
      if (clippedBody.length < bodyText.length && artifactPath) {
        const candidateSuffix = ` [完整原文共${bodyText.length}字: ${artifactPath}]`;
        const candidateRoom = messageBudget - prefix.length - candidateSuffix.length;
        const candidateBody = candidateRoom > 0 ? truncateText(bodyText, candidateRoom) : '';
        // Only spend budget on the pointer when the summary still says something.
        if (candidateBody.replace(/…+$/, '').trim().length > 0) {
          suffix = candidateSuffix;
          clippedBody = candidateBody;
        }
      }
      const meaningfulBody = clippedBody.replace(/…+$/, '').trim();
      if (meaningfulBody.length > 0) {
        const clipped = clippedBody.length < bodyText.length;
        selected.push(message);
        selectedLines.push(`${prefix}${clippedBody}${suffix}`);
        coverageStates[message.id] = clipped ? 'summary_with_pointer' : 'full';
        if (clipped && artifactPath) {
          losslessPointers.push({
            messageId: message.id,
            path: artifactPath,
            totalChars: bodyText.length,
          });
        }
        messageClipped = clipped;
      }
    }
    break;
  }

  selected.reverse();
  selectedLines.reverse();
  losslessPointers.reverse();
  const body = selectedLines.join('\n');
  const includedMessageIds = selected.map((message) => message.id);
  const omittedCount = Math.max(0, eligible.length - includedMessageIds.length);

  const sections = [header, pinnedBlock, body].filter((section) => section.length > 0);
  let dynamicCapsule = sections.join('\n\n');
  let capsuleClipped = false;
  if (dynamicCapsule.length > budget) {
    dynamicCapsule = truncateText(dynamicCapsule, budget);
    capsuleClipped = true;
  }

  const fullSections = [workspaceMemory, blackboard, referencedSessions, dynamicCapsule].filter(
    (section) => section.length > 0,
  );
  const capsuleText = fullSections.join('\n\n');

  const reasons: string[] = [];
  if (omittedCount > 0) reasons.push(`older_messages_omitted:${omittedCount}`);
  if (messageClipped) reasons.push('message_clipped');
  if (pinnedClipped) reasons.push('pinned_context_clipped');
  if (omittedCount > 0 || messageClipped || pinnedClipped || capsuleClipped) {
    reasons.push('capsule_budget_reached');
  }

  return finish({
    capsuleText,
    includedMessageIds,
    omittedCount,
    pinnedIncluded: pinnedBlock.length > 0,
    ...(includedMessageIds.length > 0 ? { coverageStates } : {}),
    ...(losslessPointers.length > 0 ? { losslessPointers } : {}),
    truncated: reasons.length > 0,
    truncationReasons: reasons,
  });
}

/** Prefixes the latest user instruction with the handoff capsule when present. */
export function prependContextCapsule(prompt: string, capsuleText: string): string {
  return capsuleText ? `${capsuleText}\n\n---\n用户最新指示：\n${prompt}` : prompt;
}
