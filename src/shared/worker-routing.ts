import { AGENT_CATALOG, AGENT_IDS } from './agents';
import type { LeadWorkerRouting, ReasoningEffort } from './types';

const efforts: readonly ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Omitted fields keep their value. Empty fields restore the engine default. */
export function mergeWorkerRouting(current: LeadWorkerRouting | undefined, patch: LeadWorkerRouting): LeadWorkerRouting {
  const next: LeadWorkerRouting = {};
  for (const id of AGENT_IDS) {
    const model = patch?.[id]?.model ?? current?.[id]?.model;
    const effort = patch?.[id]?.effort ?? current?.[id]?.effort;
    const route: NonNullable<LeadWorkerRouting[typeof id]> = {};
    if (typeof model === 'string' && model.trim() && model.length <= 512 && !/[\r\n\0]/.test(model)) {
      route.model = model.trim();
    }
    const capability = AGENT_CATALOG[id].effort;
    if (capability && effort && efforts.includes(effort) && (effort !== 'max' || capability === 'anti')) {
      route.effort = effort;
    }
    if (route.model || route.effort) next[id] = route;
  }
  return next;
}
