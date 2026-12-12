import { mergeWorkerRouting } from '../shared/worker-routing';
import { AGENT_IDS } from '../shared/agents';
import { existsSync, readdirSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import type {
  AgentId,
  AppConfig,
  EngineConnectionMode,
  ChatMessage,
  ChatSession,
  ExternalImportMode,
  SessionBlackboard,
  SessionMetaPatch,
  SessionPreferences,
  SessionSummary,
  ThreadSyncState,
} from '../shared/types';
import { buildDeterministicCheckpoint, createEmptyBlackboard } from './blackboard';
import { restoreCodexImageOutputs } from './codex-image-output';
import { engineProfilePath } from './engine-profile';
import { ensureDir, newId, nowIso, readJson, writeJsonAtomic } from './fsjson';

type CoverageState = 'full' | 'summary_with_pointer';

function migrateEngineBindings(session: ChatSession): boolean {
  if (session.engineProfileVersion === 1) return false;
  const external = new Set(Object.values(session.attachedExternalSessions ?? {}));
  for (const record of Object.values(session.externalImports ?? {})) {
    if (record.mode !== 'native') external.add(record.externalSessionId);
    record.mode = 'native';
  }
  for (const message of session.messages) {
    if (!message.engineSessionId || !external.has(message.engineSessionId)) continue;
    if (message.role === 'system' && /^已无缝接管 /.test(message.text)) {
      message.text = '已将原对话复制到 Tape。后续消息使用 Tape 的独立会话。';
    } else if (!message.jobId) {
      message.sourceUntrusted = true;
    }
  }
  // Claude previously used a Tape-owned profile. Other legacy bindings point
  // at shared provider state, including threads that originated in Tape.
  const claude = session.engineSessions?.claude;
  const keepClaude = claude && !external.has(claude);
  session.engineSessions = keepClaude ? { claude } : {};
  if (session.threadSyncStates) {
    session.threadSyncStates = keepClaude && session.threadSyncStates[claude]
      ? { [claude]: session.threadSyncStates[claude] } : {};
  }
  if (session.contextCursors) {
    session.contextCursors = keepClaude && session.contextCursors.claude !== undefined
      ? { claude: session.contextCursors.claude } : {};
  }
  delete session.attachedExternalSessions;
  session.engineProfileVersion = 1;
  return true;
}

function reconcileInterrupted(
  item: Pick<ChatMessage, 'status' | 'error' | 'finishedAt'>,
  finishedAt: string,
): boolean {
  if (item.status !== 'running' && item.status !== 'queued') return false;
  item.status = 'failed';
  item.error = '应用重启，上次执行已中断';
  item.finishedAt = finishedAt;
  return true;
}

function isCoverageState(value: unknown): value is CoverageState {
  return value === 'full' || value === 'summary_with_pointer';
}

/** Valid manual sidebar position; anything else is treated as unset legacy data. */
function asSortOrder(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Keeps only coverage entries whose message is still covered by the ledger.
 * `'full'` always wins over `'summary_with_pointer'` for the same message.
 */
function mergeCoverageStates(
  previous: Record<string, CoverageState> | undefined,
  update: Record<string, CoverageState> | undefined,
  keepIds: ReadonlySet<string>,
): Record<string, CoverageState> | undefined {
  const merged: Record<string, CoverageState> = {};
  for (const layer of [previous, update]) {
    if (!layer) continue;
    for (const [id, state] of Object.entries(layer)) {
      if (!keepIds.has(id) || !isCoverageState(state)) continue;
      if (merged[id] === 'full') continue;
      merged[id] = state;
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function pruneCoverageStates(
  source: Record<string, CoverageState> | undefined,
  keepIds: ReadonlySet<string>,
): Record<string, CoverageState> | undefined {
  return mergeCoverageStates(source, undefined, keepIds);
}

/**
 * Merges a preference patch into the existing (possibly absent) preferences.
 * `selectedModels` is merged per engine so a caller can change one model
 * without dropping the others; an empty value explicitly clears that engine.
 * `meetingConfig` is merged with its nested `roles` merged per agent. Every
 * other field is replaced by the patch.
 */
function mergePreferences(
  current: SessionPreferences | undefined,
  patch: SessionPreferences,
): SessionPreferences {
  const merged: SessionPreferences = { ...(current ?? {}), ...patch };
  if (
    merged.approvalMode !== 'read-only'
    && merged.approvalMode !== 'ask'
    && merged.approvalMode !== 'workspace'
    && merged.approvalMode !== 'ai-auto'
    && merged.approvalMode !== 'full-access'
  ) {
    delete merged.approvalMode;
  }
  if (patch.selectedModels !== undefined) {
    const selectedModels: Partial<Record<AgentId, string>> = {
      ...(current?.selectedModels ?? {}),
    };
    for (const [agent, model] of Object.entries(patch.selectedModels)) {
      const id = agent as AgentId;
      if (typeof model === 'string' && model.trim()) selectedModels[id] = model;
      else delete selectedModels[id];
    }
    if (Object.keys(selectedModels).length > 0) merged.selectedModels = selectedModels;
    else delete merged.selectedModels;
  }
  if (patch.leadWorkerRouting !== undefined) {
    const routing = mergeWorkerRouting(current?.leadWorkerRouting, patch.leadWorkerRouting);
    if (Object.keys(routing).length) merged.leadWorkerRouting = routing;
    else delete merged.leadWorkerRouting;
  }
  if (patch.meetingConfig !== undefined) {
    // Meeting config is merged rather than replaced so a caller can update one
    // field (pacing, members, ...) without losing the rest; nested roles are
    // merged per agent, and an empty role explicitly clears that agent's role.
    const currentMeeting = current?.meetingConfig;
    const patchMeeting = patch.meetingConfig;
    const meetingConfig: NonNullable<SessionPreferences['meetingConfig']> = {
      ...(currentMeeting ?? {}),
      ...patchMeeting,
    };
    if (patchMeeting.roles !== undefined) {
      const roles: NonNullable<
        NonNullable<SessionPreferences['meetingConfig']>['roles']
      > = { ...(currentMeeting?.roles ?? {}) };
      for (const [agent, role] of Object.entries(patchMeeting.roles)) {
        const id = agent as AgentId;
        if (typeof role === 'string' && role.trim()) roles[id] = role.trim();
        else delete roles[id];
      }
      if (Object.keys(roles).length > 0) meetingConfig.roles = roles;
      else delete meetingConfig.roles;
    }
    merged.meetingConfig = meetingConfig;
  }
  return merged;
}

/** Highest session index among IDs that fell out of the bounded ledger. */
function maxMessageIndex(messages: ChatMessage[], ids: readonly string[]): number {
  if (ids.length === 0) return -1;
  const indexById = new Map<string, number>();
  for (let index = 0; index < messages.length; index += 1) {
    const id = messages[index]?.id;
    if (typeof id === 'string' && !indexById.has(id)) indexById.set(id, index);
  }
  let maxIndex = -1;
  for (const id of ids) {
    const index = indexById.get(id);
    if (index !== undefined && index > maxIndex) maxIndex = index;
  }
  return maxIndex;
}

export class SessionStore {
  private readonly dir: string;
  private readonly cache = new Map<string, ChatSession>();

  constructor(dataDir: string, onUnreadableSession?: (fileName: string) => void) {
    this.dir = ensureDir(resolve(dataDir, 'sessions'));
    this.loadAll(engineProfilePath(dataDir, 'codex'), onUnreadableSession);
  }

  private fileOf(sessionId: string): string {
    return resolve(this.dir, `${sessionId}.json`);
  }

  private loadAll(codexHome: string, onUnreadableSession?: (fileName: string) => void): void {
    if (!existsSync(this.dir)) return;
    for (const entry of readdirSync(this.dir)) {
      if (!entry.endsWith('.json')) continue;
      const session = readJson<ChatSession | null>(resolve(this.dir, entry), null);
      if (!session || session.id !== entry.slice(0, -5) || typeof session.title !== 'string' ||
          typeof session.workspacePath !== 'string' || !AGENT_IDS.includes(session.activeAgent) ||
          typeof session.createdAt !== 'string' || typeof session.updatedAt !== 'string' ||
          !Array.isArray(session.messages) || !session.messages.every((message) =>
            message && typeof message.id === 'string' && typeof message.text === 'string' &&
            (message.subtasks === undefined || (Array.isArray(message.subtasks) && message.subtasks.every(Boolean))) &&
            (message.councilEntries === undefined || (Array.isArray(message.councilEntries) && message.councilEntries.every(Boolean)))) ||
          Object.values(session.externalImports ?? {}).some((record) => !record || typeof record !== 'object')) {
        onUnreadableSession?.(entry);
        continue;
      }
      const migrated = migrateEngineBindings(session);
      let dirty = false;
      const finishedAt = nowIso();
      for (const msg of session.messages) {
        if (migrated) restoreCodexImageOutputs(msg, codexHome, true);
        if (reconcileInterrupted(msg, finishedAt)) dirty = true;
        for (const subtask of msg.subtasks ?? []) {
          if (!reconcileInterrupted(subtask, finishedAt)) continue;
          delete subtask.queueReason;
          dirty = true;
        }
        for (const councilEntry of msg.councilEntries ?? []) {
          if (reconcileInterrupted(councilEntry, finishedAt)) dirty = true;
        }
      }
      if (dirty || migrated) {
        if (dirty) session.updatedAt = finishedAt;
        writeJsonAtomic(this.fileOf(session.id), session);
      }
      this.cache.set(session.id, session);
    }
  }

  listSummaries(): SessionSummary[] {
    return [...this.cache.values()]
      .sort((a, b) => {
        const pinDiff = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
        if (pinDiff !== 0) return pinDiff;
        const aOrder = asSortOrder(a.sortOrder);
        const bOrder = asSortOrder(b.sortOrder);
        // Only an explicit, user-defined order overrides recency. If either
        // side predates reordering, keep the natural newest-first order so old
        // sessions and freshly created ones stay at the top.
        if (aOrder !== undefined && bOrder !== undefined) return aOrder - bOrder;
        return b.updatedAt.localeCompare(a.updatedAt);
      })
      .map((s) => {
        let lastStatus: SessionSummary['lastStatus'];
        for (let i = s.messages.length - 1; i >= 0; i -= 1) {
          const m = s.messages[i];
          if (m.role === 'assistant' && m.status && m.status !== 'running' && m.status !== 'queued') {
            lastStatus = m.status;
            break;
          }
        }
        const sortOrder = asSortOrder(s.sortOrder);
        return {
          id: s.id,
          title: s.title,
          workspacePath: s.workspacePath,
          activeAgent: s.activeAgent,
          ...(s.preferences ? { preferences: structuredClone(s.preferences) } : {}),
          ...(s.pinned ? { pinned: true } : {}),
          ...(s.archived ? { archived: true } : {}),
          ...(sortOrder !== undefined ? { sortOrder } : {}),
          messageCount: s.messages.length,
          updatedAt: s.updatedAt,
          hasRunning: s.messages.some((m) => m.status === 'running' || m.status === 'queued'),
          ...(lastStatus ? { lastStatus } : {}),
        };
      });
  }

  /**
   * Applies a manual sidebar order. Unknown and duplicate IDs are ignored;
   * the referenced sessions receive consecutive `sortOrder` values starting at
   * 0. Every session file is written atomically before the cache is updated.
   */
  reorder(orderedIds: string[]): SessionSummary[] {
    const seen = new Set<string>();
    const ordered: ChatSession[] = [];
    for (const id of orderedIds) {
      if (typeof id !== 'string' || !id || seen.has(id)) continue;
      const session = this.cache.get(id);
      if (!session) continue;
      seen.add(id);
      ordered.push(session);
    }
    const next = new Map<string, ChatSession>();
    ordered.forEach((session, index) => {
      next.set(session.id, { ...session, sortOrder: index });
    });
    for (const session of next.values()) {
      writeJsonAtomic(this.fileOf(session.id), session);
    }
    for (const [id, session] of next) this.cache.set(id, session);
    return this.listSummaries();
  }

  isActiveWorkspace(id:string, path:string) {
    const session = this.cache.get(id);
    return !!session && !session.archived && session.workspacePath === path;
  }

  get(sessionId: string): ChatSession | null {
    const s = this.cache.get(sessionId);
    return s ? structuredClone(s) : null;
  }

  create(workspacePath: string, activeAgent: AgentId = 'anti'): ChatSession {
    const now = nowIso();
    const session: ChatSession = {
      id: newId('sess'),
      title: '新会话',
      workspacePath,
      activeAgent,
      engineSessions: {},
      engineProfileVersion: 1,
      contextCursors: {},
      threadSyncStates: {},
      pinnedContext: '',
      messages: [],
      createdAt: now,
      updatedAt: now,
    };
    this.cache.set(session.id, session);
    writeJsonAtomic(this.fileOf(session.id), session);
    return structuredClone(session);
  }

  duplicateSession(sessionId: string, beforeMessageId?: string): ChatSession {
    const original = this.get(sessionId);
    if (!original) throw new Error(`Session not found: ${sessionId}`);
    if (beforeMessageId) {
      const index = original.messages.findIndex((message) => message.id === beforeMessageId && message.role === 'user');
      if (index < 0) throw new Error('找不到要重发的消息');
      original.messages = original.messages.slice(0, index);
      // The board can summarize turns after the branch point.
      delete original.blackboard;
    }
    const now = nowIso();
    const messageIds = new Map(original.messages.map((message) => [message.id, newId('msg')]));
    for (const message of original.messages) {
      delete message.councilSnapshotId;
      delete message.councilSnapshotOrigin;
      message.id = messageIds.get(message.id)!;
      delete message.clientRequestId;
      if (message.nativeGuidance) {
        const copiedTarget = messageIds.get(message.nativeGuidance.messageId);
        if (copiedTarget) message.nativeGuidance.messageId = copiedTarget;
        else delete message.nativeGuidance;
      }
      delete message.runId;
      delete message.parentRunId;
      if (message.replyToMessageId) {
        message.replyToMessageId =
          messageIds.get(message.replyToMessageId) ?? message.replyToMessageId;
      }
      const replyPreview = message.replyToPreview;
      if (replyPreview?.messageId) {
        replyPreview.messageId =
          messageIds.get(replyPreview.messageId) ?? replyPreview.messageId;
      }
      const receipt = message.contextReceipt;
      if (receipt?.sessionId === sessionId) {
        delete receipt.sessionId;
        const mapId = (id: string) => messageIds.get(id) ?? id;
        receipt.includedMessageIds = receipt.includedMessageIds.map(mapId);
        if (receipt.coverageStates) {
          receipt.coverageStates = Object.fromEntries(
            Object.entries(receipt.coverageStates).map(([id, state]) => [mapId(id), state]),
          );
        }
        for (const pointer of receipt.losslessPointers ?? []) pointer.messageId = mapId(pointer.messageId);
      }
      for (const item of [message, ...(message.subtasks ?? []), ...(message.councilEntries ?? [])]) {
        if (item.status !== 'queued' && item.status !== 'running') continue;
        item.status = 'canceled';
        item.error = '复制时原会话仍在执行';
        item.failureKind = 'canceled';
        item.finishedAt = now;
      }
    }
    for (const checkpoint of original.blackboard?.checkpoints ?? []) {
      checkpoint.messageIds = checkpoint.messageIds.map((id) => messageIds.get(id) ?? id);
    }
    const session: ChatSession = {
      id: newId('sess'),
      title: `${original.title}（${beforeMessageId ? '分支' : '副本'}）`,
      workspacePath: original.workspacePath,
      activeAgent: original.activeAgent,
      preferences: original.preferences,
      pinnedContext: original.pinnedContext,
      blackboard: original.blackboard,
      messages: original.messages,
      engineSessions: {},
      engineProfileVersion: 1,
      contextCursors: {},
      threadSyncStates: {},
      createdAt: now,
      updatedAt: now,
    };
    writeJsonAtomic(this.fileOf(session.id), session);
    this.cache.set(session.id, session);
    return structuredClone(session);
  }

  updateMeta(sessionId: string, patch: SessionMetaPatch): ChatSession {
    const current = this.cache.get(sessionId);
    if (!current) throw new Error(`Session not found: ${sessionId}`);
    const s = { ...current };
    if (patch.title !== undefined) s.title = patch.title.trim() || s.title;
    if (patch.workspacePath !== undefined) s.workspacePath = patch.workspacePath;

    // `patch.activeAgent` is the explicit session-level value; a preferences
    // patch may carry it too. Keep the session and its preferences consistent.
    const nextActiveAgent = patch.activeAgent ?? patch.preferences?.activeAgent;
    if (nextActiveAgent !== undefined) s.activeAgent = nextActiveAgent;
    if (patch.preferences !== undefined) {
      const merged = mergePreferences(s.preferences, patch.preferences);
      if (nextActiveAgent !== undefined) merged.activeAgent = nextActiveAgent;
      s.preferences = merged;
    } else if (patch.activeAgent !== undefined && s.preferences !== undefined) {
      s.preferences = { ...s.preferences, activeAgent: patch.activeAgent };
    }

    if (patch.pinned !== undefined) s.pinned = Boolean(patch.pinned);
    if (patch.archived !== undefined) {
      s.archived = Boolean(patch.archived);
      if (s.archived) s.pinned = false;
    }
    if (patch.promptQueue !== undefined) {
      if (!Array.isArray(patch.promptQueue)) throw new Error('待发送队列必须是数组');
      s.promptQueue = structuredClone(patch.promptQueue);
    }
    s.updatedAt = nowIso();
    writeJsonAtomic(this.fileOf(s.id), s);
    this.cache.set(sessionId, s);
    return structuredClone(s);
  }

  setBlackboard(sessionId: string, blackboard: SessionBlackboard): ChatSession {
    const s = this.cache.get(sessionId);
    if (!s) throw new Error(`Session not found: ${sessionId}`);
    s.blackboard = structuredClone(blackboard);
    s.updatedAt = nowIso();
    writeJsonAtomic(this.fileOf(s.id), s);
    return structuredClone(s);
  }

  private readonly connectionModes: Partial<Record<AgentId, EngineConnectionMode>> = {};

  /** Never resume a thread from a different account source. Keep the Tape
   * transcript and imported copies intact, without bumping sidebar recency. */
  setConnectionModes(engines: AppConfig['engines']): string[] {
    const detached: string[] = [];
    for (const agent of AGENT_IDS) {
      this.connectionModes[agent] = engines[agent].connectionMode ?? 'isolated';
    }
    for (const session of this.cache.values()) {
      let changed = false;
      for (const agent of AGENT_IDS) {
        const id = session.engineSessions?.[agent];
        if (!id || (session.engineSessionModes?.[agent] ?? 'isolated') === this.connectionModes[agent]) continue;
        delete session.engineSessions[agent];
        if (session.engineSessionModes) delete session.engineSessionModes[agent];
        if (session.threadSyncStates) delete session.threadSyncStates[id];
        if (session.contextCursors) delete session.contextCursors[agent];
        if (session.attachedExternalSessions) delete session.attachedExternalSessions[agent];
        changed = true;
      }
      if (changed) {
        detached.push(session.id);
        writeJsonAtomic(this.fileOf(session.id), session);
      }
    }
    return detached;
  }

  setEngineSessionId(sessionId: string, agent: AgentId, engineSessionId: string): void {
    const s = this.cache.get(sessionId);
    if (!s || !engineSessionId) return;
    if (s.engineSessions[agent] === engineSessionId) return;
    s.engineSessions[agent] = engineSessionId;
    (s.engineSessionModes ??= {})[agent] = this.connectionModes[agent] ?? 'isolated';
    s.updatedAt = nowIso();
    writeJsonAtomic(this.fileOf(s.id), s);
  }

  getThreadSyncState(sessionId: string, engineSessionId: string): ThreadSyncState | null {
    const s = this.cache.get(sessionId);
    if (!s || !engineSessionId) return null;
    const state = s.threadSyncStates?.[engineSessionId];
    return state ? structuredClone(state) : null;
  }

  recordThreadSync(
    sessionId: string,
    engineSessionId: string,
    update: {
      agent: AgentId;
      coveredMessageIds: string[];
      lastCoveredIndex: number;
      /**
       * Per-message delivery fidelity. `'full'` means the message body reached
       * the native thread verbatim; `'summary_with_pointer'` means only a
       * summary was delivered and the full text is preserved at a pointer.
       */
      coverageStates?: Record<string, 'full' | 'summary_with_pointer'>;
      /**
       * Highest session index already folded into a compacted summary. Any
       * messages at or below it are intentionally not re-delivered even after
       * their IDs are evicted from the bounded ledger.
       */
      compactedWatermarkIndex?: number;
      pinnedDigest?: string;
      workspaceMemoryDigest?: string;
    },
  ): void {
    const s = this.cache.get(sessionId);
    if (!s || !engineSessionId) return;

    const previous = s.threadSyncStates?.[engineSessionId];
    const coveredIds = new Set<string>();
    for (const id of previous?.coveredMessageIds ?? []) {
      if (typeof id === 'string' && id) coveredIds.add(id);
    }
    for (const id of update.coveredMessageIds ?? []) {
      if (typeof id === 'string' && id) coveredIds.add(id);
    }

    // Persist IDs in session order (oldest -> newest), then retain the newest
    // 500. This keeps the ledger bounded while making truncation trivial.
    const coveredMessageIds: string[] = [];
    for (const message of s.messages) {
      if (coveredIds.has(message.id)) coveredMessageIds.push(message.id);
    }
    // The ledger is bounded, but continuity must not be: when older covered IDs
    // fall out of the window, advance the compacted watermark to the highest
    // evicted index so those messages never regress to "uncovered" and get
    // re-delivered (or, worse, re-summarized) on the next turn.
    const overflow = Math.max(0, coveredMessageIds.length - 500);
    const evicted = overflow > 0 ? coveredMessageIds.splice(0, overflow) : [];
    const evictedMaxIndex = maxMessageIndex(s.messages, evicted);

    const incomingIndex = Number.isFinite(update.lastCoveredIndex)
      ? Math.trunc(update.lastCoveredIndex)
      : 0;
    const previousWatermark =
      typeof previous?.compactedWatermarkIndex === 'number' &&
      Number.isFinite(previous.compactedWatermarkIndex)
        ? Math.trunc(previous.compactedWatermarkIndex)
        : -1;
    const incomingWatermark =
      typeof update.compactedWatermarkIndex === 'number' &&
      Number.isFinite(update.compactedWatermarkIndex)
        ? Math.trunc(update.compactedWatermarkIndex)
        : -1;
    const compactedWatermarkIndex = Math.max(
      previousWatermark,
      incomingWatermark,
      evictedMaxIndex,
    );

    const next: ThreadSyncState = {
      agent: update.agent,
      coveredMessageIds,
      lastCoveredIndex: Math.max(previous?.lastCoveredIndex ?? 0, incomingIndex, 0),
      updatedAt: nowIso(),
    };
    if (compactedWatermarkIndex >= 0) next.compactedWatermarkIndex = compactedWatermarkIndex;
    const coverageStates = mergeCoverageStates(
      previous?.coverageStates,
      update.coverageStates,
      new Set(coveredMessageIds),
    );
    if (coverageStates) next.coverageStates = coverageStates;
    const pinnedDigest =
      update.pinnedDigest !== undefined ? update.pinnedDigest : previous?.pinnedDigest;
    if (pinnedDigest !== undefined) next.pinnedDigest = pinnedDigest;
    const workspaceMemoryDigest =
      update.workspaceMemoryDigest !== undefined
        ? update.workspaceMemoryDigest
        : previous?.workspaceMemoryDigest;
    if (workspaceMemoryDigest !== undefined) next.workspaceMemoryDigest = workspaceMemoryDigest;

    s.threadSyncStates = {
      ...(s.threadSyncStates ?? {}),
      [engineSessionId]: next,
    };
    s.updatedAt = nowIso();
    writeJsonAtomic(this.fileOf(s.id), s);
  }

  findImportedSession(agent: AgentId, id: string, mode: ExternalImportMode, workspacePath: string): ChatSession | undefined {
    for (const session of this.cache.values()) {
      const record = session.externalImports?.[`${agent}:${id}`];
      if (session.workspacePath === workspacePath && record?.status === 'completed' && record.mode === mode &&
          (record.messageCount === 0 || session.messages.some((message) => message.sourceUntrusted && message.agent === agent))) {
        return structuredClone(session);
      }
    }
  }

  collectImportedExternalIds(): Set<string> {
    const ids = new Set<string>();
    for (const s of this.cache.values()) {
      for (const record of Object.values(s.externalImports ?? {})) {
        if (record.externalSessionId) ids.add(record.externalSessionId);
      }
    }
    return ids;
  }

  markAgentSynced(sessionId: string, agent: AgentId, count: number): void {
    const s = this.cache.get(sessionId);
    if (!s) return;
    const cursors: Partial<Record<AgentId, number>> = { ...(s.contextCursors ?? {}) };
    cursors[agent] = count;
    s.contextCursors = cursors;
    writeJsonAtomic(this.fileOf(s.id), s);
  }

  /** Atomically copies external text into an empty or new Tape conversation. */
  commitExternalImport(input: {
    sessionId: string | null;
    workspacePath: string;
    agent: AgentId;
    externalSessionId: string;
    title: string;
    turns: ReadonlyArray<{ role: 'user' | 'assistant'; text: string; createdAt?: string }>;
  }): ChatSession {
    const now = nowIso();
    const existing = input.sessionId ? this.cache.get(input.sessionId) : null;
    if (input.sessionId && (!existing || existing.messages.length || existing.promptQueue?.length || existing.externalImports ||
        Object.keys(existing.engineSessions).length)) {
      throw new Error('An external transcript requires an empty Tape conversation.');
    }
    const messages: ChatMessage[] = input.turns.map((turn) => ({
      id: newId(turn.role === 'user' ? 'msg-u' : 'msg-a'),
      role: turn.role,
      agent: input.agent,
      text: turn.text,
      status: 'completed',
      sourceUntrusted: true,
      createdAt: turn.createdAt ?? now,
    }));
    const checkpoint = buildDeterministicCheckpoint(messages, 0, messages.length - 7);
    const s: ChatSession = {
      ...existing,
      id: existing?.id ?? newId('sess'),
      title: input.title,
      workspacePath: input.workspacePath,
      activeAgent: input.agent,
      engineSessions: {},
      engineProfileVersion: 1,
      contextCursors: {},
      threadSyncStates: {},
      pinnedContext: existing?.pinnedContext ?? '',
      messages,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      blackboard: {
        ...createEmptyBlackboard(),
        checkpoints: checkpoint ? [checkpoint] : [],
      },
      externalImports: {
        [`${input.agent}:${input.externalSessionId}`]: {
          agent: input.agent,
          externalSessionId: input.externalSessionId,
          mode: 'native',
          status: 'completed',
          messageCount: messages.length,
          importedAt: now,
        },
      },
    };
    writeJsonAtomic(this.fileOf(s.id), s);
    this.cache.set(s.id, s);
    return structuredClone(s);
  }

  setPinnedContext(sessionId: string, pinnedContext: string): ChatSession {
    const s = this.cache.get(sessionId);
    if (!s) throw new Error(`Session not found: ${sessionId}`);
    s.pinnedContext = pinnedContext;
    s.updatedAt = nowIso();
    writeJsonAtomic(this.fileOf(s.id), s);
    return structuredClone(s);
  }

  resetEngineSession(sessionId: string, agent: AgentId): ChatSession {
    const s = this.get(sessionId);
    if (!s) throw new Error(`Session not found: ${sessionId}`);
    const oldThreadId = s.engineSessions[agent];
    delete s.engineSessions[agent];
    if (s.engineSessionModes) delete s.engineSessionModes[agent];
    if (oldThreadId && s.threadSyncStates) delete s.threadSyncStates[oldThreadId];
    if (s.attachedExternalSessions?.[agent] === oldThreadId && s.attachedExternalSessions) {
      delete s.attachedExternalSessions[agent];
    }
    if (s.contextCursors) delete s.contextCursors[agent];
    if (s.externalImports) {
      const remaining = { ...s.externalImports };
      for (const [key, value] of Object.entries(remaining)) {
        if (value?.agent === agent && value.mode !== 'native') delete remaining[key];
      }
      s.externalImports = remaining;
    }
    s.updatedAt = nowIso();
    writeJsonAtomic(this.fileOf(s.id), s);
    this.cache.set(s.id, s);
    return structuredClone(s);
  }

  appendMessage(sessionId: string, message: ChatMessage): ChatSession {
    const s = this.cache.get(sessionId);
    if (!s) throw new Error(`Session not found: ${sessionId}`);
    s.messages.push(message);
    if (s.title === '新会话' && message.role === 'user' && message.text.trim()) {
      const clean = message.text.trim().replace(/\s+/g, ' ');
      s.title = clean.length > 32 ? clean.slice(0, 32) + '…' : clean;
    }
    s.updatedAt = nowIso();
    writeJsonAtomic(this.fileOf(s.id), s);
    return structuredClone(s);
  }

  mutateMessage(sessionId: string, messageId: string, fn: (msg: ChatMessage) => void, persist = true): ChatMessage | null {
    const s = this.cache.get(sessionId);
    if (!s) return null;
    const index = s.messages.findIndex((m) => m.id === messageId);
    if (index < 0) return null;
    const msg = persist ? structuredClone(s.messages[index]) : s.messages[index];
    fn(msg);
    const updatedAt = nowIso();
    if (persist) {
      const messages = s.messages.slice();
      messages[index] = msg;
      const updated = { ...s, messages, updatedAt };
      writeJsonAtomic(this.fileOf(s.id), updated);
      this.cache.set(sessionId, updated);
    } else {
      s.updatedAt = updatedAt;
    }
    return structuredClone(msg);
  }

  truncateMessages(sessionId: string, keepCount: number): ChatSession {
    const s = this.cache.get(sessionId);
    if (!s) throw new Error(`Session not found: ${sessionId}`);
    const safeCount = Math.max(0, Math.min(s.messages.length, Math.trunc(keepCount)));
    s.messages = s.messages.slice(0, safeCount);
    if (s.contextCursors) {
      const nextCursors: Partial<Record<AgentId, number>> = {};
      for (const [k, v] of Object.entries(s.contextCursors)) {
        if (typeof v === 'number') nextCursors[k as AgentId] = Math.min(v, safeCount);
      }
      s.contextCursors = nextCursors;
    }
    const threadSyncStates = s.threadSyncStates;
    if (threadSyncStates) {
      const remainingIds = new Set(s.messages.map((message) => message.id));
      for (const state of Object.values(threadSyncStates)) {
        if (!state) continue;
        state.coveredMessageIds = (Array.isArray(state.coveredMessageIds)
          ? state.coveredMessageIds
          : []
        ).filter((id) => remainingIds.has(id));
        state.lastCoveredIndex = Math.max(
          0,
          Math.min(state.lastCoveredIndex, safeCount - 1),
        );
        if (state.coverageStates) {
          const pruned = pruneCoverageStates(state.coverageStates, remainingIds);
          if (pruned) state.coverageStates = pruned;
          else delete state.coverageStates;
        }
        if (typeof state.compactedWatermarkIndex === 'number') {
          const clamped = Math.min(
            Math.trunc(state.compactedWatermarkIndex),
            safeCount - 1,
          );
          if (safeCount === 0 || clamped < 0) delete state.compactedWatermarkIndex;
          else state.compactedWatermarkIndex = clamped;
        }
      }
    }
    s.updatedAt = nowIso();
    writeJsonAtomic(this.fileOf(s.id), s);
    return structuredClone(s);
  }

  delete(sessionId: string): boolean {
    if (!this.cache.has(sessionId)) return false;
    // A failed unlink must leave the chat visible and its history available for retry.
    try {
      unlinkSync(this.fileOf(sessionId));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return this.cache.delete(sessionId);
  }
}
