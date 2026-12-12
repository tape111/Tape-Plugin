import { providerFailure, quotaNotice } from '../shared/provider-notice';
import { progressOnly } from './task-evidence';
import { spawn, type ChildProcess } from 'node:child_process';
import { detectRateLimit, isBenignCodexConfigWarning } from './adapters/rate-limit';
import type { AgentId, FailureKind, TokenUsage } from '../shared/types';
import { digest } from './fsjson';
import type { JobStore, StoredJobMeta } from './job-store';
import { redactText, type Logger } from './log';

export function killProcessTree(pid: number | undefined, child?: ChildProcess): void {
  if (!pid) return;
  const killChild = () => {
    try {
      if (child) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      } else {
        process.kill(pid, 'SIGKILL');
      }
    } catch {
      // The process may have exited while the cancellation was in flight.
    }
  };
  try {
    if (process.platform === 'win32') {
      const taskkill = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      taskkill.once('error', killChild);
      taskkill.once('exit', (code) => { if (code !== 0) killChild(); });
    } else {
      killChild();
    }
  } catch {
    killChild();
  }
}

export interface NativeTurnIO {
  write: (message: Record<string, unknown>) => void;
  emit: (event: Record<string, unknown>) => void;
  finish: (error?: string, resumeRejectedBeforePrompt?: boolean) => void;
  ready: (ready: boolean) => void;
  waitingForApproval?: (waiting: boolean) => void;
}

export interface NativeTurnConnection {
  start: () => void;
  receive: (line: string) => void;
  steer: (text: string, requestId: string, imagePaths?: string[]) => Promise<void>;
  close: () => void;
}

export interface SpawnSpec {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  stdin?: string;
  outFile?: string;
  nativeTurn?: (io: NativeTurnIO) => NativeTurnConnection;
}

export interface RunnerState {
  engineSessionId: string | null;
  finalText: string | null;
  streamedText: string;
  thinkingText: string;
  errorText: string | null;
  rateLimited: boolean;
  rateLimitReason: string | null;
  usage?: TokenUsage;
  /** Normalized failure category; unset for successful runs. */
  failureKind?: FailureKind;
  deniedActions?: string[];
  resumeRejectedBeforePrompt?: boolean;
}

export function isThreadResumeError(text: string): boolean {
  return /\b(?:not found|no such (?:thread|session|conversation)|network|connection|rollout|failed to resume|unknown (?:thread|session|conversation)|invalid (?:thread|session|conversation))\b|\bECONN(?:REFUSED|RESET)\b|active writer|thread-store conflict/i.test(text);
}

export interface ReportedRouting {
  model?: string;
  effort?: string;
}

export function reportEngineRouting(
  report: ((routing: ReportedRouting) => void) | undefined,
  ...records: unknown[]
): void {
  if (!report) return;
  const routing: ReportedRouting = {};
  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    const fields = record as Record<string, unknown>;
    for (const key of ['model', 'model_id', 'modelId'] as const) {
      const value = fields[key];
      if (typeof value === 'string' && value.trim()) {
        routing.model ??= value.trim();
      }
    }
    for (const key of ['reasoning_effort', 'reasoningEffort', 'effort'] as const) {
      const value = fields[key];
      if (typeof value === 'string' && value.trim()) {
        routing.effort ??= value.trim();
      }
    }
  }
  if (routing.model || routing.effort) report(routing);
}

export interface ClassifyFailureKindOptions {
  error?: string | null;
  exitCode?: number | null;
  rateLimited?: boolean;
  emptyOutput?: boolean;
  existing?: FailureKind;
}

/**
 * Maps raw runner/adapter signals onto the persisted `FailureKind` contract.
 * Explicit transport and rate-limit signals win over text heuristics, while an
 * already-classified approval block is preserved for exit-0/empty-output runs
 * (the most common silent `agy.exe` failure shape).
 */
