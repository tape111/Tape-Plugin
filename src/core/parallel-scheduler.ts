import { isAbsolute, normalize, relative, resolve, sep } from 'node:path';
import type { AgentId } from '../shared/types';

export type TaskAccessMode = 'read' | 'write';

export type ScheduledTaskStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'canceled'
  | 'rate_limited';

export interface ScheduledTaskSpec {
  id: string;
  planId?: string;
  title: string;
  agent: AgentId;
  access: TaskAccessMode;
  cwd: string;
  writeScopes?: string[];
  dependsOn?: string[];
  priority?: number;
  maxRetries?: number;
}

export interface ScheduledTaskOutcome<TResult = unknown> {
  status: 'completed' | 'failed' | 'canceled' | 'rate_limited';
  error?: string;
  result?: TResult;
}

export interface ScheduledTaskStateUpdate {
  taskId: string;
  status: ScheduledTaskStatus;
  queueReason?: string;
  error?: string;
  attempt: number;
}

export interface ActiveWriteLockEntry {
  taskId: string;
  title: string;
  cwd: string;
  writeScopes?: string[];
}

/**
 * Process-wide write-lock registry shared across concurrent Lead runs so two
 * simultaneous runs in the same workspace serialize overlapping writes and wake
 * each other immediately when a lock is released.
 */
export class SharedWriteLockRegistry {
  private readonly entries = new Set<ActiveWriteLockEntry>();
  private readonly listeners = new Set<() => void>();

  acquire(entry: ActiveWriteLockEntry): void {
    this.entries.add(entry);
  }

