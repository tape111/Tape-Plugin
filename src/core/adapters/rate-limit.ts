const QUOTA_EXHAUSTED = /\b(?:individual quota reached|insufficient[_ -]quota|quota[\s_-]+(?:exceeded|exhausted|reached)|(?:exceeded|exhausted|reached)\s+(?:your\s+|the\s+)?(?:current\s+)?quota|usage[\s_-]+limit(?:[\s_-]+(?:reached|exceeded))?)\b/i;
const RATE_LIMIT_PATTERNS = [
  /(?:^|\b(?:http(?:\/\d(?:\.\d)?)?|status(?:\s+code)?|code)["']?\s*[:=]?\s*["']?)429\b/i,
  /\b(?:rate[\s_-]?limit(?:ed|ing)?|too\s+many\s+requests|resource_exhausted|capacity\s+exhausted)\b/i,
];

const SOURCE_CODE_LINE_RE =
  /^\s*(?:[+-]\s*)?(?:export\s+)?(?:type|interface|const|let|var|function|class|import|return|case|if|else)\b|['"`]rate[_-]?limited['"`]\s*[:=]/;

export function readEngineLimit(text: string, now = Date.now()): {
  kind: 'quota_exhausted' | 'rate_limited';
  reason: string;
  resetAt?: string;
} | null {
  const reason = String(text ?? '').trim();
  if (!reason || SOURCE_CODE_LINE_RE.test(reason)) return null;
  const quota = QUOTA_EXHAUSTED.test(reason);
  if (!quota && !RATE_LIMIT_PATTERNS.some((pattern) => pattern.test(reason))) return null;

  const absolute = reason.match(/\b(?:resets?[_ ]?at|reset[_ ]?time|retry[_ ]?at)["']?\s*[:=]?\s*["']?(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})|\d{13}\b|\d{10}\b)/i)?.[1];
  const relative = reason.match(/\b(?:retry[_ -]?after(?:[_ -]?seconds)?|try again in|resets? in)["']?\s*[:=]?\s*["']?(\d+(?:\.\d+)?)\s*(milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)?\b/i);
  const absoluteMs = absolute && /^\d+$/.test(absolute)
    ? Number(absolute) * (absolute.length === 10 ? 1000 : 1)
    : Date.parse(absolute ?? '');
  const unit = relative?.[2]?.toLowerCase() ?? 's';
  const scale = unit === 'ms' || unit.startsWith('millisecond') ? 1
    : unit.startsWith('d') ? 86_400_000
      : unit.startsWith('h') ? 3_600_000
        : unit.startsWith('m') ? 60_000 : 1000;
  const combined=reason.match(/\b(?:reset[s]? in|try again in|retry[_ -]?after)\s*[:=]?\s*((?:\d+(?:\.\d+)?\s*(?:ms|[dhms])\s*)+)\b/i)?.[1];
  const offset=combined && Array.from(combined.matchAll(/(\d+(?:\.\d+)?)\s*(ms|[dhms])/gi))
    .reduce((n,[,v,u])=>n+Number(v)*({d:86400000,h:3600000,m:60000,s:1000,ms:1}[u.toLowerCase()] ?? 0),0);
  const reset = new Date(Number.isFinite(absoluteMs) ? absoluteMs
    : offset ? now+offset : relative ? now + Number(relative[1]) * scale : NaN);
  return {
    kind: quota ? 'quota_exhausted' : 'rate_limited',
    reason,
    resetAt: Number.isFinite(reset.getTime()) ? reset.toISOString() : undefined,
  };
}

export function detectRateLimit(text: string): string | null {
  return readEngineLimit(text)?.reason ?? null;
}

export function isCodexModelResumeNotice(text: string): boolean {
  return /^This session was recorded with model `[^`\r\n]+` but is resuming with `[^`\r\n]+`\.(?:\s+Consider switching back to `[^`\r\n]+` as it may affect Codex performance\.?)?$/i.test(text.trim());
}

export function isBenignCodexConfigWarning(text: string, fromStderr = true): boolean {
  const s = String(text ?? '');
  return (
    /Codex is ignoring \d+ unrecognized configuration setting/i.test(s) ||
    /Model metadata for .* not found/i.test(s) ||
    /Defaulting to fallback metadata/i.test(s) ||
    isCodexModelResumeNotice(s) ||
    /failed to refresh available models/i.test(s) ||
    /\bfailed to record rollout items\b/i.test(s) ||
    /codex_core::util:\s*Custom tool call output is missing/i.test(s) ||
    (fromStderr && /\bcodex_core::tools::router:/i.test(s))
  );
}

/** Explicitly-named alias for callers that treat these messages as non-fatal notices. */
export function isBenignCodexNotice(text: string): boolean {
  return isBenignCodexConfigWarning(text);
}
