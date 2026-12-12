import { resolve } from 'node:path';
import type { AgentId, ChatMessage, ChatSession, RunKind, RunRecord, RunStatus } from '../shared/types';
import { ensureDir, newId, nowIso, readJson, writeJsonAtomic } from './fsjson';

export type { RunKind, RunRecord, RunStatus } from '../shared/types';

export interface RunCreateInput {
  runId?: string;
  sessionId: string;
  messageId: string;
  kind: RunKind;
  status?: RunStatus;
  primaryAgent: AgentId;
  participants?: AgentId[];
  chairAgent?: AgentId;
  parentRunId?: string;
  expectedAgents?: AgentId[];
  round?: number;
  maxRounds?: number;
  trackCount?: number;
  activeTrackCount?: number;
  createdAt?: string;
  updatedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  error?: string;
  text?: string;
  artifactPath?: string;
  toolEvents?: RunRecord['toolEvents'];
}

/** Alias kept for callers that prefer the imperative form. */
export type CreateRunInput = RunCreateInput;

interface RunsIndexFile {
  version: 1;
  runs: RunRecord[];
}

const RUN_KINDS: readonly RunKind[] = ['direct', 'lead', 'council', 'meeting'];
const RUN_STATUSES: readonly RunStatus[] = [
  'queued',
  'running',
  'completed',
  'failed',
  'canceled',
  'rate_limited',
];

function isRunKind(value: unknown): value is RunKind {
  return typeof value === 'string' && (RUN_KINDS as readonly string[]).includes(value);
}

function isRunStatus(value: unknown): value is RunStatus {
  return typeof value === 'string' && (RUN_STATUSES as readonly string[]).includes(value);
}

function reconcileInterrupted(record: RunRecord, finishedAt: string): boolean {
  if (record.status !== 'running' && record.status !== 'queued') return false;
  record.status = 'failed';
  record.activeTrackCount = 0;
  record.error = '应用重启，上次执行已中断';
  record.updatedAt = finishedAt;
  record.finishedAt = finishedAt;
  return true;
}

function nonEmptyText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.length > 0 ? value : undefined;
}

function normalizeCount(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return Math.max(0, Math.trunc(fallback));
  }
  return Math.max(0, Math.trunc(value));
}

function normalizeOptionalNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return value;
}

function normalizeDuration(value: unknown): number | undefined {
  const number = normalizeOptionalNumber(value);
  return number === undefined ? undefined : Math.max(0, Math.trunc(number));
}

function normalizeAgents(value: unknown): AgentId[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const agents: AgentId[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const agent = entry.trim();
    if (!agent || seen.has(agent)) continue;
    seen.add(agent);
    agents.push(agent as AgentId);
  }
  return agents.length > 0 ? agents : undefined;
}

function firstText(...values: unknown[]): string | undefined {
  for (const value of values) {
    const text = nonEmptyText(value);
    if (text) return text;
  }
  return undefined;
}

/** Infers a backfill kind without treating ordinary direct turns as runs. */
function kindFromMessage(message: ChatMessage): 'lead' | 'council' | null {
  if (message.mode === 'lead') return 'lead';
  if (message.mode === 'council') return 'council';
  if (message.mode === 'direct') return null;
  if (
    message.councilRound !== undefined ||
    message.councilMaxRounds !== undefined ||
    message.councilParticipants !== undefined ||
    message.councilChair !== undefined ||
    message.councilPhase !== undefined ||
    message.councilEntries !== undefined
  ) {
    return 'council';
  }
  if (
    message.leadRound !== undefined ||
    message.leadMaxRounds !== undefined ||
    message.leadMaxDelegations !== undefined ||
    message.subtasks !== undefined
  ) {
    return 'lead';
  }
  return null;
}

/**
 * Durable index of Lead/Council/direct runs, stored as one JSON document at
 * `<dataDir>/runs/index.json`. Mirrors the SessionStore pattern: an in-memory
 * Map is the source of truth and every mutation is atomically persisted.
 */
