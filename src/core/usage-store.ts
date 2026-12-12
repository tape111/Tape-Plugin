import { readEngineLimit } from './adapters/rate-limit';
import { resolve } from 'node:path';
import type { AgentId, TokenUsage } from '../shared/types';
import { readJson, todayKey, writeJsonAtomic } from './fsjson';

export interface DailyAgentUsage {
  calls: number;
  unreportedCalls?: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  thinkingTokens: number;
  durationMs: number;
  rateLimitHits: number;
  lastError?: string;
  rateLimitUntil?: string;
  estimatedReset?: boolean;
}

type DailyStoreShape = Record<string, Partial<Record<AgentId, DailyAgentUsage>>>;

function emptyUsage(): DailyAgentUsage {
  return {
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    thinkingTokens: 0,
    durationMs: 0,
    rateLimitHits: 0,
  };
}

export class UsageStore {
  private readonly filePath: string;
  private data: DailyStoreShape;

  constructor(dataDir: string) {
    this.filePath = resolve(dataDir, 'usage-daily.json');
    this.data = readJson<DailyStoreShape>(this.filePath, {});
  }

  private ensureToday(agent: AgentId): DailyAgentUsage {
    const day = todayKey();
    if (!this.data[day]) this.data[day] = {};
    if (!this.data[day][agent]) {
      const entry=emptyUsage();
      const previous=Object.keys(this.data).filter(key=>key<day && this.data[key][agent]).sort().pop();
      const prior=previous && this.data[previous][agent];
      if (prior && prior.rateLimitUntil && Date.parse(prior.rateLimitUntil)>Date.now()) {
        entry.rateLimitUntil=prior.rateLimitUntil;
        entry.estimatedReset=prior.estimatedReset;
        entry.lastError=prior.lastError;
      }
      this.data[day][agent] = entry;
    }
    return this.data[day][agent]!;
  }

  getToday(agent: AgentId): DailyAgentUsage {
    const result = {...this.ensureToday(agent)};
    if (result.rateLimitUntil && Date.parse(result.rateLimitUntil) <= Date.now()) {
      delete result.rateLimitUntil;
      delete result.estimatedReset;
      delete result.lastError;
    }
    return result;
  }

  private recordUsage(agent: AgentId, durationMs: number, usage?: TokenUsage): DailyAgentUsage {
    const entry = this.ensureToday(agent);
    entry.calls += 1;
    entry.durationMs += Math.max(0, durationMs);
    if (usage && (usage.inputTokens !== undefined || usage.outputTokens !== undefined)) {
      entry.inputTokens += usage.inputTokens ?? 0;
      entry.outputTokens += usage.outputTokens ?? 0;
      entry.cachedInputTokens += usage.cachedInputTokens ?? 0;
      entry.thinkingTokens += usage.thinkingTokens ?? 0;
    } else entry.unreportedCalls = (entry.unreportedCalls ?? 0) + 1;
    return entry;
  }

  recordCompletion(agent: AgentId, durationMs: number, usage?: TokenUsage): DailyAgentUsage {
    const entry = this.recordUsage(agent, durationMs, usage);
    entry.lastError = undefined;
    entry.rateLimitUntil = undefined;
    entry.estimatedReset = undefined;
    writeJsonAtomic(this.filePath, this.data);
    return { ...entry };
  }

  recordError(agent: AgentId, error: string, rateLimited = false, durationMs = 0, usage?: TokenUsage): DailyAgentUsage {
    const entry = this.recordUsage(agent, durationMs, usage);
    entry.lastError = error.slice(0, 400);
    if (rateLimited) {
      entry.rateLimitHits += 1;
      const actual = readEngineLimit(error)?.resetAt;
      entry.estimatedReset = !actual;
      entry.rateLimitUntil = actual ?? new Date(Date.now() + 5 * 60 * 1000).toISOString();
    } else {
      entry.rateLimitUntil = undefined;
      entry.estimatedReset = undefined;
    }
    writeJsonAtomic(this.filePath, this.data);
    return { ...entry };
  }

  clearRateLimit(agent: AgentId): void {
    const entry = this.ensureToday(agent);
    entry.lastError = undefined;
    entry.rateLimitUntil = undefined;
    entry.estimatedReset = undefined;
    writeJsonAtomic(this.filePath, this.data);
  }

  /** Clears a stale sticky error for today and persists the change. */
  clearError(agent: AgentId): void {
    const entry = this.ensureToday(agent);
    entry.lastError = undefined;
    writeJsonAtomic(this.filePath, this.data);
  }
}
