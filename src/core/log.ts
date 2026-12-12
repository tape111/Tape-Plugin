import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  openSync, closeSync, fstatSync, readSync,
  rmSync,
  statSync,
} from 'node:fs';
import { resolve } from 'node:path';

const REDACT_PATTERNS: Array<[RegExp, string]> = [
  [/\benc:v1:[A-Za-z0-9+\/=]+/g, 'enc:v1:***REDACTED***'],
  [/\b(sk-[A-Za-z0-9_-]{12,})\b/g, 'sk-***REDACTED***'],
  [/\b(AIza[A-Za-z0-9_-]{16,})\b/g, 'AIza***REDACTED***'],
  [/(Bearer\s+)[A-Za-z0-9._-]{16,}/gi, '$1***REDACTED***'],
  [/("(?:access_token|refresh_token|api_key|apiKey|token|password|secret)"\s*:\s*")([^"]+)(")/gi, '$1***REDACTED***$3'],
  [
    /((?:api[_-]?key|access[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token|token|password|secret)\s*[=:]\s*)("[^"]*"?|'[^']*'?|[^\s,;&"'}\]]+)/gi,
    '$1***REDACTED***',
  ],
];

export function redactText(input: string): string {
  let out = String(input ?? '');
  for (const [re, replacement] of REDACT_PATTERNS) {
    out = out.replace(re, replacement);
  }
  return out;
}

export type LogContext = {
  runId?: string;
  sessionId?: string;
  agent?: string;
  jobId?: string;
};

export type LoggerOptions = {
  logDir?: string;
  maxDays?: number;
  mirrorStderr?: boolean;
};

export interface Logger {
  info: (msg: string, ctx?: LogContext) => void;
  warn: (msg: string, ctx?: LogContext) => void;
  error: (msg: string, ctx?: LogContext) => void;
}

export function resolveLogsDir(dataDir: string): string {
  return resolve(dataDir, 'logs');
}

const DEFAULT_MAX_LOG_DAYS = 7;
const LOG_FILE_PATTERN = /^tape-(\d{4})-(\d{2})-(\d{2})\.log$/;

function localDateKey(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function parseLogFileDate(name: string): number | undefined {
  const match = LOG_FILE_PATTERN.exec(name);
  if (!match) return undefined;
  const time = Date.parse(`${match[1]}-${match[2]}-${match[3]}T00:00:00`);
  return Number.isFinite(time) ? time : undefined;
}

function normalizeMaxDays(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_MAX_LOG_DAYS;
  return Math.max(1, Math.trunc(value));
}

function cleanupOldLogs(logDir: string, maxDays: number): void {
  const names = readdirSync(logDir);
  const cutoff = new Date();
  cutoff.setHours(0, 0, 0, 0);
  cutoff.setDate(cutoff.getDate() - (maxDays - 1));
  const cutoffTime = cutoff.getTime();
  for (const name of names) {
    if (!name.startsWith('tape-') || !name.endsWith('.log')) continue;
    const date = parseLogFileDate(name);
    if (date !== undefined) {
      if (date < cutoffTime) rmSync(resolve(logDir, name), { force: true });
      continue;
    }
    try {
      if (statSync(resolve(logDir, name)).mtimeMs < cutoffTime) {
        rmSync(resolve(logDir, name), { force: true });
      }
    } catch {
      // Ignore unreadable entries; retention is best-effort.
    }
  }
}

function formatContext(ctx?: LogContext): string {
  if (!ctx) return '';
  const parts: string[] = [];
  const append = (key: string, value?: string) => {
    if (typeof value !== 'string' || value.length === 0) return;
    parts.push(`[${key}=${value.replace(/[\r\n]+/g, ' ')}]`);
  };
  append('run', ctx.runId);
  append('session', ctx.sessionId);
  append('agent', ctx.agent);
  append('job', ctx.jobId);
  return parts.length > 0 ? ` ${parts.join(' ')}` : '';
}

export function createLogger(prefix = 'agent-hub', options?: LoggerOptions): Logger {
  const logDirOption = options?.logDir;
  const logDir =
    typeof logDirOption === 'string' && logDirOption.length > 0
      ? resolve(logDirOption)
      : undefined;
  const maxDays = normalizeMaxDays(options?.maxDays);
  const mirrorStderr = options?.mirrorStderr !== false;
  let lastCleanupDay = '';

  const write = (level: string, msg: string, ctx?: LogContext) => {
    const now = new Date();
    const timestamp = now.toISOString();
    const day = localDateKey(now);
    const contextText = formatContext(ctx);
    const normalized = String(msg ?? '').replace(/\r\n?/g, '\n');
    const rawLines = normalized.split('\n');
    if (rawLines.length > 1 && rawLines[rawLines.length - 1] === '') rawLines.pop();
    const text =
      rawLines
        .map((line) => redactText(`[${timestamp}] [${prefix}]${contextText} [${level}] ${line}`))
        .join('\n') + '\n';

    if (mirrorStderr) {
      try {
        process.stderr.write(text);
      } catch {
        // Logging must never break the caller because stderr is unavailable.
      }
    }

    if (!logDir) return;
    try {
      mkdirSync(logDir, { recursive: true });
      if (lastCleanupDay !== day) {
        lastCleanupDay = day;
        try {
          cleanupOldLogs(logDir, maxDays);
        } catch {
          // Retention is best-effort; keep writing even when cleanup fails.
        }
      }
      appendFileSync(resolve(logDir, `tape-${day}.log`), text, 'utf8');
    } catch {
      // Disk logging degrades silently; the stderr mirror remains available.
    }
  };

  return {
    info: (msg, ctx) => write('INFO', msg, ctx),
    warn: (msg, ctx) => write('WARN', msg, ctx),
    error: (msg, ctx) => write('ERROR', msg, ctx),
  };
}

// Drop an incomplete first line rather than exporting the end of a credential without its label.
export function readLogTail(file: string, maxBytes: number): string {
  const fd = openSync(file, 'r');
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) return '';
    const start = Math.max(0, info.size - maxBytes);
    const data = Buffer.alloc(info.size - start);
    let total = 0;
    while (total < data.length) {
      const n = readSync(fd, data, total, data.length - total, start + total);
      if (!n) break;
      total += n;
    }
    const end = data.subarray(0, total);
    const newline = start ? end.indexOf(10) : -1;
    return start && newline < 0 ? '' : end.subarray(newline + 1).toString('utf8');
  } finally { closeSync(fd); }
}

export function readRecentLogLines(logDir: string, maxLines = 300): string[] {
  const limit = typeof maxLines === 'number' && Number.isFinite(maxLines)
    ? Math.max(0, Math.trunc(maxLines))
    : 300;
  if (!logDir || limit === 0) return [];

  let names: string[] = [];
  try {
    names = readdirSync(logDir).filter((name) => parseLogFileDate(name) !== undefined);
  } catch {
    return [];
  }

  names.sort((a, b) => {
    const aDate = parseLogFileDate(a) ?? 0;
    const bDate = parseLogFileDate(b) ?? 0;
    if (aDate !== bDate) return bDate - aDate;
    return b.localeCompare(a);
  });

  const collected: string[] = [];
  for (const name of names) {
    if (collected.length >= limit) break;
    let content = '';
    try {
      content = readLogTail(resolve(logDir, name), 512 * 1024);
    } catch {
      continue;
    }
    const lines = content.replace(/\r\n?/g, '\n').split('\n');
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    if (lines.length === 0) continue;
    const take = Math.min(limit - collected.length, lines.length);
    const tail = lines.slice(lines.length - take).map((line) => redactText(line));
    collected.unshift(...tail);
  }

  return collected.slice(-limit);
}
