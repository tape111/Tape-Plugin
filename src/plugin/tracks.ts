import { randomUUID } from 'node:crypto';
import { mkdirSync, unlinkSync, writeFileSync,readFileSync,realpathSync,lstatSync } from 'node:fs';
import { replaceTempFile } from '../core/fsjson';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { render, styles, councilNotice, type Board, type Phase } from './board';
import { sidebarPage } from './sidebar';
import { validId,snapshot } from './snapshot';
import { readDetails } from './details';
import { redactText } from '../core/log';
import type { collectProposals } from './proposals';
import type { Plan, ReviewResult } from '../core/host-review';
import type { ScheduledTaskStateUpdate } from '../core/parallel-scheduler';
import type {ReviewActivity} from '../core/host-requests';
import {liveReview} from './live-review';

function saveSnapshot(dir:string,name:string,body:string) {
  const temp=join(dir,randomUUID()+'.tmp');
  writeFileSync(temp,body,{mode:0o600,flag:'wx'});
  try { replaceTempFile(temp,join(dir,name)); }
  catch(error) {
    try { unlinkSync(temp); } catch { /* Preserve the original error. */ }
    throw error;
  }
}

// A separate host attestation, never the worker's own completion claim.
// Only the fixed temporary files of the specified run are touched.
export function recordHost(runId:string,report:{summary:string;checks?:string}) {
  if(!validId(runId)||!report||typeof report.summary!=='string'||!report.summary.trim()||report.summary.length>1800||
    Object.keys(report).some(k=>!['summary','checks'].includes(k))||
    (report.checks!==undefined&&(typeof report.checks!=='string'||report.checks.length>1000)))throw Error('Invalid host receipt');
  const dir=join(realpathSync.native(tmpdir()),'tape-tracks-'+runId);
  if(!lstatSync(dir).isDirectory()||realpathSync.native(dir)!==dir)throw Error('Invalid track directory');
  const read=(name:string)=>{
    const path=join(dir,name),stat=lstatSync(path);
    if(!stat.isFile()||stat.size>1536000||stat.nlink!==1||realpathSync.native(path)!==path)throw Error('Invalid track files');
    return JSON.parse(readFileSync(path,'utf8'));
  };
  const board=snapshot(read('status.json'));
  const details=readDetails(read('details.json'),board);
  if(board.runId!==runId||board.end==='running'||!details||details.host)throw Error('Expected a finished workbench with no host receipt');
  details.host={summary:redactText(report.summary),checks:redactText(report.checks??'')};
  const page=sidebarPage(board,false,details);
  writeFileSync(join(dir,'host.claimed'),'',{flag:'wx',mode:0o600});
  saveSnapshot(dir,'details.json',JSON.stringify(details));
  saveSnapshot(dir,'sidebar.html',page);
  return {runId,recorded:true,sidebar:pathToFileURL(join(dir,'sidebar.html')).href};
}