export class RunStore {
  private readonly dir: string;
  private readonly indexPath: string;
  private readonly records = new Map<string, RunRecord>();
  private readonly byMessage = new Map<string, string>();

  constructor(dataDir: string) {
    this.dir = ensureDir(resolve(dataDir, 'runs'));
    this.indexPath = resolve(this.dir, 'index.json');
    this.load();
  }

  private messageKey(sessionId: string, messageId: string): string {
    return `${sessionId}\u0000${messageId}`;
  }

  private load(): void {
    const raw = readJson<unknown>(this.indexPath, { version: 1, runs: [] });
    const list = Array.isArray(raw)
      ? raw
      : raw && typeof raw === 'object' && Array.isArray((raw as { runs?: unknown }).runs)
        ? (raw as { runs: unknown[] }).runs
        : [];

    for (const candidate of list) {
      const record = this.normalizeStoredRecord(candidate);
      if (!record) continue;
      if (this.records.has(record.runId)) continue;
      this.records.set(record.runId, record);
      const key = this.messageKey(record.sessionId, record.messageId);
      if (!this.byMessage.has(key)) this.byMessage.set(key, record.runId);
    }
    this.reconcileInterruptedRuns();
  }

  reconcileInterruptedRuns(): void {
    const finishedAt = nowIso();
    let dirty = false;
    for (const record of this.records.values()) {
      if (reconcileInterrupted(record, finishedAt)) dirty = true;
    }
    if (dirty) this.persist();
  }

  private normalizeStoredRecord(value: unknown): RunRecord | null {
    if (!value || typeof value !== 'object') return null;
    const raw = value as Partial<RunRecord>;
    const runId = nonEmptyText(raw.runId);
    const sessionId = nonEmptyText(raw.sessionId);
    const messageId = nonEmptyText(raw.messageId);
    const primaryAgent = nonEmptyText(raw.primaryAgent);
    if (!runId || !sessionId || !messageId || !primaryAgent) return null;
    if (!isRunKind(raw.kind) || !isRunStatus(raw.status)) return null;

    const createdAt = nonEmptyText(raw.createdAt) ?? nowIso();
    const updatedAt = nonEmptyText(raw.updatedAt) ?? createdAt;
    const trackCount = normalizeCount(raw.trackCount, 1);
    const activeTrackCount = normalizeCount(
      raw.activeTrackCount,
      raw.status === 'running' || raw.status === 'queued' ? trackCount : 0,
    );

    const record: RunRecord = {
      runId,
      sessionId,
      messageId,
      kind: raw.kind,
      status: raw.status,
      primaryAgent: primaryAgent as AgentId,
      trackCount,
      activeTrackCount,
      createdAt,
      updatedAt,
    };

    const participants = normalizeAgents(raw.participants);
    if (participants) record.participants = participants;
    const chairAgent = nonEmptyText(raw.chairAgent);
    if (chairAgent) record.chairAgent = chairAgent as AgentId;
    const parentRunId = nonEmptyText(raw.parentRunId);
    if (parentRunId) record.parentRunId = parentRunId;
    const expectedAgents = normalizeAgents(raw.expectedAgents);
    if (expectedAgents) record.expectedAgents = expectedAgents;
    const round = normalizeOptionalNumber(raw.round);
    if (round !== undefined) record.round = Math.trunc(round);
    const maxRounds = normalizeOptionalNumber(raw.maxRounds);
    if (maxRounds !== undefined) record.maxRounds = Math.trunc(maxRounds);
    const finishedAt = nonEmptyText(raw.finishedAt);
    if (finishedAt) record.finishedAt = finishedAt;
    const durationMs = normalizeDuration(raw.durationMs);
    if (durationMs !== undefined) record.durationMs = durationMs;
    if (typeof raw.error === 'string') record.error = raw.error;
    if (typeof raw.text === 'string') record.text = raw.text;
    if (typeof raw.artifactPath === 'string') record.artifactPath = raw.artifactPath;
    if (Array.isArray(raw.toolEvents)) record.toolEvents = raw.toolEvents;

    return record;
  }

