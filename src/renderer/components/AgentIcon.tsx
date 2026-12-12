import { AGENT_CATALOG, agentValues } from '../../shared/agents';
import React from 'react';
import type { AgentId } from '../../shared/types';

export interface AgentIconProps {
  agent: AgentId;
  size?: number;
  animated?: boolean;
  className?: string;
}

export const AGENT_META = agentValues((agent) => ({
  ...AGENT_CATALOG[agent], colorVar: 'var(--' + agent + ', var(--tape-brand))',
}));

/**
 * Engine glyph. The individual paths carry semantic class names so the global
 * stylesheet can animate parts independently (star core, codex cursor, DSH waves)
 * without rotating the whole icon.
 */
export const AgentIcon: React.FC<AgentIconProps> = ({
  agent,
  size = 15,
  animated = false,
  className,
}) => {
  const rootClassName = `agent-icon agent-icon--${agent}${animated ? ' is-animated' : ''}${
    className ? ' ' + className : ''
  }`;

  if (agent === 'anti') {
    // Minimal orbital spark mark
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 20 20"
        fill="none"
        className={rootClassName}
        aria-hidden="true"
      >
        <path
          className="agent-icon-star"
          d="M10 2.2L12.1 7.9L17.8 10L12.1 12.1L10 17.8L7.9 12.1L2.2 10L7.9 7.9L10 2.2Z"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinejoin="round"
        />
        <circle className="agent-icon-core" cx="10" cy="10" r="1.6" fill="currentColor" />
        <path className="agent-icon-ground" d="M5 19h10" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      </svg>
    );
  }
  if (agent === 'codex') {
    // Minimal hexagonal terminal mark
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 20 20"
        fill="none"
        className={rootClassName}
        aria-hidden="true"
      >
        <path
          className="agent-icon-hex"
          d="M10 2.2L16.8 6.1V13.9L10 17.8L3.2 13.9V6.1L10 2.2Z"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinejoin="round"
        />
        <path
          className="agent-icon-chevron"
          d="M7.5 8.2L9.7 10L7.5 11.8"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          className="agent-icon-cursor"
          d="M11 11.8H13"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  if (agent === 'opencode') {
    return (
      <svg width={size} height={size} viewBox="0 0 20 20" fill="none" className={rootClassName} aria-hidden="true">
        <path d="M12.5 3.3H5a1.7 1.7 0 0 0-1.7 1.7v10A1.7 1.7 0 0 0 5 16.7h10a1.7 1.7 0 0 0 1.7-1.7V7.5"
          stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" />
        <path className="agent-icon-code-corner" d="M15.2 3.3h1.5v1.5" stroke="currentColor" strokeWidth="1.55"
          strokeLinecap="round" strokeLinejoin="round" />
        <path className="agent-icon-code-line" d="M7.1 12.6h5.8" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
      </svg>
    );
  }
  if (agent === 'claude') {
    return (
      <svg width={size} height={size} viewBox="0 0 20 20" fill="none" className={rootClassName} aria-hidden="true">
        <g className="agent-icon-sun-rays" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round">
          <path d="M10 2.6v4.2m0 6.4v4.2M2.6 10h4.2m6.4 0h4.2M4.8 4.8l2.9 2.9m4.6 4.6 2.9 2.9M4.8 15.2l2.9-2.9m4.6-4.6 2.9-2.9" />
        </g>
        <circle className="agent-icon-sun-core" cx="10" cy="10" r="1.45" fill="currentColor" />
      </svg>
    );
  }
  // Minimal layered prism/wave mark for DeepSeek Harness
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      className={rootClassName}
      aria-hidden="true"
    >
      <path
        className="agent-icon-wave agent-icon-wave-1"
        d="M3.2 7.4L10 3.5L16.8 7.4L10 11.3L3.2 7.4Z"
        stroke="currentColor"
        strokeWidth="1.55"
        strokeLinejoin="round"
      />
      <path
        className="agent-icon-wave agent-icon-wave-2"
        d="M3.2 11.4L10 15.3L16.8 11.4"
        stroke="currentColor"
        strokeWidth="1.55"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        className="agent-icon-wave agent-icon-wave-3"
        d="M5.4 14.2L10 16.8L14.6 14.2"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
        opacity="0.65"
      />
    </svg>
  );
};

export default AgentIcon;