export function classifyFailureKind(opts: ClassifyFailureKindOptions): FailureKind {
  const existing = opts.existing;
  const error = String(opts.error ?? '').toLowerCase();

  if (
    /spawn failed|prepare failed|failed to spawn|spawn error|\benoent\b|\beacces\b|not found at:/.test(
      error,
    )
  ) {
    return 'spawn_error';
  }
  if (opts.rateLimited) return 'rate_limited';
  if (
    /already has an active writer|thread-store conflict|thread store conflict|write lock|lock conflict|写锁/.test(
      error,
    )
  ) {
    return 'lock_conflict';
  }
  if (
    /auto[-_ ]?denied|approval[_ -]?blocked|permission|jetski:\s*no output produced|审批|权限被拦截|操作被拒绝/.test(
      error,
    )
  ) {
    return 'approval_blocked';
  }
  if (/canceled before start|\bcanceled\b|\bcancelled\b|job timed out|已取消|超时/.test(error)) {
    return 'canceled';
  }
  if (existing === 'approval_blocked') return 'approval_blocked';
  if (existing && existing !== 'unknown') return existing;
  if (
    opts.emptyOutput === true ||
    /empty output|no final output|without output|未生成最终回答/.test(error)
  ) {
    return opts.exitCode === 0 || opts.exitCode == null ? 'empty_output_exit_0' : 'unknown';
  }
  return 'unknown';
}

export interface RunnerCallbacks<TPayload> {
  prepare: (ctx: { jobId: string; payload: TPayload; meta: StoredJobMeta }) => SpawnSpec;
  onJsonEvent: (ctx: {
    jobId: string;
    payload: TPayload;
    event: Record<string, unknown>;
    state: RunnerState;
    store: JobStore;
  }) => void;
  onStderrLine?: (ctx: {
    jobId: string;
    payload: TPayload;
    line: string;
    state: RunnerState;
    store: JobStore;
  }) => void;
  finalize?: (ctx: {
    jobId: string;
    payload: TPayload;
    state: RunnerState;
    code: number;
    canceled: boolean;
    spec: SpawnSpec;
  }) => { finalText?: string; error?: string | null; rateLimited?: boolean };
  onSteerReady?: (jobId: string, payload: TPayload, ready: boolean) => void;
  onStarted?: (ctx: { jobId: string; payload: TPayload; pid: number | undefined }) => void;
  onFinished?: (ctx: {
    jobId: string;
    payload: TPayload;
    meta: StoredJobMeta;
    state: RunnerState;
    status: 'completed' | 'failed' | 'canceled' | 'rate_limited';
  }) => void;
}

export interface BaseJobPayload {
  prompt?: string;
  sessionId: string;
  messageId: string;
  cwd: string;
  label: string;
  engineSessionId?: string | null;
  /** Optional per-job hook routing key used by the Lead orchestrator. */
  hookKey?: string;
}

export class AgentRunner<TPayload extends BaseJobPayload> {
  readonly agent: AgentId;
  private readonly store: JobStore;
  private readonly logger: Logger;
  private maxConcurrent: number;
  private maxRuntimeMs: number;
  private readonly callbacks: RunnerCallbacks<TPayload>;

  private readonly queue: Array<{ jobId: string; payload: TPayload }> = [];
  private readonly childByJob = new Map<string, ChildProcess>();
  private readonly nativeByJob = new Map<string, { connection: NativeTurnConnection; ready: boolean }>();

  canSteer(jobId: string): boolean {
    return this.nativeByJob.get(jobId)?.ready === true && !this.canceled.has(jobId);
  }

  async steer(jobId: string, text: string, requestId: string, imagePaths?: string[]): Promise<void> {
    const native = this.nativeByJob.get(jobId);
    if (!native?.ready || this.canceled.has(jobId)) throw new Error('这条轨道已结束或暂时无法接收本轮引导');
    await native.connection.steer(text, requestId, imagePaths);
    this.store.appendEvent(jobId, { type: 'native.guidance_accepted', requestId });
  }
  /**
   * Per-job lifetime timers. `idle` is the runtime cap that only fires after
   * prolonged silence (re-armed on every stdout/stderr chunk), while `hard` is
   * the absolute ceiling that guarantees a runaway job still ends.
   */
  private readonly timerByJob = new Map<
    string,
    { idle: NodeJS.Timeout; hard: NodeJS.Timeout }
  >();
  private readonly canceled = new Set<string>();
  private runningCount = 0;

