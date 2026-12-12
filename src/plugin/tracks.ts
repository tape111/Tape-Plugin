import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { render, styles, type Board, type Phase } from './board';
import type { Plan, ReviewResult } from '../core/host-review';
import type { ScheduledTaskStateUpdate } from '../core/parallel-scheduler';

export function trackView(plan: Plan) {
  const runId = randomUUID();
  const dir = join(tmpdir(), 'tape-tracks-'+runId);
  mkdirSync(dir, { mode:0o700 });
  const path = join(dir, 'tracks.html');
  const start = Date.now();
  const started = new Map<Phase,number>();
  const board:Board = { runId, mode: plan.mode, updated:start, elapsed:0, end:'running',
    proposals:0, conflicts:0, rejected:0, lanes:plan.workers.map(w=>({
      agent:w.agent, phases:Array.from({length:plan.mode==='discussion'?2:1},()=>({status:'waiting',ms:0})),
    })) };
  function save(name:string, body:string) {
    const file = join(dir,name);
    writeFileSync(file+'.tmp', body, {mode:0o600});
    renameSync(file+'.tmp',file);
  }
  let warning = false;
  function paint() {
    board.updated = Date.now();
    board.elapsed = board.updated - start;
    for (const [phase, at] of started) phase.ms = board.updated - at;
    try {
      save('status.json', JSON.stringify(board));
      save('tracks.html', `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
      ${board.end==='running'?'<meta http-equiv="refresh" content="2">':''}<title>Tape · 协作轨道</title>
      <style>${styles}main{margin-top:5vh}</style><main>${render(board)}</main></html>`);
    } catch { if (!warning) console.error('Track output unavailable. Review continues.'); warning=true; }
  }
  paint();
  const ticker=setInterval(paint,2000);
  ticker.unref();
  const get=(id:string)=>{const [round,index]=id.split('.').map(Number);return board.lanes[index-1]?.phases[round-1];};
  return {
    path, runId,
    update(event:ScheduledTaskStateUpdate) {
      const phase=get(event.taskId);
      if(!phase)return;
      phase.status=event.status;
      if(event.status==='running')started.set(phase,Date.now());
      else if(started.has(phase)){phase.ms=Date.now()-started.get(phase)!;started.delete(phase);}
      paint();
    },
    finish(end:Exclude<Board['end'],'running'>, results:ReviewResult[], proposals=0, conflicts=0, rejected=0) {
      clearInterval(ticker);
      board.end=end;board.proposals=proposals;board.conflicts=conflicts;board.rejected=rejected;
      for(const r of results){
        const phase=get(r.id);
        if(phase){phase.status=r.status;phase.evidence=r.outcome;phase.ms=r.durationMs??phase.ms;}
      }
      for(const {phases} of board.lanes)for(const p of phases){
        if(p.status==='waiting')p.status='skipped';
        if(p.status==='running'||p.status==='queued')p.status=end==='failed'?'failed':'canceled';
      }
      paint();
      return board;
    },
  };
}
