// Original Tape Council labels and receipt timing. No desktop-only actions.
import type { CouncilEntry } from '../../shared/types';
export const STANCE_META: Record<CouncilEntry['stance'], { label: string; tone: string }> = {
  propose: { label: '提案', tone: 'propose' },
  approve: { label: '赞成', tone: 'approve' },
  amend: { label: '修订', tone: 'amend' },
  object: { label: '反对', tone: 'object' },
};
export const PHASE_LABEL: Record<CouncilEntry['phase'], string> = {
  propose: '独立提案',
  critique: '交叉质询',
};
export function formatDuration(ms?: number): string {
  if (ms === undefined || ms <= 0) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}