  constructor(opts: {
    agent: AgentId;
    store: JobStore;
    logger: Logger;
    maxConcurrent: number;
    maxRuntimeMs: number;
    callbacks: RunnerCallbacks<TPayload>;
  }) {
    this.agent = opts.agent;
    this.store = opts.store;
    this.logger = opts.logger;
    this.maxConcurrent = Math.max(1, opts.maxConcurrent);
    this.maxRuntimeMs = Math.max(5_000, opts.maxRuntimeMs);
    this.callbacks = opts.callbacks;
  }

  setLimits(maxConcurrent: number, maxRuntimeMs: number): void {
    this.maxConcurrent = Math.max(1, maxConcurrent);
    this.maxRuntimeMs = Math.max(5_000, maxRuntimeMs);
    this.drain();
  }

  getStats(): { activeJobs: number; queuedJobs: number } {
    return { activeJobs: this.runningCount, queuedJobs: this.queue.length };
  }

  submit(payload: TPayload): StoredJobMeta {
    const meta = this.store.create({
      agent: this.agent,
      sessionId: payload.sessionId,
      messageId: payload.messageId,
      label: payload.label,
      cwd: payload.cwd,
      engineSessionId: payload.engineSessionId ?? null,
      argsDigest: digest(payload),
    });
    this.queue.push({ jobId: meta.jobId, payload });
    this.drain();
    return meta;
  }

  private maintenance = false;

  setMaintenance(busy: boolean): void {
    this.maintenance = busy;
    if (!busy) this.drain();
  }

  private drain(): void {
    while (!this.maintenance && this.runningCount < this.maxConcurrent && this.queue.length > 0) {
      const next = this.queue.shift();
      if (next) this.launch(next);
    }
  }

