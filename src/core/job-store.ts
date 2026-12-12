import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AgentId, JobRecordSummary, TokenUsage } from '../shared/types';
import { appendJsonlSync, ensureDir, newId, nowIso, readJson, truncateText, writeJsonAtomic } from './fsjson';
import type { Logger } from './log';

export interface StoredJobMeta extends JobRecordSummary {
  pid: number | null;
  finalChars: number;
  argsDigest: string;
}

export class JobStore {
  readonly jobsDir: string;
  private readonly logger?: Logger;
  private readonly running = new Map<string, { meta: StoredJobMeta; tail: Array<Record<string, unknown>> }>();
  private readonly waiters = new Map<string, Set<(meta: StoredJobMeta) => void>>();
  private readonly bufferLimit: number;

  constructor(jobsDir: string, logger?: Logger, bufferLimit = 60) {
    this.jobsDir = jobsDir;
    this.logger = logger;
    this.bufferLimit = bufferLimit;
    ensureDir(jobsDir);
  }

  dirOf(jobId: string): string {
    return resolve(this.jobsDir, jobId);
  }

  private metaFile(jobId: string): string {
    return resolve(this.dirOf(jobId), 'meta.json');
  }

  private eventsFile(jobId: string): string {
    return resolve(this.dirOf(jobId), 'events.ndjson');
  }

  private finalFile(jobId: string): string {
    return resolve(this.dirOf(jobId), 'final.txt');
  }

  get(jobId: string): StoredJobMeta {
    const rt = this.running.get(jobId);
    if (rt) return rt.meta;
    const meta = readJson<StoredJobMeta | null>(this.metaFile(jobId), null);
    if (!meta) throw new Error(`Unknown job: ${jobId}`);
    return meta;
  }

  private persist(meta: StoredJobMeta): StoredJobMeta {
    writeJsonAtomic(this.metaFile(meta.jobId), meta);
    const rt = this.running.get(meta.jobId);
    if (rt) rt.meta = meta;
    return meta;
  }

  update(jobId: string, patch: Partial<StoredJobMeta>): StoredJobMeta {
    return this.persist({ ...this.get(jobId), ...patch });
  }

  create(input: {
    agent: AgentId;
    sessionId: string;
    messageId: string;
    label: string;
    cwd: string;
    argsDigest: string;
    engineSessionId?: string | null;
  }): StoredJobMeta {
    const jobId = newId(`job-${input.agent}`);
    ensureDir(this.dirOf(jobId));
    const meta: StoredJobMeta = {
      jobId,
      agent: input.agent,
      sessionId: input.sessionId,
      messageId: input.messageId,
      label: input.label,
      cwd: input.cwd,
      status: 'queued',
      createdAt: nowIso(),
      startedAt: null,
      finishedAt: null,
      exitCode: null,
      error: null,
      engineSessionId: input.engineSessionId ?? null,
      pid: null,
      finalChars: 0,
      argsDigest: input.argsDigest,
    };
    writeJsonAtomic(this.metaFile(jobId), meta);
    writeFileSync(this.eventsFile(jobId), '', 'utf8');
    this.running.set(jobId, { meta, tail: [] });
    return meta;
  }

  appendEvent(jobId: string, event: Record<string, unknown>): Record<string, unknown> {
    const line = { ts: nowIso(), ...event };
    try {
      appendJsonlSync(this.eventsFile(jobId), line);
      const rt = this.running.get(jobId);
      if (rt) {
        rt.tail.push(line);
        while (rt.tail.length > this.bufferLimit) rt.tail.shift();
      }
    } catch (err) {
      this.logger?.warn(`Failed to append job event ${jobId}: ${(err as Error).message}`);
    }
    return line;
  }

  markRunning(jobId: string, pid: number | undefined): StoredJobMeta {
    return this.update(jobId, { status: 'running', startedAt: nowIso(), pid: pid ?? null });
  }

  setEngineSession(jobId: string, engineSessionId: string): void {
    if (!engineSessionId) return;
    const meta = this.get(jobId);
    if (meta.engineSessionId === engineSessionId) return;
    this.update(jobId, { engineSessionId });
    this.appendEvent(jobId, { type: 'job.engine_session', engineSessionId });
  }

  finish(
    jobId: string,
    result: {
      status: 'completed' | 'failed' | 'canceled' | 'rate_limited';
      exitCode: number | null;
      error: string | null;
      finalText: string;
      usage?: TokenUsage;
    },
  ): StoredJobMeta {
    const meta = this.get(jobId);
    writeFileSync(this.finalFile(jobId), result.finalText, 'utf8');
    const updated: StoredJobMeta = {
      ...meta,
      status: result.status,
      exitCode: result.exitCode,
      error: result.error,
      finalChars: result.finalText.length,
      usage: result.usage ?? meta.usage,
      finishedAt: nowIso(),
    };
    this.persist(updated);
    this.running.delete(jobId);
    const set = this.waiters.get(jobId);
    if (set) {
      for (const fn of set) {
        try {
          fn(updated);
        } catch {
          // ignore listener error
        }
      }
      this.waiters.delete(jobId);
    }
    return updated;
  }

  wait(jobId: string, timeoutMs = 60_000): Promise<StoredJobMeta> {
    const meta = this.get(jobId);
    if (meta.status !== 'running' && meta.status !== 'queued') return Promise.resolve(meta);
    return new Promise((resolvePromise) => {
      const set = this.waiters.get(jobId) ?? new Set();
      this.waiters.set(jobId, set);
      const timer = setTimeout(() => {
        set.delete(onDone);
        resolvePromise(this.get(jobId));
      }, Math.max(1, Math.min(timeoutMs, 2_147_483_647)));
      const onDone = (m: StoredJobMeta) => {
        clearTimeout(timer);
        set.delete(onDone);
        resolvePromise(m);
      };
      set.add(onDone);
    });
  }

  listActiveForSession(sessionId: string): StoredJobMeta[] {
    return [...this.running.values()]
      .map(({ meta }) => meta)
      .filter((meta) => meta.sessionId === sessionId);
  }

  readFinal(jobId: string, maxChars = 16_000): { text: string; truncated: boolean } {
    const file = this.finalFile(jobId);
    if (!existsSync(file)) return { text: '', truncated: false };
    return truncateText(readFileSync(file, 'utf8'), maxChars);
  }

  list(limit = 30): JobRecordSummary[] {
    if (!existsSync(this.jobsDir)) return [];
    const metas: StoredJobMeta[] = [];
    for (const entry of readdirSync(this.jobsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const meta = readJson<StoredJobMeta | null>(this.metaFile(entry.name), null);
      if (meta) metas.push(meta);
    }
    return metas
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, limit);
  }

  reconcileOrphans(): number {
    let count = 0;
    for (const meta of this.list(500)) {
      if (meta.status !== 'running' && meta.status !== 'queued') continue;
      this.finish(meta.jobId, {
        status: 'failed',
        exitCode: null,
        error: 'App restarted while job was still active',
        finalText: '',
      });
      count += 1;
    }
    if (count > 0) this.logger?.warn(`Reconciled ${count} orphan job(s)`);
    return count;
  }
}