  release(entry: ActiveWriteLockEntry): void {
    if (!this.entries.delete(entry)) return;
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // isolate listener errors
      }
    }
  }

  findConflict(
    candidate: { taskId: string; cwd: string; writeScopes?: string[] },
  ): { title: string; scope: string } | null {
    for (const entry of this.entries) {
      if (entry.taskId === candidate.taskId) continue;
      const scope = findWriteScopeConflict(candidate, entry);
      if (scope) return { title: entry.title, scope };
    }
    return null;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

export interface ParallelScheduleOptions {
  maxConcurrentByAgent: Partial<Record<AgentId, number>>;
  isCanceled?: () => boolean;
  signal?: AbortSignal;
  /** Optional cross-run shared write-lock registry owned by EngineManager. */
  sharedWriteLocks?: SharedWriteLockRegistry;
  retryDelayMs?: (attempt: number) => number;
  onStateChange?: (update: ScheduledTaskStateUpdate) => void;
  onWarning?: (warning: string) => void;
}

export interface ParallelScheduleResult<TResult = unknown> {
  outcomes: Map<string, ScheduledTaskOutcome<TResult>>;
  warnings: string[];
  stats: {
    total: number;
    completed: number;
    failed: number;
    canceled: number;
    rateLimited: number;
    maxObservedParallel: number;
    retriesPerformed: number;
  };
}

const WHOLE_CWD_LOCK = '__cwd__';

function stripWinExtendedPrefix(rawPath: string): string {
  if (rawPath.startsWith('\\\\?\\UNC\\') || rawPath.startsWith('//?/UNC/')) {
    return `\\\\${rawPath.slice(8)}`;
  }
  if (rawPath.startsWith('\\\\?\\') || rawPath.startsWith('//?/')) {
    return rawPath.slice(4);
  }
  return rawPath;
}

/** Normalizes a workspace path for case-insensitive comparison on Windows. */
export function normalizeWorkspaceCwd(cwd: string): string {
  const cleaned = resolve(stripWinExtendedPrefix(cwd || '.')).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

/**
 * Normalizes a write scope relative to `cwd` into a canonical forward-slash key.
 * Returns `WHOLE_CWD_LOCK` if the scope resolves to the workspace root or outside it.
 */
export function normalizeWriteScope(cwd: string, rawScope: string): string {
  const trimmed = stripWinExtendedPrefix(String(rawScope ?? '').trim());
  if (!trimmed || trimmed === '.' || trimmed === './' || trimmed === '*') {
    return WHOLE_CWD_LOCK;
  }
  // Windows drive-relative paths like "C:foo" (without slash) are ambiguous -> conservative lock.
  if (/^[a-zA-Z]:(?![\\/])/.test(trimmed)) {
    return WHOLE_CWD_LOCK;
  }
  const base = resolve(stripWinExtendedPrefix(cwd || '.'));
  const abs = isAbsolute(trimmed) ? normalize(trimmed) : resolve(base, trimmed);
  const relRaw = relative(base, abs);
  if (!relRaw || relRaw === '.' || relRaw === '..' || relRaw.startsWith(`..${sep}`) || isAbsolute(relRaw)) {
    return WHOLE_CWD_LOCK;
  }
  const rel = relRaw.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!rel || rel === '.' || rel === '..' || rel.startsWith('../')) {
    return WHOLE_CWD_LOCK;
  }
  return process.platform === 'win32' ? rel.toLowerCase() : rel;
}

/**
 * Returns the conflicting scope label if two write tasks in the same workspace
 * overlap, or `null` if they can safely write in parallel.
 */
export function findWriteScopeConflict(
  a: { cwd: string; writeScopes?: string[] },
  b: { cwd: string; writeScopes?: string[] },
): string | null {
  if (normalizeWorkspaceCwd(a.cwd) !== normalizeWorkspaceCwd(b.cwd)) {
    return null;
  }
  const scopesA =
    a.writeScopes && a.writeScopes.length > 0
      ? a.writeScopes.map((s) => normalizeWriteScope(a.cwd, s))
      : [WHOLE_CWD_LOCK];
  const scopesB =
    b.writeScopes && b.writeScopes.length > 0
      ? b.writeScopes.map((s) => normalizeWriteScope(b.cwd, s))
      : [WHOLE_CWD_LOCK];

  for (const sa of scopesA) {
    for (const sb of scopesB) {
      if (sa === WHOLE_CWD_LOCK || sb === WHOLE_CWD_LOCK) {
        return '同工作区写锁';
      }
      if (sa === sb || sa.startsWith(`${sb}/`) || sb.startsWith(`${sa}/`)) {
        return sa.length <= sb.length ? sa : sb;
      }
    }
  }
  return null;
}

interface InternalTask {
  spec: ScheduledTaskSpec;
  index: number;
  resolvedDeps: string[];
  missingDeps: string[];
  downstreamCount: number;
  status: ScheduledTaskStatus;
  queueReason?: string;
  attempt: number;
  maxRetries: number;
  inCycle: boolean;
}

function resolveDependenciesAndCycles(
  tasks: ScheduledTaskSpec[],
  warnings: string[],
): InternalTask[] {
  const byPlanOrId = new Map<string, string>();
  for (const task of tasks) {
    byPlanOrId.set(task.id, task.id);
    if (task.planId && task.planId.trim()) {
      const key = task.planId.trim();
      if (!byPlanOrId.has(key)) {
        byPlanOrId.set(key, task.id);
      } else {
        warnings.push(`Duplicate planId "${key}" ignored for dependency lookup.`);
      }
    }
  }

  const internals: InternalTask[] = tasks.map((spec, index) => {
    const resolvedDeps: string[] = [];
    const missingDeps: string[] = [];
    const seen = new Set<string>();
    for (const rawDep of spec.dependsOn ?? []) {
      const depKey = String(rawDep ?? '').trim();
      if (!depKey) continue;
      const targetId = byPlanOrId.get(depKey);
      if (!targetId) {
        warnings.push(`Task "${spec.title}" depends on missing/truncated task "${depKey}"; failing task.`);
        missingDeps.push(depKey);
        continue;
      }
      if (targetId === spec.id) {
        warnings.push(`Task "${spec.title}" depends on itself; marked as cycle.`);
        resolvedDeps.push(targetId);
        continue;
      }
      if (!seen.has(targetId)) {
        seen.add(targetId);
        resolvedDeps.push(targetId);
      }
    }
    return {
      spec,
      index,
      resolvedDeps,
      missingDeps,
      downstreamCount: 0,
      status: 'queued',
      attempt: 0,
      maxRetries: Math.max(0, Math.trunc(spec.maxRetries ?? 0)),
      inCycle: false,
    };
  });

  const byId = new Map(internals.map((t) => [t.spec.id, t]));
  const dependents = new Map<string, string[]>();
  const inDegree = new Map<string, number>();

  for (const t of internals) {
    dependents.set(t.spec.id, []);
    inDegree.set(t.spec.id, t.resolvedDeps.length);
  }
  for (const t of internals) {
    for (const depId of t.resolvedDeps) {
      dependents.get(depId)?.push(t.spec.id);
    }
  }

  // Kahn's algorithm to detect cycles
  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }
  const visited = new Set<string>();
  while (queue.length > 0) {
    const cur = queue.shift()!;
    visited.add(cur);
    for (const next of dependents.get(cur) ?? []) {
      const nextDeg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) queue.push(next);
    }
  }

  for (const t of internals) {
    if (!visited.has(t.spec.id)) {
      t.inCycle = true;
    }
  }

  // Compute transitive downstream count for critical-path scheduling priority
  const memo = new Map<string, Set<string>>();
  const collectDownstream = (id: string, stack: Set<string>): Set<string> => {
    const cached = memo.get(id);
    if (cached) return cached;
    const acc = new Set<string>();
    if (stack.has(id)) return acc;
    stack.add(id);
    for (const next of dependents.get(id) ?? []) {
      acc.add(next);
      for (const deeper of collectDownstream(next, stack)) {
        acc.add(deeper);
      }
    }
    stack.delete(id);
    memo.set(id, acc);
    return acc;
  };
  for (const t of internals) {
    if (!t.inCycle) {
      t.downstreamCount = collectDownstream(t.spec.id, new Set()).size;
    }
  }

  // Validate references exist (keep byId used)
  void byId;
  return internals;
}

