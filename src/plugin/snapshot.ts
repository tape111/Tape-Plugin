import { isAgentId } from '../shared/agents';
import { names, type Board, type Phase } from './board';
import { reasonLabels } from '../shared/review-reason';

export const idPattern = '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
export const validId = (id:unknown):id is string => typeof id==='string' && new RegExp(idPattern).test(id);

function num(n:number) {
  if (!Number.isSafeInteger(n) || n<0 || n>8.64e15) throw Error('Invalid counter');
  return n;
}
function one<T extends string>(s:T, items:string[]):T {
  if(typeof s!=='string' || !items.includes(s)) throw Error('Invalid status');
  return s;
}
// Whitelist every field on both sides of the UI bridge. Never pass file contents or model text through.
export function snapshot(data:unknown):Board {
  const b=data as Board;
  if(!b || !validId(b.runId) || !Array.isArray(b.lanes) || !b.lanes.length || b.lanes.length>5) throw Error('Invalid tracks');
  const mode=one(b.mode,['lead','discussion','meeting']);
  const lanes=b.lanes.map((l,i)=>{
    if(!isAgentId(l.agent) || !Array.isArray(l.phases) || l.phases.length!==(mode==='discussion'?2:1)) throw Error('Invalid lane');
    if(l.dependsOn!==undefined && (mode!=='lead' || !Array.isArray(l.dependsOn) ||
        l.dependsOn.length>i || l.dependsOn.some(n=>num(n)<1 || n>i)))throw Error('Invalid dependencies');
    return {agent:l.agent,dependsOn:l.dependsOn?.slice(),changes:l.changes===undefined?undefined:num(l.changes),
      submission:l.submission===undefined?undefined:one(l.submission,['native','fallback']),
      held:l.held===undefined?undefined:num(l.held),conflicts:l.conflicts===undefined?undefined:num(l.conflicts),
      rejected:l.rejected===undefined?undefined:num(l.rejected),phases:l.phases.map((p:Phase)=>({
      status:one(p.status,Object.keys(names)),ms:num(p.ms),
      reasonCode:p.reasonCode===undefined?undefined:one(p.reasonCode,Object.keys(reasonLabels)),
      declaredOutcome:p.declaredOutcome===undefined?undefined:one(p.declaredOutcome,['PARTIAL','BLOCKED']),
      stance:p.stance===undefined?undefined:one(p.stance,['approve','amend','object']),
      tokens:p.tokens===undefined?undefined:num(p.tokens),reads:p.reads===undefined?undefined:num(p.reads),
      tools:p.tools===undefined?undefined:num(p.tools),errors:p.errors===undefined?undefined:num(p.errors),
      evidence:p.evidence===undefined?undefined:one(p.evidence,['verified','reported','blocked','partial']),
    }))};
  });
  return {runId:b.runId,mode,lanes,updated:num(b.updated),elapsed:num(b.elapsed),
    end:one(b.end,['running','completed','partial','failed','canceled','timeout']),
    proposals:num(b.proposals),conflicts:num(b.conflicts),rejected:num(b.rejected)};
}
