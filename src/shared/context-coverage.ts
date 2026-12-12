import type { AgentId, ChatMessage, ChatSession, ThreadSyncState } from './types';

export function isCompletedConversationMessage(message: ChatMessage): boolean {
  if (!message || (message.role !== 'user' && message.role !== 'assistant')) return false;
  if (message.status !== undefined && message.status !== 'completed') return false;
  return typeof message.text === 'string' && message.text.trim().length > 0;
}

export function isHandoffConversationMessage(message: ChatMessage): boolean {
  // Meeting pass notices carry no content worth replaying; keeping them out of
  // the sync backlog preserves context budget for substantive turns.
  if (!message || message.meetingPassed === true) return false;
  return isCompletedConversationMessage(message) ||
    (message.role === 'assistant' && message.interruptionReason === 'steered' &&
      typeof message.text === 'string' && message.text.trim().length > 0);
}

/**
 * The next assistant reply tells us which track actually handled a user turn.
 * A user prompt already answered by the target engine is not "missed" context.
 */
function nextAssistantAgent(messages: ChatMessage[], index: number): AgentId | undefined {
  for (let cursor = index + 1; cursor < messages.length; cursor += 1) {
    const next = messages[cursor];
    if (!next) continue;
    if (next.role === 'assistant') return next.interruptionReason === 'steered' ? undefined : next.agent;
    if (next.role === 'user') break;
  }
  return undefined;
}

function resolveStart(messages: ChatMessage[], lastSyncedCount?: number): number {
  if (typeof lastSyncedCount === 'number' && Number.isFinite(lastSyncedCount)) {
    return Math.max(0, Math.min(messages.length, Math.floor(lastSyncedCount)));
  }
  return 0;
}

function collectMissedMessages(messages: ChatMessage[], agent: AgentId, start: number): ChatMessage[] {
  const missed: ChatMessage[] = [];
  for (let index = start; index < messages.length; index += 1) {
    const message = messages[index];
    if (!isHandoffConversationMessage(message)) continue;
    if (message.role === 'assistant') {
      if (message.agent !== agent || message.interruptionReason === 'steered') missed.push(message);
      continue;
    }
    if (nextAssistantAgent(messages, index) === agent) continue;
    missed.push(message);
  }
  return missed;
}

function nextAssistantEngineSessionId(messages: ChatMessage[], index: number): string | undefined {
  for (let cursor = index + 1; cursor < messages.length; cursor += 1) {
    const next = messages[cursor];
    if (!next) continue;
    if (next.role === 'assistant') return next.interruptionReason === 'steered' ? undefined : next.engineSessionId;
    if (next.role === 'user') break;
  }
  return undefined;
}

/**
 * With a per-thread coverage ledger we trust the IDs rather than a positional
 * cursor: messages that were previously skipped because of truncation are
 * still delivered, and only IDs the native thread already covered (or produced
 * itself on this exact `engineSessionId`) are omitted.
 */
function collectUncoveredMessages(
  messages: ChatMessage[],
  coveredMessageIds: ReadonlySet<string>,
  engineSessionId?: string | null,
  targetAgent?: AgentId,
  lastCoveredIndex = -1,
  compactedWatermarkIndex?: number,
): ChatMessage[] {
  const missed: ChatMessage[] = [];
  const activeThreadId = engineSessionId?.trim() || '';
  const watermark =
    typeof compactedWatermarkIndex === 'number' && Number.isFinite(compactedWatermarkIndex)
      ? Math.trunc(compactedWatermarkIndex)
      : -1;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!isHandoffConversationMessage(message)) continue;
    // Messages folded into a compacted summary are intentionally not replayed.
    // This keeps the ledger bounded without letting evicted IDs regress to
    // "uncovered" and flood the next handoff.
    if (watermark >= 0 && index <= watermark) continue;
    if (coveredMessageIds.has(message.id)) continue;
    if (activeThreadId && message.interruptionReason !== 'steered') {
      if (message.role === 'assistant' && message.engineSessionId === activeThreadId) continue;
      if (message.role === 'user' && nextAssistantEngineSessionId(messages, index) === activeThreadId) {
        continue;
      }
      // Legacy pre-M1 messages (no engineSessionId saved) answered by the same
      // engine before or at lastCoveredIndex were already seen by this thread.
      if (targetAgent && index <= lastCoveredIndex) {
        if (message.role === 'assistant' && !message.engineSessionId && message.agent === targetAgent) {
          continue;
        }
        if (
          message.role === 'user' &&
          !nextAssistantEngineSessionId(messages, index) &&
          nextAssistantAgent(messages, index) === targetAgent
        ) {
          continue;
        }
      }
    }
    missed.push(message);
  }
  return missed;
}

type ThreadCoverage = {
  engineSessionId?: string | null;
  threadSyncState?: ThreadSyncState | null;
  lastSyncedCount?: number;
};

export function getThreadCoverage(
  session: ChatSession,
  agent: AgentId,
  engineSessionId = session.engineSessions[agent] ?? null,
): ThreadCoverage {
  if (engineSessionId && !session.threadSyncStates) {
    return { lastSyncedCount: session.contextCursors?.[agent] };
  }

  const state = engineSessionId ? session.threadSyncStates?.[engineSessionId] : undefined;
  const threadSyncState = state?.agent === agent ? state : undefined;
  if (!threadSyncState && !engineSessionId) {
    // A fresh native thread created by compactEngineThread must inherit the
    // latest checkpoint boundary; otherwise the pre-compaction history replays
    // in full even though it is already represented in the Blackboard.
    const latestToIndex = (session.blackboard?.checkpoints ?? []).reduce(
      (max, checkpoint) =>
        typeof checkpoint.toIndex === 'number' && Number.isFinite(checkpoint.toIndex)
          ? Math.max(max, Math.trunc(checkpoint.toIndex))
          : max,
      -1,
    );
    if (latestToIndex >= 0) {
      return {
        engineSessionId,
        threadSyncState: {
          agent,
          coveredMessageIds: [],
          lastCoveredIndex: -1,
          compactedWatermarkIndex: latestToIndex,
          updatedAt: session.blackboard?.updatedAt ?? new Date().toISOString(),
        },
      };
    }
  }
  return { engineSessionId, threadSyncState };
}

export function getContextBacklog(
  messages: ChatMessage[],
  agent: AgentId,
  coverage: ThreadCoverage,
): { start: number; missed: ChatMessage[] } {
  const state = coverage.threadSyncState;
  if (state || coverage.engineSessionId !== undefined) {
    return {
      start: 0,
      missed: collectUncoveredMessages(
        messages,
        new Set(state?.coveredMessageIds ?? []),
        coverage.engineSessionId,
        agent,
        state?.lastCoveredIndex,
        state?.compactedWatermarkIndex,
      ),
    };
  }

  const start = resolveStart(messages, coverage.lastSyncedCount);
  return { start, missed: collectMissedMessages(messages, agent, start) };
}

export function computeBehindCount(
  messages: ChatMessage[],
  agent: AgentId,
  lastSyncedCount?: number,
): number {
  return getContextBacklog(Array.isArray(messages) ? messages : [], agent, { lastSyncedCount }).missed.length;
}

export function computeThreadBehindCount(
  opts: ThreadCoverage & { messages: ChatMessage[]; agent: AgentId },
): number {
  return getContextBacklog(Array.isArray(opts.messages) ? opts.messages : [], opts.agent, opts).missed.length;
}