  private persist(): void {
    const index: RunsIndexFile = {
      version: 1,
      runs: [...this.records.values()],
    };
    writeJsonAtomic(this.indexPath, index);
  }

  create(input: RunCreateInput): RunRecord {
    if (!input || typeof input !== 'object') {
      throw new Error('Run create input is required');
    }
    const sessionId = nonEmptyText(input.sessionId);
    const messageId = nonEmptyText(input.messageId);
    const primaryAgent = nonEmptyText(input.primaryAgent);
    if (!sessionId) throw new Error('Run requires a sessionId');
    if (!messageId) throw new Error('Run requires a messageId');
    if (!primaryAgent) throw new Error('Run requires a primaryAgent');
    if (!isRunKind(input.kind)) {
      throw new Error(`Invalid run kind: ${String(input.kind)}`);
    }

    const status: RunStatus = input.status ?? 'running';
    if (!isRunStatus(status)) {
      throw new Error(`Invalid run status: ${String(input.status)}`);
    }

    const key = this.messageKey(sessionId, messageId);
    if (this.byMessage.has(key)) {
      throw new Error(`Run already exists for message ${messageId} in session ${sessionId}`);
    }

    const runId = nonEmptyText(input.runId) ?? newId(`run-${input.kind}`);
    if (this.records.has(runId)) {
      throw new Error(`Run already exists: ${runId}`);
    }

    const participants = normalizeAgents(input.participants);
    const expectedAgents = normalizeAgents(input.expectedAgents);
    const defaultTrackCount = expectedAgents?.length ?? participants?.length ?? 1;
    const trackCount = normalizeCount(input.trackCount, defaultTrackCount);
    const activeTrackCount = normalizeCount(
      input.activeTrackCount,
      status === 'running' || status === 'queued' ? trackCount : 0,
    );

    const createdAt = nonEmptyText(input.createdAt) ?? nowIso();
    const updatedAt = nonEmptyText(input.updatedAt) ?? createdAt;

    const record: RunRecord = {
      runId,
      sessionId,
      messageId,
      kind: input.kind,
      status,
      primaryAgent: primaryAgent as AgentId,
      trackCount,
      activeTrackCount,
      createdAt,
      updatedAt,
    };

    if (participants) record.participants = participants;
    const chairAgent = nonEmptyText(input.chairAgent);
    if (chairAgent) record.chairAgent = chairAgent as AgentId;
    const parentRunId = nonEmptyText(input.parentRunId);
    if (parentRunId) record.parentRunId = parentRunId;
    if (expectedAgents) record.expectedAgents = expectedAgents;
    const round = normalizeOptionalNumber(input.round);
    if (round !== undefined) record.round = Math.trunc(round);
    const maxRounds = normalizeOptionalNumber(input.maxRounds);
    if (maxRounds !== undefined) record.maxRounds = Math.trunc(maxRounds);
    const finishedAt = nonEmptyText(input.finishedAt);
    if (finishedAt) record.finishedAt = finishedAt;
    const durationMs = normalizeDuration(input.durationMs);
    if (durationMs !== undefined) record.durationMs = durationMs;
    if (typeof input.error === 'string') record.error = input.error;
    if (typeof input.text === 'string') record.text = input.text;
    if (typeof input.artifactPath === 'string') record.artifactPath = input.artifactPath;
    if (input.toolEvents) record.toolEvents = structuredClone(input.toolEvents);

    this.records.set(runId, record);
    this.byMessage.set(key, runId);
    this.persist();

    return structuredClone(record);
  }

  get(runId: string): RunRecord | null {
    const record = this.records.get(runId);
    return record ? structuredClone(record) : null;
  }

  getByMessageId(sessionId: string, messageId: string): RunRecord | null {
    const runId = this.byMessage.get(this.messageKey(sessionId, messageId));
    if (!runId) return null;
    const record = this.records.get(runId);
    return record ? structuredClone(record) : null;
  }

