import { AGENT_IDS } from '../shared/agents';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type {
  AgentId,
  ApprovalMode,
  ScheduledTask,
  ScheduledTaskInput,
  ScheduledTaskKind,
} from '../shared/types';
import { newId, nowIso, readJson, writeJsonAtomic } from './fsjson';
import type { Logger } from './log';


const APPROVAL_MODES: readonly ApprovalMode[] = [
  'read-only',
  'ask',
  'ai-auto',
  'workspace',
];
const TASK_KINDS: readonly ScheduledTaskKind[] = ['cron', 'interval', 'once'];

import { computeNextCronRun } from '../shared/schedule-recurrence';

export { computeNextCronRun, isValidCronExpression, matchesCron } from '../shared/schedule-recurrence';

export interface SchedulerServiceCallbacks {
  onTrigger: (task: ScheduledTask) => Promise<{ sessionId?: string; messageId?: string }>;
  onUpdated?: (tasks: ScheduledTask[], failed?: ScheduledTask) => void;
  logger?: Logger;
}

export interface SchedulerRunResult {
  ok: boolean;
  sessionId?: string;
  error?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function cleanOptionalIso(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

function normalizeStoredTask(value: unknown): ScheduledTask | null {
  const raw = asRecord(value);
  if (!raw) return null;
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : undefined;
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  const prompt = typeof raw.prompt === 'string' ? raw.prompt : '';
  if (!id || !name || !prompt.trim()) return null;

  const kind = TASK_KINDS.includes(raw.kind as ScheduledTaskKind)
    ? (raw.kind as ScheduledTaskKind)
    : 'once';
  const agent = AGENT_IDS.includes(raw.agent as AgentId) ? (raw.agent as AgentId) : 'anti';
  const approvalMode = APPROVAL_MODES.includes(raw.approvalMode as ApprovalMode)
    ? (raw.approvalMode as ApprovalMode)
    : 'ask';
  const createdAt = cleanOptionalIso(raw.createdAt) ?? nowIso();
  const updatedAt = cleanOptionalIso(raw.updatedAt) ?? createdAt;
  const intervalMinutes =
    typeof raw.intervalMinutes === 'number' && Number.isFinite(raw.intervalMinutes)
      ? Math.max(1, Math.trunc(raw.intervalMinutes))
      : kind === 'interval'
        ? 60
        : undefined;

  return {
    id,
    name,
    enabled: raw.enabled !== false,
    kind,
    ...(typeof raw.cron === 'string' && raw.cron.trim() ? { cron: raw.cron.trim() } : {}),
    ...(intervalMinutes !== undefined ? { intervalMinutes } : {}),
    ...(cleanOptionalIso(raw.runAt) ? { runAt: cleanOptionalIso(raw.runAt)! } : {}),
    workspacePath:
      typeof raw.workspacePath === 'string' && raw.workspacePath.trim()
        ? raw.workspacePath.trim()
        : '',
    mode: raw.mode === 'lead' ? 'lead' : 'direct',
    agent,
    ...(typeof raw.model === 'string' && raw.model.trim() ? { model: raw.model.trim() } : {}),
    approvalMode,
    prompt,
    ...(typeof raw.sessionId === 'string' && raw.sessionId.trim()
      ? { sessionId: raw.sessionId.trim() }
      : {}),
    ...(Array.isArray(raw.history) ? { history: raw.history.filter((item) => item && typeof item.startedAt === 'string'
      && ['completed', 'failed', 'running'].includes(item.status)).slice(0, 30) } : {}),
    ...(cleanOptionalIso(raw.lastRunAt) ? { lastRunAt: cleanOptionalIso(raw.lastRunAt)! } : {}),
    ...(raw.lastStatus === 'completed' || raw.lastStatus === 'failed' || raw.lastStatus === 'running'
      ? { lastStatus: raw.lastStatus }
      : {}),
    ...(typeof raw.lastError === 'string' && raw.lastError
      ? { lastError: raw.lastError }
      : {}),
    ...(cleanOptionalIso(raw.nextRunAt) ? { nextRunAt: cleanOptionalIso(raw.nextRunAt)! } : {}),
    runCount:
      typeof raw.runCount === 'number' && Number.isFinite(raw.runCount)
        ? Math.max(0, Math.trunc(raw.runCount))
        : 0,
    createdAt,
    updatedAt,
  };
}

/**
 * Persisted cron/interval/once task scheduler. All filesystem access is
 * synchronous and atomic; ticks are serialized so one slow trigger can never
 * overlap with the next interval.
 */
export class SchedulerService {
  private readonly filePath: string;
  private readonly callbacks: SchedulerServiceCallbacks;
  private readonly logger?: Logger;
  private tasks: ScheduledTask[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private readonly activeTaskIds = new Set<string>();

  constructor(dataDir: string, callbacks: SchedulerServiceCallbacks) {
    this.filePath = resolve(dataDir, 'schedules.json');
    this.callbacks = callbacks;
    this.logger = callbacks.logger;
    this.tasks = this.load();
    const interrupted = this.tasks.filter((task) => task.lastStatus === 'running');
    for (const task of interrupted) this.finish(task, '运行中断，未重复执行', false);
    if (interrupted.length) this.persist();
  }

  private load(): ScheduledTask[] {
    const stored = readJson<unknown>(this.filePath, []);
    const list = Array.isArray(stored)
      ? stored
      : Array.isArray(asRecord(stored)?.tasks)
        ? (asRecord(stored)!.tasks as unknown[])
        : [];
    return list
      .map(normalizeStoredTask)
      .filter((task): task is ScheduledTask => task !== null);
  }

  private persist(failed?:ScheduledTask): void {
    writeJsonAtomic(this.filePath, this.tasks);
    this.callbacks.onUpdated?.(this.list(),failed && structuredClone(failed));
  }

  private recordResult(failed?:ScheduledTask): void {
    // The run already happened. A disk error must not trigger a second execution.
    try { this.persist(failed); }
    catch (e) { this.logger?.warn('schedule status save failed: '+String(e)); }
  }

  getFilePath(): string {
    return this.filePath;
  }

  list(): ScheduledTask[] {
    return structuredClone(
      [...this.tasks].sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    );
  }

  private findByTaskId(id: string): ScheduledTask | undefined {
    return this.tasks.find((task) => task.id === id);
  }

  private computeNextRun(task: ScheduledTask, fromDate: Date = new Date()): string | undefined {
    if (!task.enabled) return undefined;
    if (task.kind === 'cron') {
      return task.cron ? computeNextCronRun(task.cron, fromDate) : undefined;
    }
    if (task.kind === 'interval') {
      const minutes = Math.max(1, Math.trunc(task.intervalMinutes ?? 60));
      return new Date(fromDate.getTime() + minutes * 60_000).toISOString();
    }
    if (!task.runAt) return undefined;
    const runAtMs = Date.parse(task.runAt);
    if (!Number.isFinite(runAtMs)) return undefined;
    return runAtMs <= fromDate.getTime()
      ? new Date(runAtMs).toISOString()
      : new Date(runAtMs).toISOString();
  }

  save(input: ScheduledTaskInput): ScheduledTask {
    const existing = input.id ? this.findByTaskId(input.id) : undefined;
    if (existing?.lastStatus === 'running') throw new Error('运行中的计划不能编辑');
    const now = nowIso();
    const kind = TASK_KINDS.includes(input.kind) ? input.kind : 'once';
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    const name = typeof input.name === 'string' && input.name.trim()
      ? input.name.trim()
      : prompt.slice(0, 48) || '未命名任务';
    if (!prompt) throw new Error('调度任务缺少 prompt');
    const workspacePath =
      typeof input.workspacePath === 'string' && input.workspacePath.trim()
        ? input.workspacePath.trim()
        : existing?.workspacePath || '';
    if (!workspacePath) throw new Error('调度任务缺少工作区');
    const intervalMinutes =
      kind === 'interval'
        ? Math.max(1, Math.trunc(Number(input.intervalMinutes) || 60))
        : undefined;
    const runAt = kind === 'once' ? cleanOptionalIso(input.runAt) : undefined;
    const cron = kind === 'cron' && typeof input.cron === 'string' && input.cron.trim()
      ? input.cron.trim()
      : undefined;

    const task: ScheduledTask = {
      id: existing?.id ?? (typeof input.id === 'string' && input.id.trim() ? input.id.trim() : newId('schedule')),
      name,
      enabled: input.enabled !== false,
      kind,
      ...(cron ? { cron } : {}),
      ...(intervalMinutes !== undefined ? { intervalMinutes } : {}),
      ...(runAt ? { runAt } : {}),
      workspacePath,
      mode: input.mode === 'lead' ? 'lead' : 'direct',
      agent: AGENT_IDS.includes(input.agent) ? input.agent : 'anti',
      ...(typeof input.model === 'string' && input.model.trim()
        ? { model: input.model.trim() }
        : {}),
      approvalMode: APPROVAL_MODES.includes(input.approvalMode) ? input.approvalMode : 'ask',
      prompt,
      history: existing?.history ?? [],
      ...(typeof input.sessionId === 'string' && input.sessionId.trim() && (!existing || existing.workspacePath === workspacePath)
        ? { sessionId: input.sessionId.trim() }
        : input.sessionId !== '' && existing?.sessionId && existing.workspacePath === workspacePath
          ? { sessionId: existing.sessionId }
          : {}),
      ...(existing?.lastRunAt ? { lastRunAt: existing.lastRunAt } : {}),
      ...(existing?.lastStatus ? { lastStatus: existing.lastStatus } : {}),
      ...(existing?.lastError ? { lastError: existing.lastError } : {}),
      runCount: existing?.runCount ?? 0,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    task.nextRunAt = this.computeNextRun(task);

    if (existing) {
      const index = this.tasks.indexOf(existing);
      this.tasks[index] = task;
    } else {
      this.tasks.push(task);
    }
    this.persist();
    this.logger?.info(
      `schedule saved: ${task.id} (${task.kind}, enabled=${task.enabled})`,
    );
    return structuredClone(task);
  }

  delete(id: string): boolean {
    const index = this.tasks.findIndex((task) => task.id === id);
    if (index < 0) return false;
    if (this.tasks[index].lastStatus === 'running') throw new Error('运行中的计划不能删除');
    this.tasks.splice(index, 1);
    this.activeTaskIds.delete(id);
    this.persist();
    return true;
  }

  toggle(id: string, enabled: boolean): ScheduledTask | null {
    const task = this.findByTaskId(id);
    if (!task) return null;
    task.enabled = enabled;
    task.updatedAt = nowIso();
    task.nextRunAt = this.computeNextRun(task);
    this.persist();
    return structuredClone(task);
  }

  private finish(task: ScheduledTask, error?: string, notify = true): void {
    const now = nowIso();
    task.lastStatus = error ? 'failed' : 'completed';
    task.lastError = error;
    task.updatedAt = now;
    task.runCount += 1;
    if (task.kind === 'once') task.enabled = false;
    task.nextRunAt = this.computeNextRun(task);
    const item = task.history?.[0];
    if (item?.status === 'running') Object.assign(item, { status: task.lastStatus, finishedAt: now, error });
    this.activeTaskIds.delete(task.id);
    if (notify) this.recordResult(error ? task : undefined);
  }

  settle(sessionId: string, messageId: string, status: unknown, error?: unknown): void {
    if (!['completed', 'failed', 'rate_limited', 'canceled'].includes(String(status))) return;
    const task = this.tasks.find((entry) => entry.lastStatus === 'running' && entry.sessionId === sessionId &&
      entry.history?.[0]?.messageId === messageId);
    if (task) this.finish(task, status === 'completed' ? undefined : String(error || status).slice(0, 500));
  }

  private async execute(task: ScheduledTask, manual: boolean): Promise<SchedulerRunResult> {
    if (this.activeTaskIds.has(task.id)) return { ok: false, error: '任务正在执行中' };
    const before=structuredClone(task);
    this.activeTaskIds.add(task.id);
    task.lastStatus = 'running';
    task.lastRunAt = task.updatedAt = nowIso();
    task.lastError = undefined;
    task.nextRunAt = undefined;
    task.history = [{ startedAt: task.lastRunAt, status: 'running' }, ...(task.history ?? []).slice(0, 29)];
    try { this.persist(); }
    catch (e) {
      this.activeTaskIds.delete(task.id);
      this.tasks[this.tasks.indexOf(task)]=before;
      return {ok:false,error:String(e)};
    }
    try {
      const result = await this.callbacks.onTrigger(structuredClone(task));
      if (result?.sessionId) task.sessionId = result.sessionId;
      Object.assign(task.history[0], { sessionId: result?.sessionId, messageId: result?.messageId });
      // Dispatch is not completion. Keep the slot busy until the matching final message arrives.
      if (result?.sessionId && result.messageId) this.recordResult();
      else this.finish(task);
      this.logger?.info(`schedule ${manual ? 'runNow' : 'fired'}: ${task.id}`);
      return { ok: true, ...(result?.sessionId ? { sessionId: result.sessionId } : {}) };
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
      this.finish(task, message);
      return { ok: false, error: message };
    }
  }

  async runNow(id: string): Promise<SchedulerRunResult> {
    const task = this.findByTaskId(id);
    if (!task) return { ok: false, error: '调度任务不存在' };
    return this.execute(task, true);
  }

  private tick(): void {
    if (this.ticking) return;
    const now = Date.now();
    const due = this.tasks.filter((task) => {
      if (!task.enabled || !task.nextRunAt) return false;
      const next = Date.parse(task.nextRunAt);
      return Number.isFinite(next) && next <= now && !this.activeTaskIds.has(task.id);
    });
    if (due.length === 0) return;

    this.ticking = true;
    void (async () => {
      try {
        for (const task of due) {
          await this.execute(task, false);
        }
      } finally {
        this.ticking = false;
      }
    })();
  }

  start(intervalMs = 30_000): void {
    if (this.timer) return;
    const period = Number.isFinite(intervalMs) && intervalMs > 0
      ? Math.max(250, Math.trunc(intervalMs))
      : 30_000;
    this.timer = setInterval(() => this.tick(), period);
    this.timer.unref?.();
    this.tick();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  isRunning(): boolean {
    return this.timer !== null;
  }

  /** Test/helper: resolves true when a schedule file exists on disk. */
  hasPersistedFile(): boolean {
    return existsSync(this.filePath);
  }
}
