import type { ScheduledTaskKind } from './types';

const MAX_SCAN_MINUTES = 366 * 24 * 60;
const pad = (value: number) => String(value).padStart(2, '0');

interface CronFieldMatch {
  values: Set<number>;
  wildcard: boolean;
}

interface ParsedCron {
  minute: CronFieldMatch;
  hour: CronFieldMatch;
  dayOfMonth: CronFieldMatch;
  month: CronFieldMatch;
  dayOfWeek: CronFieldMatch;
}

function parseCronField(text: string, min: number, max: number): CronFieldMatch | undefined {
  const values = new Set<number>();
  for (const part of text.split(',')) {
    const match = /^(\*|\d+|\d+-\d+)(?:\/(\d+))?$/.exec(part);
    if (!match) return undefined;
    const [, base, stepText] = match;
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step <= 0) return undefined;
    const [start, end = start] = base === '*' ? [min, max] : base.split('-').map(Number);
    if (start < min || end > max || start > end) return undefined;
    for (let value = start; value <= end; value += step) {
      values.add(max === 7 && value === 7 ? 0 : value);
    }
  }
  return { values, wildcard: text === '*' };
}

function parseCronExpression(expr: string): ParsedCron | undefined {
  const fields = String(expr ?? '').trim().split(/\s+/);
  if (fields.length !== 5) return undefined;
  const minute = parseCronField(fields[0], 0, 59);
  const hour = parseCronField(fields[1], 0, 23);
  const dayOfMonth = parseCronField(fields[2], 1, 31);
  const month = parseCronField(fields[3], 1, 12);
  const dayOfWeek = parseCronField(fields[4], 0, 7);
  if (minute && hour && dayOfMonth && month && dayOfWeek) return { minute, hour, dayOfMonth, month, dayOfWeek };
}

function matchesParsedCron(parsed: ParsedCron, date: Date): boolean {
  if (!parsed.minute.values.has(date.getMinutes())) return false;
  if (!parsed.hour.values.has(date.getHours())) return false;
  if (!parsed.month.values.has(date.getMonth() + 1)) return false;
  const dayOfMonthMatches = parsed.dayOfMonth.values.has(date.getDate());
  const dayOfWeekMatches = parsed.dayOfWeek.values.has(date.getDay());
  if (parsed.dayOfMonth.wildcard && parsed.dayOfWeek.wildcard) return true;
  if (parsed.dayOfMonth.wildcard) return dayOfWeekMatches;
  if (parsed.dayOfWeek.wildcard) return dayOfMonthMatches;
  return dayOfMonthMatches || dayOfWeekMatches;
}

export function matchesCron(expr: string, date: Date): boolean {
  const parsed = parseCronExpression(expr);
  return !!parsed && date instanceof Date && Number.isFinite(date.getTime()) && matchesParsedCron(parsed, date);
}

export function isValidCronExpression(expr: string): boolean {
  return parseCronExpression(expr) !== undefined;
}

export function computeNextCronRun(expr: string, fromDate: Date = new Date()): string | undefined {
  const parsed = parseCronExpression(expr);
  if (!parsed) return undefined;
  const base = fromDate instanceof Date ? fromDate : new Date(fromDate);
  if (!Number.isFinite(base.getTime())) return undefined;
  const cursor = new Date(base.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);
  for (let scanned = 0; scanned < MAX_SCAN_MINUTES; scanned += 1) {
    if (matchesParsedCron(parsed, cursor)) return cursor.toISOString();
    cursor.setMinutes(cursor.getMinutes() + 1);
  }
}

export type CalendarRepeat =
  | { mode: 'daily'; time: string }
  | { mode: 'weekly'; time: string; weekdays: number[] }
  | { mode: 'monthly'; time: string; day: number };

export function decodeCalendarCron(cron: string): CalendarRepeat | undefined {
  const parsed = parseCronExpression(cron);
  if (!parsed || !parsed.month.wildcard || parsed.hour.values.size !== 1 || parsed.minute.values.size !== 1) return undefined;
  const [hour] = parsed.hour.values;
  const [minute] = parsed.minute.values;
  const time = `${pad(hour)}:${pad(minute)}`;
  const { dayOfMonth, dayOfWeek } = parsed;
  if (dayOfMonth.wildcard && dayOfWeek.wildcard) return { mode: 'daily', time };
  if (dayOfMonth.wildcard) return { mode: 'weekly', time, weekdays: [...dayOfWeek.values].sort((left, right) => left - right) };
  if (dayOfWeek.wildcard && dayOfMonth.values.size === 1) return { mode: 'monthly', time, day: [...dayOfMonth.values][0] };
}

export function encodeCalendarCron(repeat: CalendarRepeat): string | undefined {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(repeat.time)) return undefined;
  const [hour, minute] = repeat.time.split(':').map(Number);
  const clock = `${minute} ${hour}`;
  if (repeat.mode === 'daily') return `${clock} * * *`;
  if (repeat.mode === 'weekly') {
    const days = [...new Set(repeat.weekdays)].sort((left, right) => left - right);
    if (days.length && days.every((day) => Number.isInteger(day) && day >= 0 && day <= 6)) return `${clock} * * ${days.join(',')}`;
  } else if (Number.isInteger(repeat.day) && repeat.day >= 1 && repeat.day <= 31) {
    return `${clock} ${repeat.day} * *`;
  }
}

export interface ScheduleTimingDraft {
  kind: ScheduledTaskKind;
  cron: string;
  intervalMinutes: string;
  runAt: string;
}

type ScheduleTiming =
  | { kind: 'cron'; cron: string; intervalMinutes?: never; runAt?: never }
  | { kind: 'interval'; intervalMinutes: number; cron?: never; runAt?: never }
  | { kind: 'once'; runAt: string; cron?: never; intervalMinutes?: never };

export function readScheduleTiming(draft: ScheduleTimingDraft, originalRunAt?: string): ScheduleTiming | undefined {
  if (draft.kind === 'cron') return draft.cron.trim() ? { kind: 'cron', cron: draft.cron } : undefined;
  if (draft.kind === 'interval') {
    const minutes = Math.trunc(Number(draft.intervalMinutes));
    if (Number.isSafeInteger(minutes) && minutes >= 1 && minutes * 60_000 < 8.63e15) return { kind: 'interval', intervalMinutes: minutes };
    return undefined;
  }
  const time = Date.parse(draft.runAt);
  if (!draft.runAt || !Number.isFinite(time)) return undefined;
  const original = new Date(originalRunAt ?? '');
  if (Number.isFinite(original.getTime())) {
    const local = `${original.getFullYear()}-${pad(original.getMonth() + 1)}-${pad(original.getDate())}T${pad(original.getHours())}:${pad(original.getMinutes())}`;
    if (draft.runAt === local) return { kind: 'once', runAt: original.toISOString() };
  }
  return { kind: 'once', runAt: new Date(time).toISOString() };
}

export function previewSchedule(timing: ScheduleTiming | undefined, fromDate: Date): string | undefined {
  if (!timing) return undefined;
  if (timing.kind === 'cron') return computeNextCronRun(timing.cron, fromDate);
  if (timing.kind === 'once') return timing.runAt;
  const next = new Date(fromDate.getTime() + timing.intervalMinutes * 60_000);
  return Number.isFinite(next.getTime()) ? next.toISOString() : undefined;
}