  listBySession(sessionId: string): RunRecord[] {
    return [...this.records.values()]
      .filter((record) => record.sessionId === sessionId)
      .sort((a, b) => {
        const byCreatedAt = b.createdAt.localeCompare(a.createdAt);
        return byCreatedAt !== 0 ? byCreatedAt : b.runId.localeCompare(a.runId);
      })
      .map((record) => structuredClone(record));
  }

  listRecent(limit = 50): RunRecord[] {
    const max =
      typeof limit === 'number' && Number.isFinite(limit)
        ? Math.max(0, Math.trunc(limit))
        : 50;
    return [...this.records.values()]
      .sort((a, b) => {
        const byUpdatedAt = b.updatedAt.localeCompare(a.updatedAt);
        if (byUpdatedAt !== 0) return byUpdatedAt;
        const byCreatedAt = b.createdAt.localeCompare(a.createdAt);
        return byCreatedAt !== 0 ? byCreatedAt : b.runId.localeCompare(a.runId);
      })
      .slice(0, max)
      .map((record) => structuredClone(record));
  }

  update(runId: string, mutator: (record: RunRecord) => void): RunRecord | null {
    const current = this.records.get(runId);
    if (!current) return null;

    const draft = structuredClone(current);
    const previousUpdatedAt = draft.updatedAt;
    const previousSessionId = draft.sessionId;
    const previousMessageId = draft.messageId;

    mutator(draft);

    if (!isRunKind(draft.kind)) {
      throw new Error(`Invalid run kind: ${String(draft.kind)}`);
    }
    if (!isRunStatus(draft.status)) {
      throw new Error(`Invalid run status: ${String(draft.status)}`);
    }
    if (!nonEmptyText(draft.sessionId) || !nonEmptyText(draft.messageId)) {
      throw new Error('Run sessionId and messageId cannot be empty');
    }
    if (!nonEmptyText(draft.primaryAgent)) {
      throw new Error('Run primaryAgent cannot be empty');
    }

    // The key is immutable; association fields may move to a different message.
    draft.runId = current.runId;
    draft.trackCount = normalizeCount(draft.trackCount, current.trackCount);
    draft.activeTrackCount = normalizeCount(draft.activeTrackCount, current.activeTrackCount);
    if (!nonEmptyText(draft.createdAt)) draft.createdAt = current.createdAt;
    if (!nonEmptyText(draft.updatedAt) || draft.updatedAt === previousUpdatedAt) {
      draft.updatedAt = nowIso();
    }

    if (
      draft.sessionId !== previousSessionId ||
      draft.messageId !== previousMessageId
    ) {
      const previousKey = this.messageKey(previousSessionId, previousMessageId);
      const nextKey = this.messageKey(draft.sessionId, draft.messageId);
      if (this.byMessage.get(previousKey) === current.runId) {
        this.byMessage.delete(previousKey);
      }
      const occupant = this.byMessage.get(nextKey);
      if (occupant && occupant !== current.runId) {
        throw new Error(
          `Run already exists for message ${draft.messageId} in session ${draft.sessionId}`,
        );
      }
      this.byMessage.set(nextKey, current.runId);
    }

    this.records.set(current.runId, draft);
    this.persist();
    return structuredClone(draft);
  }

  deleteBySession(sessionId: string): number {
    let deleted = 0;
    for (const [runId, record] of this.records) {
      if (record.sessionId !== sessionId) continue;
      this.records.delete(runId);
      const key = this.messageKey(record.sessionId, record.messageId);
      if (this.byMessage.get(key) === runId) this.byMessage.delete(key);
      deleted += 1;
    }
    if (deleted > 0) this.persist();
    return deleted;
  }

