// From Tape WorkbenchPane. Exported here without the Electron workbench.
import type { LeadSubtask } from '../../shared/types';
import { useUiCopy } from '../utils/locale';
export function MiniReel({ status }: { status: LeadSubtask['status'] }) {
  const ui = useUiCopy();
  const spinning = status === 'running';
  const done = status === 'completed';
  const failed = status === 'failed' || status === 'rate_limited';
  return <span className={`wb-mini-reel status-${status}${spinning ? ' is-spinning' : ''}${done ? ' is-complete' : ''}${failed ? ' is-failed' : ''}`}
    aria-hidden="true" title={spinning ? ui("磁带录制中") : status === 'queued' ? ui("等待前置") : undefined}
    style={{ display: 'inline-flex', alignItems: 'center', gap: 3, flex: 'none', color: spinning ? 'var(--accent-primary)' : 'var(--text-muted)' }}>
    <svg viewBox="0 0 30 18" width="28" height="17" role="presentation" focusable="false" style={{ display: 'block' }}>
      <rect x="0.8" y="1.2" width="28.4" height="15.6" rx="3.4" fill="none"
        stroke="currentColor" strokeWidth="1" opacity=".55" />
      <g className={`wb-reel-wheel wb-reel-wheel--left${spinning ? ' is-spinning' : ''}`}
        style={{ transformOrigin: '9px 9px' }}>
        <circle cx="9" cy="9" r="3.5" fill="none" stroke="currentColor" strokeWidth="1" opacity=".8" />
        <path d="M9 5.9V12.1 M6.9 7.1L11.1 10.9 M11.1 7.1L6.9 10.9"
          stroke="currentColor" strokeWidth=".55" strokeLinecap="round" opacity=".85" />
        <circle cx="9" cy="9" r="1" fill="currentColor" opacity=".85" />
      </g>
      <g className={`wb-reel-wheel wb-reel-wheel--right${spinning ? ' is-spinning' : ''}`}
        style={{ transformOrigin: '21px 9px' }}>
        <circle cx="21" cy="9" r="3.5" fill="none" stroke="currentColor" strokeWidth="1" opacity=".8" />
        <path d="M21 5.9V12.1 M18.9 7.1L23.1 10.9 M23.1 7.1L18.9 10.9"
          stroke="currentColor" strokeWidth=".55" strokeLinecap="round" opacity=".85" />
        <circle cx="21" cy="9" r="1" fill="currentColor" opacity=".85" />
      </g>
      <path d="M12.5 9h5" stroke="currentColor" strokeWidth=".8" opacity=".55" />
    </svg>
    {status === 'queued' && <span className="wb-mini-reel-wait"
      style={{ color: 'var(--text-muted)', fontSize: 8.5, lineHeight: 1, whiteSpace: 'nowrap' }}>{ui("等待")}</span>}
    {done && <span className="wb-mini-reel-dot is-complete"
      style={{ width: 5, height: 5, borderRadius: '50%', background: '#3fb950', boxShadow: '0 0 5px rgba(63,185,80,.45)' }} />}
    {failed && <span className="wb-mini-reel-dot is-failed"
      style={{ width: 5, height: 5, borderRadius: '50%', background: 'var(--danger)', boxShadow: '0 0 5px color-mix(in srgb, var(--danger) 45%, transparent)' }} />}
  </span>;
}

export function TrackProgressLine({ running }: { running: boolean }) {
  if (!running) return null;
  return <span className="wb-tape-progress" aria-hidden="true"
    style={{ position: 'absolute', inset: '0 0 auto', height: 1, overflow: 'hidden', pointerEvents: 'none' }}>
    <span className="wb-tape-progress-bar" style={{ display: 'block', width: '38%', height: '100%',
      background: 'linear-gradient(90deg, transparent, var(--accent-primary), transparent)',
      animation: 'tape-flow 2.4s cubic-bezier(0.4, 0, 0.2, 1) infinite' }} />
  </span>;
}
