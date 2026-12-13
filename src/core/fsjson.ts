import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { dirname } from 'node:path';

export function nowIso(): string {
  return new Date().toISOString();
}

export function todayKey(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function newId(prefix: string): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
  return `${prefix}-${stamp}-${randomBytes(3).toString('hex')}`;
}

export function digest(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? null);
  return 'sha256:' + createHash('sha256').update(text).digest('hex').slice(0, 16);
}

export function ensureDir(dir: string): string {
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function appendJsonlSync(file: string, obj: unknown): void {
  ensureDir(dirname(file));
  appendFileSync(file, JSON.stringify(obj) + '\n', 'utf8');
}

export function writeJsonAtomic(file: string, value: unknown): void {
  ensureDir(dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.${randomBytes(2).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
    replaceTempFile(tmp, file);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Keep the original write or replacement error.
    }
    throw error;
  }
}

/** Retry only the rename. Reopening or truncating a published file could expose a partial snapshot. */
export function replaceTempFile(tmp: string, file: string): void {
  const retryDelays = [20, 40, 80, 120, 180, 240, 320];
  let waitBuffer: Int32Array | undefined;
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(tmp, file);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const delay = retryDelays[attempt];
      if (process.platform !== 'win32' || delay === undefined || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) {
        throw error;
      }
      // A reader that omits FILE_SHARE_DELETE can briefly block replacement on Windows.
      waitBuffer ??= new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
      Atomics.wait(waitBuffer, 0, 0, delay);
    }
  }
}

export function readJson<T>(file: string, fallback: T): T {
  try {
    if (!existsSync(file)) return fallback;
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

export function truncateText(text: unknown, max = 8000): { text: string; truncated: boolean } {
  const s = typeof text === 'string' ? text : JSON.stringify(text ?? null);
  if (s.length <= max) return { text: s, truncated: false };
  return { text: s.slice(0, max), truncated: true };
}