function defaultRetryDelayMs(attempt: number): number {
  return Math.min(8_000, 1_500 * Math.max(1, attempt));
}

/**
 * Executes a batch of tasks with:
 * - DAG dependency resolution & cycle detection
 * - Read/write scope conflict detection (parallel disjoint writes, serialized overlapping writes)
 * - Per-engine concurrency limits
 * - Critical-path priority (tasks unblocking more downstream tasks launch first)
 * - Live queue-reason notifications & optional rate-limit retry with backoff
 */
export async function runParallelSchedule<TResult = unknown>(
  tasks: ScheduledTaskSpec[],
  executor: (task: ScheduledTaskSpec, attempt: number) => Promise<ScheduledTaskOutcome<TResult>>,
  options: ParallelScheduleOptions,
): Promise<ParallelScheduleResult<TResult>> {
  const warnings: string[] = [];
  const outcomes = new Map<string, ScheduledTaskOutcome<TResult>>();
  const internals = resolveDependenciesAndCycles(tasks, warnings);
  for (const warning of warnings) {
    try {
      options.onWarning?.(warning);
    } catch {
      // Never let observer errors break scheduling
    }
  }

  const byId = new Map(internals.map((t) => [t.spec.id, t]));
  const runningByAgent = new Map<AgentId, number>();
  const runningTasks = new Set<InternalTask>();
  const sharedWriteLocks = options.sharedWriteLocks;
  const activeLockByTaskId = new Map<string, ActiveWriteLockEntry>();
  const retryingTimers = new Set<NodeJS.Timeout>();
  const retryingTaskIds = new Set<string>();

  let maxObservedParallel = 0;
  let retriesPerformed = 0;

  const limitFor = (agent: AgentId): number => {
    const raw = options.maxConcurrentByAgent[agent];
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return 1;
    return Math.max(1, Math.trunc(raw));
  };

  const emitState = (task: InternalTask, error?: string): void => {
    try {
      options.onStateChange?.({
        taskId: task.spec.id,
        status: task.status,
        queueReason: task.queueReason,
        error,
        attempt: task.attempt,
      });
    } catch {
      // Isolate observer failures so scheduler settlement never hangs
    }
  };

  const setQueueReason = (task: InternalTask, reason: string | undefined): void => {
    if (task.queueReason === reason) return;
    task.queueReason = reason;
    emitState(task);
  };

  const isTerminal = (status: ScheduledTaskStatus): boolean =>
    status === 'completed' || status === 'failed' || status === 'canceled' || status === 'rate_limited';

  const checkCanceled = (): boolean =>
    Boolean(options.signal?.aborted || options.isCanceled?.());

  // Fail cyclic or missing-dependency tasks immediately so they never deadlock or run out-of-order
  for (const task of internals) {
    if (task.missingDeps.length > 0) {
      const error = `前置任务缺失或已被预算截断: ${task.missingDeps.join(', ')}`;
      task.status = 'failed';
      task.queueReason = undefined;
      outcomes.set(task.spec.id, { status: 'failed', error });
      emitState(task, error);
    } else if (task.inCycle) {
      const error = `依赖环路导致无法调度: ${task.spec.title}`;
      task.status = 'failed';
      task.queueReason = undefined;
      outcomes.set(task.spec.id, { status: 'failed', error });
      emitState(task, error);
    }
  }

  const retryDelay = options.retryDelayMs ?? defaultRetryDelayMs;

  return new Promise<ParallelScheduleResult<TResult>>((resolveAll) => {
    let settled = false;

    const clearRetryTimers = (): void => {
      for (const timer of retryingTimers) clearTimeout(timer);
      retryingTimers.clear();
      retryingTaskIds.clear();
    };

    const onAbort = (): void => {
      clearRetryTimers();
      scheduleTick();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const unsubscribeLocks = sharedWriteLocks?.subscribe(() => scheduleTick());

    const finishIfDone = (): boolean => {
      if (settled) return true;
      if (runningTasks.size > 0 || retryingTaskIds.size > 0) return false;
      const allDone = internals.every((t) => isTerminal(t.status));
      if (!allDone) return false;

      settled = true;
      options.signal?.removeEventListener('abort', onAbort);
      unsubscribeLocks?.();
      clearRetryTimers();
      for (const entry of activeLockByTaskId.values()) {
        sharedWriteLocks?.release(entry);
      }
      activeLockByTaskId.clear();

      let completed = 0;
      let failed = 0;
      let canceled = 0;
      let rateLimited = 0;
      for (const outcome of outcomes.values()) {
        if (outcome.status === 'completed') completed += 1;
        else if (outcome.status === 'canceled') canceled += 1;
        else if (outcome.status === 'rate_limited') rateLimited += 1;
        else failed += 1;
      }

      resolveAll({
        outcomes,
        warnings,
        stats: {
          total: internals.length,
          completed,
          failed,
          canceled,
          rateLimited,
          maxObservedParallel,
          retriesPerformed,
        },
      });
      return true;
    };

    const launchTask = (task: InternalTask): void => {
      task.attempt += 1;
      task.status = 'running';
      task.queueReason = undefined;
      runningTasks.add(task);
      if (task.spec.access === 'write' && sharedWriteLocks) {
        const lockEntry: ActiveWriteLockEntry = {
          taskId: task.spec.id,
          title: task.spec.title,
          cwd: task.spec.cwd,
          writeScopes: task.spec.writeScopes,
        };
        sharedWriteLocks.acquire(lockEntry);
        activeLockByTaskId.set(task.spec.id, lockEntry);
      }
      const nextCount = (runningByAgent.get(task.spec.agent) ?? 0) + 1;
      runningByAgent.set(task.spec.agent, nextCount);
      if (runningTasks.size > maxObservedParallel) {
        maxObservedParallel = runningTasks.size;
      }
      emitState(task);

      void executor(task.spec, task.attempt)
        .catch((err): ScheduledTaskOutcome<TResult> => ({
          status: 'failed',
          error: (err as Error)?.message || String(err),
        }))
        .then((outcome) => {
          runningTasks.delete(task);
          const lockEntry = activeLockByTaskId.get(task.spec.id);
          if (lockEntry) {
            activeLockByTaskId.delete(task.spec.id);
            sharedWriteLocks?.release(lockEntry);
          }
          runningByAgent.set(
            task.spec.agent,
            Math.max(0, (runningByAgent.get(task.spec.agent) ?? 1) - 1),
          );

          const shouldRetry =
            outcome.status === 'rate_limited' &&
            task.attempt <= task.maxRetries &&
            !checkCanceled();

          if (shouldRetry) {
            retriesPerformed += 1;
            task.status = 'queued';
            task.queueReason = `限流退避重试中 (${task.attempt}/${task.maxRetries})`;
            retryingTaskIds.add(task.spec.id);
            emitState(task);
            const delay = Math.max(0, retryDelay(task.attempt));
            const timer = setTimeout(() => {
              retryingTimers.delete(timer);
              retryingTaskIds.delete(task.spec.id);
              scheduleTick();
            }, delay);
            retryingTimers.add(timer);
            scheduleTick();
            return;
          }

          task.status = outcome.status;
          task.queueReason = undefined;
          outcomes.set(task.spec.id, outcome);
          emitState(task, outcome.error);
          scheduleTick();
        });
    };

    const scheduleTick = (): void => {
      if (settled) return;

      const canceled = checkCanceled();
      if (canceled) {
        clearRetryTimers();
        for (const task of internals) {
          if (task.status === 'queued') {
            task.status = 'canceled';
            task.queueReason = undefined;
            outcomes.set(task.spec.id, { status: 'canceled', error: 'Canceled by user' });
            emitState(task, 'Canceled by user');
          }
        }
        finishIfDone();
        return;
      }

      // 1. Propagate failed/canceled dependencies immediately
      let propagated = true;
      while (propagated) {
        propagated = false;
        for (const task of internals) {
          if (task.status !== 'queued' || retryingTaskIds.has(task.spec.id)) continue;
          const failedDep = task.resolvedDeps
            .map((id) => byId.get(id))
            .find((dep) => dep && (dep.status === 'failed' || dep.status === 'canceled' || dep.status === 'rate_limited'));
          if (failedDep) {
            const upstreamError = outcomes.get(failedDep.spec.id)?.error;
            const error = `前置任务未完成: ${failedDep.spec.title}${upstreamError ? `（${upstreamError}）` : ''}`;
            task.status = failedDep.status === 'canceled' ? 'canceled' : 'failed';
            task.queueReason = `依赖跳过：${failedDep.spec.title}`;
            outcomes.set(task.spec.id, { status: task.status, error });
            emitState(task, error);
            propagated = true;
          }
        }
      }

      // 2. Sort queued candidates by explicit priority desc, then downstreamCount desc, then original order asc
      const candidates = internals
        .filter((t) => t.status === 'queued' && !retryingTaskIds.has(t.spec.id))
        .sort((a, b) => {
          const prioDiff = (b.spec.priority ?? 0) - (a.spec.priority ?? 0);
          if (prioDiff !== 0) return prioDiff;
          const downDiff = b.downstreamCount - a.downstreamCount;
          if (downDiff !== 0) return downDiff;
          return a.index - b.index;
        });

      for (const task of candidates) {
        // Check dependencies
        const pendingDeps = task.resolvedDeps
          .map((id) => byId.get(id))
          .filter((dep): dep is InternalTask => Boolean(dep && dep.status !== 'completed'));
        if (pendingDeps.length > 0) {
          setQueueReason(
            task,
            `等待前置任务: ${pendingDeps.map((d) => d.spec.title).join(', ')}`,
          );
          continue;
        }

        // Check write-scope conflicts against currently running write tasks (local + cross-run)
        if (task.spec.access === 'write') {
          let blocker: { title: string; scope: string } | null = null;
          if (sharedWriteLocks) {
            blocker = sharedWriteLocks.findConflict({
              taskId: task.spec.id,
              cwd: task.spec.cwd,
              writeScopes: task.spec.writeScopes,
            });
          } else {
            for (const running of runningTasks) {
              if (running.spec.access !== 'write') continue;
              const conflict = findWriteScopeConflict(task.spec, running.spec);
              if (conflict) {
                blocker = { title: running.spec.title, scope: conflict };
                break;
              }
            }
          }
          if (blocker) {
            setQueueReason(task, `等待写锁 (${blocker.scope}): ${blocker.title}`);
            continue;
          }
        }

        // Check per-engine concurrency slot
        const agentRunning = runningByAgent.get(task.spec.agent) ?? 0;
        const agentLimit = limitFor(task.spec.agent);
        if (agentRunning >= agentLimit) {
          setQueueReason(task, `等待 ${task.spec.agent} 并发槽位 (${agentRunning}/${agentLimit})`);
          continue;
        }

        launchTask(task);
      }

      finishIfDone();
    };

    scheduleTick();
  });
}