  /**
   * Rebuilds missing Lead/Council runs from historical session messages.
   * Existing runs are never overwritten, so the scan is safe to repeat and
   * safe to run on every startup.
   */
  backfillFromSessions(sessions: ChatSession[]): number {
    if (!Array.isArray(sessions)) return 0;

    let created = 0;
    for (const session of sessions) {
      if (!session || typeof session !== 'object') continue;
      if (!nonEmptyText(session.id) || !Array.isArray(session.messages)) continue;

      for (const message of session.messages) {
        if (!message || typeof message !== 'object') continue;
        if (!nonEmptyText(message.id)) continue;

        const kind = kindFromMessage(message);
        if (!kind) continue;

        const key = this.messageKey(session.id, message.id);
        if (this.byMessage.has(key)) continue;

        let runId = message.runId || `run-${kind}-${message.id}`;
        if (this.records.has(runId)) {
          runId = newId(`run-${kind}`);
        }

        const record = this.recordFromMessage(session, message, kind, runId);
        this.records.set(record.runId, record);
        this.byMessage.set(key, record.runId);
        created += 1;
      }
    }

    if (created > 0) this.persist();
    return created;
  }

  private recordFromMessage(
    session: ChatSession,
    message: ChatMessage,
    kind: 'lead' | 'council',
    runId: string,
  ): RunRecord {
    const status: RunStatus = isRunStatus(message.status)
      ? message.status
      : nonEmptyText(message.finishedAt)
        ? 'completed'
        : 'running';

    const createdAt =
      firstText(message.createdAt, session.createdAt) ?? nowIso();
    const updatedAt =
      firstText(message.finishedAt, message.createdAt, session.updatedAt) ?? createdAt;

    const participants =
      kind === 'council' ? normalizeAgents(message.councilParticipants) : undefined;
    const entryAgents = normalizeAgents(
      kind === 'council'
        ? (message.councilEntries ?? []).map((entry) => entry.agent)
        : (message.subtasks ?? []).map((subtask) => subtask.agent),
    );
    const councilParticipants = participants ?? entryAgents;
    const expectedAgents = kind === 'council' ? councilParticipants : entryAgents;

    const trackCount =
      kind === 'council'
        ? Math.max(1, councilParticipants?.length ?? (message.councilEntries?.length ?? 0))
        : Math.max(1, message.subtasks?.length ?? 0);

    const activeTrackCount =
      kind === 'council'
        ? (message.councilEntries ?? []).filter(
            (entry) => entry.status === 'running' || entry.status === 'queued',
          ).length
        : (message.subtasks ?? []).filter(
            (subtask) => subtask.status === 'running' || subtask.status === 'queued',
          ).length;

    const primaryAgent = (firstText(message.agent, session.activeAgent) ??
      session.activeAgent) as AgentId;

    const record: RunRecord = {
      runId,
      sessionId: session.id,
      messageId: message.id,
      kind,
      status,
      primaryAgent,
      trackCount,
      activeTrackCount:
        status === 'running' && activeTrackCount === 0 && trackCount > 0
          ? trackCount
          : activeTrackCount,
      createdAt,
      updatedAt,
    };

    if (kind === 'council') {
      if (councilParticipants) record.participants = councilParticipants;
      const chairAgent = firstText(message.councilChair, message.agent, session.activeAgent);
      if (chairAgent) record.chairAgent = chairAgent as AgentId;
    }
    if (expectedAgents) record.expectedAgents = expectedAgents;

    const round = kind === 'council' ? message.councilRound : message.leadRound;
    if (typeof round === 'number' && Number.isFinite(round)) {
      record.round = Math.trunc(round);
    }
    const maxRounds =
      kind === 'council' ? message.councilMaxRounds : message.leadMaxRounds;
    if (typeof maxRounds === 'number' && Number.isFinite(maxRounds)) {
      record.maxRounds = Math.trunc(maxRounds);
    }
    const finishedAt = nonEmptyText(message.finishedAt);
    if (finishedAt) record.finishedAt = finishedAt;
    const durationMs = normalizeDuration(message.durationMs);
    if (durationMs !== undefined) record.durationMs = durationMs;
    if (typeof message.error === 'string') record.error = message.error;

    return record;
  }
}
