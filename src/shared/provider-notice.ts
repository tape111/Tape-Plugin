import type { LeadSubtask } from './types';

// Only a standalone machine banner. An explanation or quoted log is still prose.
export function providerFailure(text: string | undefined): string | undefined {
  if (!text || text.length > 1024) return;
  const banner = text.trim();
  if (/^⚠\uFE0F?\s+FAILED_PRECONDITION \(code 400\): User location is not supported for the API use\.?$/i.test(banner)) {
    return '服务商不支持当前地区的 API 请求。';
  }
  if (/^⚠\uFE0F?\s+(?:FAILED_PRECONDITION|PERMISSION_DENIED|INVALID_ARGUMENT|UNAUTHENTICATED|UNAVAILABLE|INTERNAL|NOT_FOUND) \(code [45]\d\d\): [^\r\n]+$/.test(banner)) return banner;
}

// Older Tape sessions may have recorded end_turn as success. Never rewrite history.
export function displayedWorker(worker: LeadSubtask): LeadSubtask {
  if (worker.status !== 'completed') return worker;
  const error = providerFailure(worker.text);
  return error ? { ...worker, status:'failed', outcome:'blocked', error } : worker;
}
