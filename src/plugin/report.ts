import { randomUUID } from 'node:crypto';
import type { AgentId } from '../shared/agents';
import type { Plan, ReviewResult } from '../core/host-review';
import type { Board } from './board';

export function preflight(plan:Plan, available:AgentId[]) {
  const runnable:boolean[]=[];
  const members = plan.workers.map(({agent,model,dependsOn,effort},i)=>{
    const detected=available.includes(agent);
    runnable[i]=detected && (dependsOn??[]).every(n=>runnable[n-1]);
    return {member:i+1,agent,model,effort,detected,dependsOn,runnable:runnable[i]};
  });
  const ready = runnable.filter(Boolean).length;
  const discussion = plan.mode==='discussion';
  const canStart = ready >= (discussion ? 2 : 1);
  return {
    mode:plan.mode, members, canStart, ticket:canStart?randomUUID():undefined, maxCalls:canStart ? ready * (discussion?2:1) : 0,
    missing:[...new Set(members.filter(m=>!m.detected).map(m=>m.agent))],
    sharesExcerpts:discussion || members.some(m=>m.dependsOn?.length), proposalFiles:plan.proposalFiles, timeoutSeconds:plan.timeoutSeconds??600,
    clientDetectionOnly:true, readOnly:true,
  };
}

export function summarize(plan:Plan, results:ReviewResult[], stop?:'timeout'|'canceled') {
  const expected=plan.workers.length*(plan.mode==='discussion'?2:1);
  const completed=results.filter(r=>r.status==='completed');
  const failed=results.filter(r=>r.status!=='completed');
  const status:Exclude<Board['end'],'running'>=stop??(completed.length===expected?'completed':completed.length?'partial':'failed');
  return { status, expected, completed:completed.length, missing:expected-results.length,
    verifiedReads:completed.filter(r=>r.outcome==='verified').length,
    reported:completed.filter(r=>r.outcome==='reported').length,
    attention:failed.map(r=>({id:r.id,agent:r.agent,status:r.skippedDependency?'skipped':r.status,kind:r.failureKind,reason:r.error||r.outcome||'No result'})),
    truncated:results.filter(r=>r.truncated).map(r=>r.id),
    reportedTokens:results.reduce((n,r)=>n+(r.usage?.totalTokens??0),0),
    usageReceipts:results.filter(r=>r.usage?.totalTokens!==undefined).length,
  };
}