export function trackView(plan: Plan, runId: string = randomUUID(), detailed=false) {
  if(!validId(runId))throw Error('Invalid Tape ticket');
  const dir = join(tmpdir(), 'tape-tracks-'+runId);
  mkdirSync(dir, { mode:0o700 });
  const path = join(dir, 'tracks.html');
  const sidebar = pathToFileURL(join(dir, 'sidebar.html')).href;
  const start = Date.now();
  const live=detailed?liveReview(plan,runId,start):undefined;
  const started = new Map<Phase,number>();
  const board:Board = { runId, mode: plan.mode, updated:start, elapsed:0, end:'running',
    proposals:0, conflicts:0, rejected:0, lanes:plan.workers.map(w=>({
      agent:w.agent, dependsOn:w.dependsOn, phases:Array.from({length:plan.mode==='discussion'?2:1},()=>({status:'waiting',ms:0})),
    })) };
  const save=(name:string,body:string)=>saveSnapshot(dir,name,body);
  let warning = false;
  function paint(required=false) {
    board.updated = Date.now();
    board.elapsed = board.updated - start;
    for (const [phase, at] of started) phase.ms = board.updated - at;
    try {
      save('status.json', JSON.stringify(board));
      save('tracks.html', `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
      ${board.end==='running'?'<meta http-equiv="refresh" content="2">':''}<title>Tape · 协作轨道</title>
      <style>${styles}main{margin-top:5vh}</style><main>${render(board)}</main></html>`);
      if(live)save('details.json',JSON.stringify(live.details));
      save('sidebar.html', sidebarPage(board,false,live?.details));
    } catch (error) {
      if (required) throw error;
      const code=(error as NodeJS.ErrnoException).code;
      if (!warning || board.end!=='running') console.error('Track snapshot update failed ('+(code || 'render')+'). '+
        (board.end==='running'?'Review continues.':'Use the final board from the host receipt.'));
      warning=true;
    }
  }
  // A selected panel must exist before the first potentially billable call.
  // Later refresh failures never cause a second dispatch.
  paint(true);
  const ticker=setInterval(paint,2000);
  ticker.unref();
  const get=(id:string)=>{const [round,index]=id.split('.').map(Number);return board.lanes[index-1]?.phases[round-1];};
  function receipt(r:ReviewResult){
    const phase=get(r.id);
    if(!phase)return;
    live?.receipt(r);
    phase.status=r.skippedDependency?'skipped':r.status;
    phase.evidence=r.outcome;
    phase.declaredOutcome=r.declaredOutcome;
    phase.reasonCode=r.reasonCode;
    phase.ms=r.durationMs??phase.ms;
    phase.tokens=r.usage?.totalTokens;
    phase.stance=r.status==='completed'?r.stance:undefined;
    phase.reads=r.evidence?.workspaceReads.filter(x=>x.status==='completed').length;
    phase.tools=r.evidence?.toolCount;phase.errors=r.evidence?.errors;
  }
  return {
    path, runId, sidebar, receipt,
    activity(id:string,event:ReviewActivity) {
      if(!live||board.end!=='running')return;
      live.activity(id,event);
      const phase=get(id);
      if(phase&&event.kind==='usage'&&event.tokens!==undefined)phase.tokens=event.tokens;
      if(event.kind==='batch'||event.kind==='session')paint();
    },
    update(event:ScheduledTaskStateUpdate) {
      const phase=get(event.taskId);
      if(!phase)return;
      phase.status=event.queueReason?.startsWith('依赖跳过：')?'skipped':event.status;
      if(event.status==='running')started.set(phase,Date.now());
      else if(started.has(phase)){phase.ms=Date.now()-started.get(phase)!;started.delete(phase);}
      paint();
    },
    finish(end:Exclude<Board['end'],'running'>, results:ReviewResult[], review?: ReturnType<typeof collectProposals>) {
      clearInterval(ticker);
      board.end=end;
      board.lanes.forEach((lane,i)=>{
        const source=lane.phases.length+'.'+(i+1);
        lane.changes=review?.changes.filter(c=>c.sources.includes(source)).length;
        lane.conflicts=review?.changes.filter(c=>c.state==='conflict'&&c.sources.includes(source)).length;
        lane.held=review?.held?.find(h=>h.source===source)?.changes.length;
        lane.rejected=review?.rejected.filter(r=>r.source===source).length;
        lane.submission=review?.nativeSources?.includes(source)?'native':review?.fallbackSources?.includes(source)?'fallback':undefined;
      });
      board.proposals=review?.changes.length ?? 0;
      board.conflicts=review?.changes.filter(c=>c.state==='conflict').length ?? 0;
      board.rejected=review?.rejected.length ?? 0;
      results.forEach(receipt);
      live?.finish(review,end);
      for(const {phases} of board.lanes)for(const p of phases){
        if(p.status==='waiting')p.status='skipped';
        if(p.status==='running'||p.status==='queued')p.status=end==='failed'?'failed':'canceled';
      }
      if(board.mode==='discussion' && end!=='timeout' && end!=='canceled'){
        const quorum=board.lanes.filter(l=>l.phases[0].status==='completed').length>=2;
        const notice=councilNotice(board);
        board.lanes.forEach(({phases},i)=>{
          if(phases[1].status!=='skipped')return;
          phases[1].reasonCode=quorum?'first_round_incomplete':'peer_minimum';
          const row=live?.details.entries['2.'+(i+1)];
          if(row)row.error=quorum?'该成员首轮未完成，未进入交叉质询。':notice;
        });
      }
      paint();
      return board;
    },
  };
}