  private launch(item: { jobId: string; payload: TPayload }): void {
    this.runningCount += 1;
    const { jobId, payload } = item;
    let spec: SpawnSpec;

    const state: RunnerState = {
      engineSessionId: payload.engineSessionId ?? null,
      finalText: null,
      streamedText: '',
      thinkingText: '',
      errorText: null,
      rateLimited: false,
      rateLimitReason: null,
    };

    try {
      spec = this.callbacks.prepare({ jobId, payload, meta: this.store.get(jobId) });
    } catch (err) {
      this.runningCount = Math.max(0, this.runningCount - 1);
      const error = `prepare failed: ${(err as Error).message}`;
      state.failureKind = 'spawn_error';
      const meta = this.store.finish(jobId, { status: 'failed', exitCode: null, error, finalText: '' });
      this.logger.error(`${this.agent} ${jobId} ${error}`);
      this.callbacks.onFinished?.({ jobId, payload, meta, state, status: 'failed' });
      this.drain();
      return;
    }

    let child;
    try {
      const needsCmdShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(spec.command);
      child = spawn(spec.command, spec.args, {
        cwd: spec.cwd,
        env: spec.env ?? process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: needsCmdShell,
      });
    } catch (err) {
      this.runningCount = Math.max(0, this.runningCount - 1);
      const error = `spawn failed: ${(err as Error).message}`;
      state.failureKind = 'spawn_error';
      const meta = this.store.finish(jobId, { status: 'failed', exitCode: null, error, finalText: '' });
      this.logger.error(`${this.agent} ${jobId} ${error}`);
      this.callbacks.onFinished?.({ jobId, payload, meta, state, status: 'failed' });
      this.drain();
      return;
    }

    if (child.pid) {
      this.childByJob.set(jobId, child);
      this.store.markRunning(jobId, child.pid);
      this.store.appendEvent(jobId, { type: 'job.started', pid: child.pid, cwd: spec.cwd });
      this.callbacks.onStarted?.({ jobId, payload, pid: child.pid });
    }

    let stdoutBuf = '';
    let stderrBuf = '';
    let resumeDiagnostic: string | undefined;
    let settled = false;
    let nativeExitCode: number | undefined;
    let nativeCloseTimer: NodeJS.Timeout | undefined;

    const emitEvent = (event: Record<string, unknown>) => {
      this.store.appendEvent(jobId, event);
      try {
        this.callbacks.onJsonEvent({ jobId, payload, event, state, store: this.store });
      } catch (err) {
        this.logger.warn(`${this.agent} ${jobId} event parser error: ${(err as Error).message}`);
      }
    };
    const handleStdoutLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line) return;
      const native = this.nativeByJob.get(jobId);
      if (native) {
        native.connection.receive(line);
        return;
      }
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(line) as Record<string, unknown>;
      } catch {
        this.store.appendEvent(jobId, { type: 'stdout.raw', text: redactText(line).slice(0, 2000) });
        return;
      }
      emitEvent(event);
    };

    const handleStderrLine = (rawLine: string) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      const diagnostic = redactText(trimmed).slice(0, 2000);
      this.store.appendEvent(jobId, { type: 'stderr', text: diagnostic });
      if (spec.nativeTurn) return; // The protocol's terminal event owns the job result.
      if (payload.engineSessionId && isThreadResumeError(trimmed) &&
        !(this.agent === 'codex' && isBenignCodexConfigWarning(trimmed))) {
        resumeDiagnostic = diagnostic;
      }
      try {
        this.callbacks.onStderrLine?.({ jobId, payload, line: trimmed, state, store: this.store });
      } catch (err) {
        this.logger.warn(`${this.agent} ${jobId} stderr parser error: ${(err as Error).message}`);
      }
    };

    // A fixed wall-clock cap used to kill long jobs that were still streaming
    // (e.g. Codex xhigh producing >1 MB of tool events well past 600s). Treat
    // `maxRuntimeMs` as an idle timeout instead, re-armed on any output, and
    // keep a generous absolute ceiling so a truly stuck job still ends.
    // `job timed out` stays in both messages for classifyFailureKind.
    const idleTimeoutMs = this.maxRuntimeMs;
    const idleTimeoutSec = Math.max(1, Math.round(idleTimeoutMs / 1000));
    const hardTimeoutMs = Math.max(idleTimeoutMs * 4, 3_600_000);
    const hardTimeoutSec = Math.round(hardTimeoutMs / 1000);
    let idleTimeoutFired = false;
    let waitingForApproval = false;
    const failForTimeout = (message: string, afterMs: number, reason: 'idle' | 'hard_limit') => {
      if (settled) return;
      this.canceled.add(jobId);
      state.errorText = message;
      this.store.appendEvent(jobId, { type: 'job.timeout', afterMs, reason });
      this.nativeByJob.get(jobId)?.connection.close();
      killProcessTree(child.pid, child);
    };
    const onIdleTimeout = () => {
      if (settled || idleTimeoutFired || waitingForApproval) return;
      idleTimeoutFired = true;
      failForTimeout(
        `Job timed out after ${idleTimeoutSec}s with no output`,
        idleTimeoutMs,
        'idle',
      );
    };
    const onHardTimeout = () => {
      if (settled) return;
      // A stuck job whose idle kill did not take effect is still re-killed at
      // the absolute ceiling; the idle timer must not overwrite that message.
      idleTimeoutFired = true;
      failForTimeout(
        `Job timed out after reaching hard limit ${hardTimeoutSec}s`,
        hardTimeoutMs,
        'hard_limit',
      );
    };
    const timers = {
      idle: setTimeout(onIdleTimeout, idleTimeoutMs),
      hard: setTimeout(onHardTimeout, hardTimeoutMs),
    };
    const armIdleTimer = () => {
      if (settled || idleTimeoutFired || waitingForApproval) return;
      clearTimeout(timers.idle);
      timers.idle = setTimeout(onIdleTimeout, idleTimeoutMs);
    };
    this.timerByJob.set(jobId, timers);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      armIdleTimer();
      stdoutBuf += chunk;
      let idx: number;
      while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        handleStdoutLine(line);
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      armIdleTimer();
      stderrBuf += chunk;
      let idx: number;
      while ((idx = stderrBuf.indexOf('\n')) >= 0) {
        const line = stderrBuf.slice(0, idx);
        stderrBuf = stderrBuf.slice(idx + 1);
        handleStderrLine(line);
      }
    });

    const settle = (code: number) => {
      if (settled) return;
      settled = true;

      // Flush trailing partial lines without newline
      if (stdoutBuf.trim()) {
        handleStdoutLine(stdoutBuf);
        stdoutBuf = '';
      }
      if (stderrBuf.trim()) {
        handleStderrLine(stderrBuf);
        stderrBuf = '';
      }

      this.clearJobTimers(jobId);
      this.childByJob.delete(jobId);
      this.runningCount = Math.max(0, this.runningCount - 1);

      const wasCanceled = this.canceled.delete(jobId);
      let finalized: { finalText?: string; error?: string | null; rateLimited?: boolean } = {};
      try {
        finalized =
          this.callbacks.finalize?.({ jobId, payload, state, code, canceled: wasCanceled, spec }) ?? {};
      } catch (err) {
        this.logger.warn(`${this.agent} ${jobId} finalize error: ${(err as Error).message}`);
      }

      const finalText = finalized.finalText ?? state.finalText ?? state.streamedText ?? '';
      const hasFinalText = finalText.trim().length > 0;
      const approvalBlocked = state.failureKind === 'approval_blocked';
      const isRateLimited = !approvalBlocked && Boolean(finalized.rateLimited || state.rateLimited || quotaNotice(finalText));
      const explicitError = finalized.error ?? state.errorText ?? providerFailure(finalText) ??
        (code !== 0 || !hasFinalText ? resumeDiagnostic : undefined) ?? null;
      const emptyOutputError = !wasCanceled && !isRateLimited && code === 0 && !explicitError
        ? !hasFinalText ? '引擎本轮结束时没有返回正文。请查看工具记录和引擎额度。'
          : progressOnly(finalText, payload.prompt) ? '引擎只返回了进度说明，缺少最终结果。请先核对工具回执。' : null
        : null;

      const status: 'completed' | 'failed' | 'canceled' | 'rate_limited' = wasCanceled
        ? 'canceled'
        : isRateLimited
          ? 'rate_limited'
          : code === 0 && !approvalBlocked && !explicitError && !emptyOutputError
            ? 'completed'
            : 'failed';

      const error =
        status === 'completed'
          ? null
          : ((isRateLimited ? state.rateLimitReason : null) ?? explicitError ?? emptyOutputError ??
            (approvalBlocked ? 'Engine approval blocked an action' : `Exited with code ${code}`));

      if (wasCanceled) {
        state.failureKind = 'canceled';
      } else if (isRateLimited) {
        state.failureKind = 'rate_limited';
      } else if (emptyOutputError) {
        state.failureKind =
          state.failureKind === 'approval_blocked' ? 'approval_blocked' : 'empty_output_exit_0';
      } else if (status === 'failed') {
        state.failureKind = classifyFailureKind({
          error: explicitError,
          exitCode: code,
          rateLimited: isRateLimited,
          emptyOutput: false,
          existing: state.failureKind,
        });
      }

      const meta = this.store.finish(jobId, {
        status,
        exitCode: code,
        error: error === null ? null : redactText(error),
        finalText,
        usage: state.usage,
      });

      this.callbacks.onFinished?.({ jobId, payload, meta, state, status });
      this.drain();
    };

    child.on('close', (code) => {
      if (nativeCloseTimer) clearTimeout(nativeCloseTimer);
      const native = this.nativeByJob.get(jobId);
      if (native) {
        this.nativeByJob.delete(jobId);
        native.connection.close();
        this.callbacks.onSteerReady?.(jobId, payload, false);
        if (nativeExitCode === undefined && !this.canceled.has(jobId)) {
          state.errorText ??= '原生引擎连接在收到轮次结束事件前关闭';
        }
      }
      settle(nativeExitCode ?? code ?? 1);
    });
    child.on('error', (err) => {
      state.errorText = err.message;
      state.failureKind = 'spawn_error';
      this.store.appendEvent(jobId, { type: 'job.error', error: err.message });
      if (!child.pid) settle(1);
    });

    try {
      if (spec.nativeTurn) {
        const connection = spec.nativeTurn({
          write: (message) => {
            if (child.stdin.destroyed || child.stdin.writableEnded) throw new Error('原生引擎输入已关闭');
            child.stdin.write(JSON.stringify(message) + '\n');
          },
          emit: emitEvent,
          waitingForApproval: (waiting) => {
            waitingForApproval = waiting;
            if (waiting) clearTimeout(timers.idle);
            else armIdleTimer();
          },
          ready: (ready) => {
            const native = this.nativeByJob.get(jobId);
            if (!native || native.ready === ready) return;
            native.ready = ready;
            this.callbacks.onSteerReady?.(jobId, payload, ready && !this.canceled.has(jobId));
          },
          finish: (error, resumeRejectedBeforePrompt) => {
            if (nativeExitCode !== undefined || settled) return;
            nativeExitCode = error ? 1 : 0;
            if (error) {
              state.errorText = error;
              const limit = detectRateLimit(error);
              if (limit) {
                state.rateLimited = true;
                state.rateLimitReason = limit;
              }
              state.resumeRejectedBeforePrompt = resumeRejectedBeforePrompt === true;
              // Use the same adapter failure path as the CLI transport.
              if (!this.canceled.has(jobId)) emitEvent({ type: 'error', message: error, transport: 'native' });
            }
            child.stdin.end();
            nativeCloseTimer = setTimeout(() => killProcessTree(child.pid, child), 800);
          },
        });
        this.nativeByJob.set(jobId, { connection, ready: false });
        child.stdin.on('error', () => killProcessTree(child.pid, child));
        connection.start();
      } else if (spec.stdin !== undefined) {
        child.stdin.end(spec.stdin, 'utf8');
      } else {
        child.stdin.end();
      }
    } catch (err) {
      state.errorText = (err as Error).message;
      this.logger.warn(`${this.agent} ${jobId} stdin setup failed: ${state.errorText}`);
      killProcessTree(child.pid, child);
    }
  }

  /** Clears both lifetime timers for a job so no handle survives settlement. */
  private clearJobTimers(jobId: string): void {
    const timers = this.timerByJob.get(jobId);
    if (!timers) return;
    clearTimeout(timers.idle);
    clearTimeout(timers.hard);
    this.timerByJob.delete(jobId);
  }

  cancel(jobId: string): { canceled: boolean; status: string } {
    const queuedIndex = this.queue.findIndex((i) => i.jobId === jobId);
    if (queuedIndex >= 0) {
      const [item] = this.queue.splice(queuedIndex, 1);
      const meta = this.store.finish(item.jobId, {
        status: 'canceled',
        exitCode: null,
        error: 'Canceled before start',
        finalText: '',
      });
      this.callbacks.onFinished?.({
        jobId: item.jobId,
        payload: item.payload,
        meta,
        state: {
          engineSessionId: item.payload.engineSessionId ?? null,
          finalText: '',
          streamedText: '',
          thinkingText: '',
          errorText: 'Canceled before start',
          rateLimited: false,
          rateLimitReason: null,
          failureKind: 'canceled',
        },
        status: 'canceled',
      });
      return { canceled: true, status: 'canceled' };
    }
    const child = this.childByJob.get(jobId);
    let meta: StoredJobMeta;
    try {
      meta = this.store.get(jobId);
    } catch {
      return { canceled: false, status: 'unknown' };
    }
    if (!child || meta.status !== 'running') {
      return { canceled: false, status: meta.status };
    }
    if (this.canceled.has(jobId)) return { canceled: true, status: 'canceling' };
    this.canceled.add(jobId);
    this.store.appendEvent(jobId, { type: 'job.cancel_requested' });
    this.nativeByJob.get(jobId)?.connection.close();
    killProcessTree(child.pid, child);
    return { canceled: true, status: 'canceling' };
  }

  cancelAll(reason = 'App shutting down'): void {
    for (const [jobId, child] of [...this.childByJob.entries()]) {
      this.canceled.add(jobId);
      this.nativeByJob.get(jobId)?.connection.close();
      try {
        this.store.appendEvent(jobId, { type: 'job.shutdown_cancel', reason });
      } catch {
        // ignore
      }
      killProcessTree(child.pid, child);
    }
    for (const item of this.queue.splice(0, this.queue.length)) {
      try {
        const meta = this.store.finish(item.jobId, {
          status: 'canceled',
          exitCode: null,
          error: reason,
          finalText: '',
        });
        this.callbacks.onFinished?.({
          jobId: item.jobId,
          payload: item.payload,
          meta,
          state: {
            engineSessionId: item.payload.engineSessionId ?? null,
            finalText: '',
            streamedText: '',
            thinkingText: '',
            errorText: reason,
            rateLimited: false,
            rateLimitReason: null,
            failureKind: 'canceled',
          },
          status: 'canceled',
        });
      } catch {
        // ignore
      }
    }
    for (const jobId of [...this.timerByJob.keys()]) this.clearJobTimers(jobId);
  }
}
