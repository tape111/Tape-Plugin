import { randomUUID } from 'node:crypto';
import type { AgentId } from '../shared/agents';
import type { Plan, ReviewResult } from '../core/host-review';
import type { Board } from './board';
import type { collectProposals } from './proposals';

export function preflight(plan:Plan, available:AgentId[]) {
  const runnable:boolean[]=[];
  const members = plan.workers.map(({agent,model,dependsOn,effort,proposalFiles},i)=>{
    const detected=available.includes(agent);
    runnable[i]=detected && (dependsOn??[]).every(n=>runnable[n-1]);
    return {member:i+1,agent,model,effort,detected,dependsOn,runnable:runnable[i],proposalFiles:proposalFiles??plan.proposalFiles??[]};
  });
  const ready = runnable.filter(Boolean).length;
  const discussion = plan.mode==='discussion';
  const meeting = plan.mode==='meeting';
  const canStart = meeting ? ready===members.length : ready >= (discussion ? 2 : 1);
  const ticket=canStart?randomUUID():undefined;
  return {
    mode:plan.mode, members, canStart, ticket, maxCalls:canStart ? ready * (discussion?2:1) : 0,
    panel:ticket ? {name:'tape_panel',arguments:{runId:ticket}} : undefined,
    missing:[...new Set(members.filter(m=>!m.detected).map(m=>m.agent))],
    sharesExcerpts:discussion || (meeting && members.length>1) || members.some(m=>m.dependsOn?.length), proposalFiles:plan.proposalFiles, timeoutSeconds:plan.timeoutSeconds??600,
    ...(meeting ? {rounds:1, speakingOrder:members.map(m=>m.member), minutesBy:'host'} : {}),
    clientDetectionOnly:true, readOnly:true,
  };
}

export function summarize(plan:Plan, results:ReviewResult[], stop?:'timeout'|'canceled', proposals?:ReturnType<typeof collectProposals>) {
  const expected=plan.workers.length*(plan.mode==='discussion'?2:1);
  const completed=results.filter(r=>r.status==='completed');
  const failed=results.filter(r=>r.status!=='completed');
  // Successful engine replies can still leave an unusable batch. Keep the
  // original worker failures alongside the separate reasons approval is blocked.
  const issues:Array<{id:string;agent:AgentId;status:'rejected'|'held'|'conflict';reason:string}>=[];
  if(proposals) {
    const conflicts=new Set(proposals.changes.filter(c=>c.state==='conflict').flatMap(c=>c.sources));
    for(const {id,agent} of results){
      const rejected=proposals.rejected.find(r=>r.source===id);
      if(rejected)issues.push({id,agent,status:'rejected',reason:rejected.reason});
      if(proposals.held.some(h=>h.source===id))issues.push({id,agent,status:'held',reason:'轮次未完成，草稿暂存待复核。'});
      if(conflicts.has(id))issues.push({id,agent,status:'conflict',reason:'同一文件存在不同建议，需核对后再审批。'});
    }
  }
  const status:Exclude<Board['end'],'running'>=stop??(completed.length===expected&&!issues.length?'completed':completed.length?'partial':'failed');
  const first=results.filter(r=>r.round===1);
  const eligible=first.filter(r=>r.status==='completed' && r.text?.trim()).length;
  const council=plan.mode==='discussion' && first.length===plan.workers.length ? {
    eligible, total:first.length, minimum:2,
    skipped:stop?[]:first.flatMap(r=>eligible<2 || r.status!=='completed' || !r.text?.trim()
      ? [{id:r.id.replace(/^1\./,'2.'), firstRoundId:r.id, agent:r.agent,
          reasonCode:eligible<2?'peer_minimum':'first_round_incomplete'}] : []),
  }:undefined;
  return { status, expected, completed:completed.length, missing:expected-results.length,
    verifiedReads:completed.filter(r=>r.outcome==='verified').length,
    reported:completed.filter(r=>r.outcome==='reported').length,
    council,
    attention:[...failed.map(r=>({id:r.id,agent:r.agent,status:r.skippedDependency?'skipped':r.status,kind:r.failureKind,
      declaredOutcome:r.declaredOutcome,reasonCode:r.reasonCode,missingRequirement:r.missingRequirement,
      reason:r.error||r.outcome||'No result'})),...issues],
    truncated:results.filter(r=>r.truncated).map(r=>r.id),
    reportedTokens:results.reduce((n,r)=>n+(r.usage?.totalTokens??0),0),
    usageReceipts:results.filter(r=>r.usage?.totalTokens!==undefined).length,
  };
}
