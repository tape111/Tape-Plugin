import type { AgentId, TokenUsage } from './types';

export interface ModelContextWindowInfo {
  limitTokens: number | null;
  source: 'known' | 'unknown';
}

export interface CacheHitStats {
  hitRatePct: number | null;
  cachedTokens: number;
  inputTokens: number;
  tier: 'high' | 'mid' | 'low' | 'none';
}

export interface ContextWindowUsage {
  inputTokens: number | null;
  limitTokens: number | null;
  usedPct: number | null;
  status: 'ok' | 'warn' | 'critical' | 'unknown';
  source: 'measured' | 'unknown';
}

/**
 * Returns the known context-window token limit for recognized models across
 * Antigravity, Codex, and DSH. Unknown models honestly return `null` rather
 * than fabricating a percentage.
 */
export function estimateModelContextWindow(
  agent: AgentId,
  model?: string,
): ModelContextWindowInfo {
  const m = (model ?? '').trim().toLowerCase();

  if (m) {
    if (m.includes('gemini') || m.includes('neon')) {
      return { limitTokens: 1_000_000, source: 'known' };
    }
    if (m.includes('claude') || m.includes('sonnet') || m.includes('opus') || m.includes('haiku')) {
      return { limitTokens: 200_000, source: 'known' };
    }
    if (m.includes('gpt-5') || m.includes('codex')) {
      return { limitTokens: 272_000, source: 'known' };
    }
    if (m.includes('gpt-4.1')) {
      return { limitTokens: 1_000_000, source: 'known' };
    }
    if (m.includes('gpt-4o') || m.includes('o3') || m.includes('o4')) {
      return { limitTokens: 200_000, source: 'known' };
    }
    if (m.includes('deepseek')) {
      return { limitTokens: 128_000, source: 'known' };
    }
  }

  // Conservative engine-family defaults when the model name is omitted (default model).
  if (!m) {
    if (agent === 'anti') return { limitTokens: 1_000_000, source: 'known' };
    if (agent === 'codex') return { limitTokens: 272_000, source: 'known' };
    if (agent === 'dsh') return { limitTokens: 128_000, source: 'known' };
  }

  return { limitTokens: null, source: 'unknown' };
}

/**
 * Computes prompt-cache hit percentage from measured token usage.
 */
export function computeCacheHitStats(usage?: TokenUsage): CacheHitStats {
  const inputTokens =
    typeof usage?.inputTokens === 'number' && Number.isFinite(usage.inputTokens) && usage.inputTokens > 0
      ? Math.trunc(usage.inputTokens)
      : 0;
  const cachedTokens =
    typeof usage?.cachedInputTokens === 'number' &&
    Number.isFinite(usage.cachedInputTokens) &&
    usage.cachedInputTokens > 0
      ? Math.trunc(usage.cachedInputTokens)
      : 0;

  if (inputTokens <= 0) {
    return { hitRatePct: null, cachedTokens, inputTokens, tier: 'none' };
  }

  const denominator = Math.max(inputTokens, cachedTokens);
  const hitRatePct = Math.min(100, Math.max(0, Math.round((cachedTokens / denominator) * 100)));
  const tier: CacheHitStats['tier'] =
    cachedTokens <= 0
      ? 'none'
      : hitRatePct >= 60
        ? 'high'
        : hitRatePct >= 20
          ? 'mid'
          : 'low';

  return { hitRatePct, cachedTokens, inputTokens, tier };
}

/**
 * Computes context-window usage from the latest request and the known
 * model limit. Never fabricates a bar if inputTokens or model limit is unknown.
 */
export function computeWindowUsage(
  usage: TokenUsage | undefined,
  agent: AgentId,
  model?: string,
): ContextWindowUsage {
  const latest = usage?.lastInputTokens ?? usage?.inputTokens;
  const inputTokens = typeof latest === 'number' && Number.isFinite(latest) && latest > 0 ? Math.trunc(latest) : null;
  const { limitTokens } = estimateModelContextWindow(agent, model);

  if (inputTokens === null || limitTokens === null || limitTokens <= 0) {
    return {
      inputTokens,
      limitTokens,
      usedPct: null,
      status: 'unknown',
      source: inputTokens !== null ? 'measured' : 'unknown',
    };
  }

  const usedPct = Math.min(100, Math.max(0, Math.round((inputTokens / limitTokens) * 100)));
  const status: ContextWindowUsage['status'] =
    usedPct >= 85 ? 'critical' : usedPct >= 68 ? 'warn' : 'ok';

  return {
    inputTokens,
    limitTokens,
    usedPct,
    status,
    source: 'measured',
  };
}
