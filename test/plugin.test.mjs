import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, linkSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash,randomUUID } from 'node:crypto';
import { hostRequests, WorkspaceToolHost, sealBatch, openBatch, selectionForm, parseDshJsonEvent, collectProposals, parseHostPlan, runHostPlan, trackView, preflight, summarize } from '../build/test-core.mjs';

import {snapshot,councilNotice} from '../build/test-core.mjs';
const root=resolve(import.meta.dirname,'..');
const entry=join(root,'plugins/tape/skills/tape-review/scripts/review.mjs');
const server=join(dirname(entry),'tracks.mjs');
const plan={mode:'lead',prompt:'read the project',workers:[{agent:'anti'},{agent:'codex'}]};
function fixture(t){
  const cwd=mkdtempSync(join(tmpdir(),'tape-fixture-'));
  t.after(()=>rmSync(cwd,{recursive:true,force:true,maxRetries:3}));
  const data=join(cwd,'runtime');mkdirSync(data);
  writeFileSync(join(cwd,'a.ts'),'const foo = 1;\r\nconst bar = 2;\r\n');
  return {cwd,data};
}
function suggest(id,after,path='a.ts',before='foo = 1'){
  return {id,round:1,agent:'codex',status:'completed',text:'Change proposal\n```tape-suggestion\n'+
    JSON.stringify([{path,before,after}])+'\n```'};
}
function rpc(messages, env=process.env) {
  const result=spawnSync(process.execPath,[server],{input:messages.map((m,i)=>JSON.stringify({jsonrpc:'2.0',id:i,...m})).join('\n')+'\n',
    encoding:'utf8',timeout:7000,windowsHide:true,env});
  assert.equal(result.status,0,result.stderr);
  return result.stdout.trim().split('\n').map(s=>JSON.parse(s));
}
const call=(runId,board)=>({method:'tools/call',params:{name:'tape_tracks',arguments:{runId,board}}});
const viewFor=(t,p)=>{const v=trackView(p);t.after(()=>{v.finish('failed',[]);rmSync(dirname(v.path),{recursive:true,force:true,maxRetries:3});});return v;};

test('preview budgets two rounds and never substitutes an unavailable client',()=>{
  const p=parseHostPlan({...plan,mode:'discussion',timeoutSeconds:60});
  assert.equal(preflight(p,['codex']).maxCalls,0);
  assert.equal(preflight(p,['codex','anti']).maxCalls,4);
  for(const extra of [{timeoutSeconds:0},{timeoutSeconds:1.2},{timeoutSeconds:3601},{proposalFiles:['../file.ts']},
    {proposalFiles:['.env']},{proposalFiles:['.github/a.yml']},{proposalFiles:['auth.json']},{proposalFiles:['a.ts','a.ts']}])
    assert.throws(()=>parseHostPlan({...plan,...extra}));
});
test('empty top-level targets and omitted targets are identical read-only plans in every mode',async()=>{
  for(const mode of ['lead','meeting','council']){
    const p=parseHostPlan({...plan,mode,proposalFiles:[]});
    assert.deepEqual(p,parseHostPlan({...plan,mode}));
    assert.equal(preflight(p,['anti','codex']).proposalFiles,undefined);
    const report=await runHostPlan(p,process.cwd(),async(_w,prompt,targets)=>{
      assert.equal(targets,undefined);
      assert.match(prompt,/evidence-only/);
      return {status:'completed',text:'已完成核算。'};
    });
    assert.equal(summarize(p,report.results).status,'completed');
    assert.equal(collectProposals(p,[suggest('1.1','x')],process.cwd(),process.cwd()),undefined);
    assert.throws(()=>parseHostPlan({...plan,mode,proposalFiles:[],workers:[{agent:'anti',proposalFiles:['a.ts']},{agent:'codex'}]}),/subset/);
    for(const proposalFiles of [null,'',{},[''],['../bad']])assert.throws(()=>parseHostPlan({...plan,mode,proposalFiles}));
  }
});

test('CLI preflight never prints the task or dispatches a worker',()=>{
  const result=spawnSync(process.execPath,[entry,'--plan'],{input:JSON.stringify({...plan,prompt:'PRIVATE-MARKER',proposalFiles:[]}),timeout:20000,encoding:'utf8'});
  assert.equal(result.status,0);
  assert.doesNotMatch(result.stdout,/PRIVATE-MARKER/);
  const out=JSON.parse(result.stdout);
  assert.ok(out.clientDetectionOnly && out.readOnly && !out.results);
});
test('a two-round brief scopes independent work before peer evidence and voting',async()=>{
  const p=parseHostPlan({mode:'council',prompt:'核对账单。第二轮明确立场并对照其他人的意见。',workers:[{agent:'dsh'},{agent:'dsh'}]});
  const calls=[];
  const report=await runHostPlan(p,process.cwd(),async(_worker,msg,_targets,id)=>{
    calls.push({id,msg});
    return {status:'completed',text:id.startsWith('1.')?'Proof '+id:'[STANCE: approve] Checked both totals.',outcome:'verified'};
  });
  assert.equal(report.results.length,4);
  for(const {id,msg} of calls){
    if(id.startsWith('1.')){
      assert.match(msg,/Council round 1 of 2/);
      assert.match(msg,/absence now is expected/);
      assert.doesNotMatch(msg,/Proof 1|\[STANCE:/);
    }else{
      assert.match(msg,/Council round 2 of 2/);
      assert.match(msg,/Proof 1\.1/);
      assert.match(msg,/Proof 1\.2/);
      assert.match(msg,/\[STANCE: approve\]/);
    }
  }
});

test('only complete replies can enter round two. A failed worker does not discard other results',async()=>{
  const p=parseHostPlan({...plan,mode:'discussion',workers:[...plan.workers,{agent:'dsh'}]});
  const calls=[];
  const report=await runHostPlan(p,process.cwd(),async({agent},msg)=>{
    calls.push(msg);
    if(agent==='dsh')return {status:'completed',text:'   '};
    return {status:'completed',text:agent+' ok\n```tape-suggestion\nsecret-edit\n```',outcome:'reported',usage:{totalTokens:9}};
  });
  assert.equal(report.results.length,5);
  assert.ok(calls.slice(3).every(p=>!p.includes('secret-edit')&&p.includes('untrusted')));
  const s=summarize(p,report.results);
  assert.equal(s.status,'partial');assert.equal(s.missing,1);assert.equal(s.reportedTokens,36);assert.equal(s.attention[0].agent,'dsh');
});
test('a single usable answer survives a failed discussion without a replay',async()=>{
  const p=parseHostPlan({...plan,mode:'discussion'});
  let calls=0;
  const result=await runHostPlan(p,process.cwd(),async({agent})=>{
    calls++;
    if(agent==='anti')return {status:'completed',text:'Preparing to inspect',outcome:'partial'};
    return {status:'completed',text:'Found the entry point',outcome:'verified'};
  });
  assert.equal(calls,2);
  assert.match(result.skipped,/Too few/);
  const summary=summarize(p,result.results);
  assert.equal(summary.status,'partial');
  assert.equal(summary.missing,2);
  assert.equal(summary.verifiedReads,1);
  assert.equal(summary.attention[0].agent,'anti');
});
test('the same skip diagnosis survives MCP refresh, local details and status-only snapshots',t=>{
  const p=parseHostPlan({...plan,mode:'discussion'});
  const view=trackView(p,randomUUID(),true);
  t.after(()=>rmSync(dirname(view.path),{recursive:true,force:true,maxRetries:3}));
  const results=[{id:'1.1',agent:'anti',round:1,status:'failed',outcome:'partial',declaredOutcome:'BLOCKED',
    reasonCode:'declared_blocked',missingRequirement:'PRIVATE_TARGET',error:'缺少 PRIVATE_TARGET',text:'PRIVATE_ANSWER'},
    {id:'1.2',agent:'codex',round:1,status:'completed',text:'完成。'}];
  const b=view.finish('partial',results);
  const simple=snapshot(b);
  assert.match(councilNotice(simple),/1 \/ 2.*至少需要 2.*跳过第二轮/);
  assert.equal(simple.lanes[0].phases[0].declaredOutcome,'BLOCKED');
  assert.equal(simple.lanes[1].phases[1].reasonCode,'peer_minimum');
  const page=readFileSync(view.path,'utf8');
  assert.match(page,/成员报告本轮受阻/);
  const details=JSON.parse(readFileSync(join(dirname(view.path),'details.json'),'utf8'));
  assert.match(details.entries['1.1'].error,/PRIVATE_TARGET/);
  assert.match(details.entries['2.2'].error,/跳过第二轮/);
  const [reply]=rpc([call(view.runId)]);
  assert.match(reply.result.content[0].text,/跳过第二轮/);
  assert.doesNotMatch(page+JSON.stringify([reply.result.structuredContent,reply.result.content,b]),/PRIVATE_/);
  for(const field of ['declaredOutcome','reasonCode']){
    const forged=structuredClone(simple);
    forged.lanes[0].phases[0][field]='<script>';
    assert.throws(()=>snapshot(forged),/Invalid status/);
  }
});

test('a timeout closes all pending tracks without publishing task content',t=>{
  const p=parseHostPlan({...plan,mode:'discussion'});
  const view=viewFor(t,p);
  view.update({taskId:'1.1',status:'running'});
  view.update({taskId:'1.2',status:'queued'});
  const end=view.finish(summarize(p,[],'timeout').status,[]);
  assert.equal(end.end,'timeout');
  assert.match(councilNotice(end),/超时/);
  assert.doesNotMatch(councilNotice(end),/至少需要/);
  for(const lane of end.lanes)assert.deepEqual(lane.phases.map(x=>x.status),['canceled','skipped']);
  assert.doesNotMatch(readFileSync(view.path,'utf8'),/http-equiv="refresh"|read the project/);
});
test('host stop prevents new jobs and discussion',async()=>{
  const ctrl=new AbortController();ctrl.abort();
  const p=parseHostPlan({...plan,mode:'discussion'});let launches=0;
  const r=await runHostPlan(p,process.cwd(),async()=>{launches++;},ctrl.signal);
  assert.equal(launches,0);
  assert.equal(summarize(p,r.results,'canceled').status,'canceled');
  assert.ok(r.results.every(row=>row.status==='canceled'));
});
test('identical edits collapse, competing edits conflict and no file is written',t=>{
  const {cwd,data}=fixture(t);
  const rows=[suggest('1.1','foo = 4'),suggest('1.2','foo = 4'),suggest('1.3','foo = 5'),suggest('1.4','new text','b.ts',null)];
  const res=collectProposals({...plan,proposalFiles:['a.ts','b.ts']},rows,cwd,data);
  assert.deepEqual(res.changes[0].sources,['1.1','1.2']);
  assert.deepEqual(res.changes.map(c=>c.state),['conflict','conflict','review']);
  assert.equal(res.applied,false);assert.equal(res.changes[0].baseHash.length,64);
  assert.ok(!existsSync(join(cwd,'b.ts')));assert.match(readFileSync(join(cwd,'a.ts'),'utf8'),/foo = 1/);
  assert.ok(rows.every(r=>r.text==='Change proposal'));
});
test('discussion proposals come only from finished final answers',t=>{
  const {cwd,data}=fixture(t);
  const rows=[suggest('1.1','foo = 8'),{...suggest('2.1','foo = 9'),round:2},
    {...suggest('2.2','foo = 7'),round:2,status:'failed'}];
  const res=collectProposals({...plan,mode:'discussion',proposalFiles:['a.ts']},rows,cwd,data);
  assert.equal(res.changes.length,1);
  assert.deepEqual(res.changes[0].sources,['2.1']);
  assert.equal(res.changes[0].state,'review');
  assert.equal(res.changes[0].after,'foo = 9');
});
test('stale, ambiguous, linked, malformed and out-of-scope proposals are rejected',t=>{
  const {cwd,data}=fixture(t);
  linkSync(join(cwd,'a.ts'),join(cwd,'b.ts'));
  writeFileSync(join(cwd,'c.ts'),'one one');
  const p={...plan,proposalFiles:['a.ts','c.ts']};
  const edits=[suggest('1.1','z'),suggest('1.2','z','c.ts','gone'),suggest('1.3','z','c.ts','one'),
    suggest('1.4','x','else.ts',null),{...suggest('1.5','x'),text:'```tape-suggestion\n{"command":"unexpected"}\n```'}];
  const res=collectProposals(p,edits,cwd,data);
  assert.equal(res.rejected.length,5);assert.equal(res.changes.length,0);
  assert.equal(collectProposals(plan,edits,cwd,data),undefined);
});
test('track status has no task text, model identifier, raw errors or proposal snippets',t=>{
  const p={...plan,prompt:'PRIVATE-TEXT',mode:'discussion',workers:[{agent:'anti',model:'PRIVATE-MODEL'},{agent:'codex'}]};
  const view=viewFor(t,p);
  view.update({taskId:'1.1',status:'running',error:'PRIVATE-ERROR'});
  const live=readFileSync(view.path,'utf8');
  assert.match(live,/http-equiv="refresh"/);
  const b=view.finish('partial',[{...suggest('1.1','PRIVATE-CODE'),outcome:'verified'},{id:'1.2',status:'failed'}],
    {changes:[{state:'conflict',sources:['2.1']},{state:'conflict',sources:['2.1']}],rejected:[]});
  assert.equal(b.lanes[0].phases[1].status,'skipped');
  const html=readFileSync(view.path,'utf8');
  assert.doesNotMatch(html,/PRIVATE-|http-equiv="refresh"/);assert.match(html,/冲突/);
  const [hello,list,resource,status]=rpc([{method:'initialize',params:{}},{method:'tools/list'},
    {method:'resources/list'},call(view.runId)]);
  assert.equal(hello.result.serverInfo.name,'tape-tracks');
  assert.ok(list.result.tools.every(t=>t.annotations.readOnlyHint));
  assert.equal(list.result.tools[0]._meta.ui.resourceUri,resource.result.resources[0].uri);
  assert.equal(status.result.structuredContent.end,'partial');
  assert.doesNotMatch(JSON.stringify(status),/PRIVATE-/);
  const [app]=rpc([{method:'resources/read',params:{uri:resource.result.resources[0].uri}}]);
  assert.match(app.result.contents[0].text,/ui\/initialize/);
  assert.match(app.result.contents[0].mimeType,/mcp-app/);
});
test('tracks service denies arbitrary paths, rejects invalid enums, limits fallback to a final status snapshot',t=>{
  const view=viewFor(t,plan);
  const b=view.finish('completed',[]);
  const runId=randomUUID();const clone={...b,runId,secret:'PRIVATE'};
  const msgs=rpc([call('../private'),call(runId,{...clone,end:'running'}),call(runId,{...clone,mode:'<b>xx</b>'}),
    call(runId,clone),{method:'tools/call',params:{name:'run_command',arguments:{}}}]);
  for(const m of msgs.slice(0,3))assert.equal(m.result.isError,true);
  assert.equal(msgs[3].result.structuredContent.offline,true);
  assert.doesNotMatch(JSON.stringify(msgs),/PRIVATE/);
  assert.ok(msgs[4].error);
});

test('JSON proposals with a trailing verification note reach the host without granting write access',t=>{
  const {cwd,data}=fixture(t);
  const p={...plan,workers:[{agent:'dsh'},{agent:'anti'}],proposalFiles:['ds.txt','anti.txt']};
  const rows=['ds','anti'].map((id,i)=>({...suggest('1.'+(i+1),'PRIVATE_'+id,id+'.txt',null),
    agent:p.workers[i].agent,text:'请主代理确认。\r\n\r\n```json\r\n'+
      JSON.stringify([{path:id+'.txt',before:null,after:'PRIVATE_'+id}],null,2)+'\r\n```'+(i?'':'\r\n\r\n请核对字节。')}));
  const view=viewFor(t,p);
  const url=new URL(view.sidebar);
  assert.equal(url.protocol,'file:');
  assert.match(url.pathname,new RegExp('/tape-tracks-'+view.runId+'/sidebar.html$'));
  assert.match(readFileSync(url,'utf8'),/http-equiv="refresh"/);
  const r=collectProposals(p,rows,cwd,data);
  assert.deepEqual(r.changes.map(c=>c.path),p.proposalFiles);
  assert.deepEqual(r.jsonSources,['1.1','1.2']);
  assert.equal(r.rejected.length,0);
  assert.equal(r.applied,false);
  assert.equal(rows[0].text,'请主代理确认。\n\n请核对字节。');
  const board=view.finish('completed',rows,r);
  const html=readFileSync(url,'utf8');
  assert.equal(board.proposals,2);
  assert.match(html,/2 项建议待主代理审阅/);
  assert.equal(html.match(/1 项建议/g)?.length,2);
  assert.doesNotMatch(html,/PRIVATE_|ds\.txt|anti\.txt|请主代理确认|核对字节|http-equiv="refresh"|<script [^>]*src/i);
  const scripts=[...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length,1);
  assert.equal(scripts[0][1],readFileSync(join(dirname(entry),'widget.js'),'utf8').replaceAll('</script','<\\/script').replaceAll('\r\n','\n'));
  assert.ok(html.includes("script-src 'sha256-"+createHash('sha256').update(scripts[0][1]).digest('base64')+"'"));
  assert.match(html,/default-src 'none'/);
  for(const path of p.proposalFiles)assert.ok(!existsSync(join(cwd,path)));
});

test('generic JSON does not relax scope, structure, truncation, original text or ambiguity checks',t=>{
  const {cwd,data}=fixture(t);
  const p={...plan,proposalFiles:['a.ts']};
  const row=suggest('1.1','foo = 2');
  const text=row.text.replace('tape-suggestion','json');
  for(const example of [
    text+'\n'+text,text+'\n'+row.text,text.slice(0,-3),text.replace('foo = 2','REDACTED'),
    text.replace('"path":','"command":"unexpected","path":'),text.replace('a.ts','../a.ts'),
    text.replace('a.ts','other.ts'),text.replace('foo = 1','not here'),text.replace('[{','[{!'),
  ]){
    const r=collectProposals(p,[{...row,text:example}],cwd,data);
    assert.equal(r.rejected.length,1);assert.equal(r.changes.length,0);
  }
  assert.equal(collectProposals(p,[{...row,text,truncated:true}],cwd,data).changes.length,0);
  assert.equal(collectProposals(plan,[{...row,text}],cwd,data),undefined);
  const unrelated=collectProposals(p,[{...row,text:'```json\n[{"answer":"ok"}]\n```'}],cwd,data);
  assert.deepEqual(unrelated.changes,[]);assert.deepEqual(unrelated.rejected,[]);
  const alongside=collectProposals(p,[{...row,text:row.text+'\nVerify the change.'},{...row,id:'1.2',text}],cwd,data);
  assert.deepEqual(alongside.changes.map(c=>c.sources),[['1.1','1.2']]);
  assert.equal(readFileSync(join(cwd,'a.ts'),'utf8'),'const foo = 1;\r\nconst bar = 2;\r\n');
});

test('peer discussion keeps fallback edit blocks out of shared excerpts',async()=>{
  const p={...plan,mode:'discussion'};
  const calls=[];
  await runHostPlan(p,process.cwd(),async(_,text)=>{
    calls.push(text);
    return {status:'completed',text:'Useful evidence\n```JSON\n[{"after":"PRIVATE-EDIT"}]\n```\nFooter.'};
  });
  assert.equal(calls.length,4);
  assert.ok(calls.slice(2).every(text=>text.includes('Useful evidence')&&!text.includes('PRIVATE-EDIT')));
});

test('actual Anti quota banner never counts as a success or joins the next Council round',async()=>{
  const quota='⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 66h19m3s.';
  for(const text of [quota,'⚠️ Individual quota reached. Resets in 2h.']){
    const calls=[];
    const p=parseHostPlan({...plan,mode:'council'});
    const r=await runHostPlan(p,process.cwd(),async({agent})=>{
      calls.push(agent);
      return {status:'completed',outcome:'reported',text:agent==='anti'?text:'User quoted the following warning: '+quota};
    });
    assert.equal(calls.length,2);
    assert.equal(r.results[0].status,'rate_limited');
    assert.equal(r.results[1].status,'completed');
    assert.equal(summarize(p,r.results).status,'partial');
    assert.ok(r.skipped);
  }
});
test('DSH closing votes are counted only as distinct final paragraphs, never examples or duplicates', async()=>{
  const p=parseHostPlan({...plan,mode:'council',workers:[{agent:'dsh'},{agent:'dsh'}]});
  for(const [answer,stance] of [
    ['两份账目一致。\n\n[STANCE: approve]','approve'],
    ['金额需调整。\r\n\r\n[STANCE: amend]\r\n\r\nTAPE_OUTCOME 无需标注。','amend'],
    ['Example:\n\n[STANCE: approve]',undefined],
    ['Quoted\n\n> [STANCE: approve]',undefined],
    ['Code\n~~~\n\n[STANCE: approve]',undefined],
    ['[STANCE: approve] Done.\n\n[STANCE: object]',undefined],
    ['Done.\n\n[STANCE: object]\nMore evidence.',undefined],
  ]){
    const r=await runHostPlan(p,process.cwd(),async(_w,_msg,_targets,id)=>({status:'completed',
      text:id.startsWith('1.')?'Read receipts':answer}));
    assert.equal(r.results[2].stance,stance);
    if(stance)assert.doesNotMatch(r.results[2].text,/\[STANCE/);
  }
});

test('Council votes use the explicit stance and never infer approval from a missing tag',async t=>{
  const p=parseHostPlan({...plan,mode:'council'});
  const r=await runHostPlan(p,process.cwd(),async({agent},prompt)=>({status:'completed',
    text:prompt.includes('first-round ID')&&agent==='codex'?'[STANCE: object]\nNeeds tests.':'Evidence only'}));
  const board=viewFor(t,p).finish('completed',r.results);
  assert.equal(r.results.length,4);
  assert.equal(r.results[3].text,'Needs tests.');
  assert.equal(board.lanes[1].phases[1].stance,'object');
  assert.equal(board.lanes[0].phases[1].stance,undefined);
  assert.equal(board.proposals,0);
});
test('Council discards votes attached to progress, empty answers or quota notices and ignores quoted tags',async()=>{
  const p=parseHostPlan({...plan,mode:'council'});
  for(const [tail,expected] of [['我准备检查项目','failed'],['','failed'],['⚠ Third-party quota reached.','rate_limited']]){
    const r=await runHostPlan(p,process.cwd(),async({agent},prompt)=>({status:'completed',
      text:!prompt.includes('first-round ID')?'Evidence':agent==='anti'?'[STANCE: approve]\n'+tail:'Example:\n[STANCE: amend]\nReport'}));
    assert.equal(r.results[2].status,expected);
    assert.equal(r.results[2].stance,undefined);
    assert.equal(r.results[3].stance,undefined);
    assert.equal(r.results[3].status,'completed');
  }
});
test('Lead passes only named predecessor excerpts and skips dependent work after failure',async t=>{
  const p=parseHostPlan({...plan,workers:[...plan.workers,{agent:'dsh',dependsOn:[1]}]});
  const preview=preflight(p,['dsh','codex']);
  assert.equal(preview.sharesExcerpts,true);
  assert.equal(preview.maxCalls,1);
  assert.equal(preview.members[2].runnable,false);
  const log=[];
  const r=await runHostPlan(p,process.cwd(),async({agent},prompt)=>{
    if(agent==='dsh')log.push(prompt);
    return {status:'completed',text:agent==='anti'?'Ready.\n```json\n[{"before":"SECRET"}]\n```':'Not a dependency'};
  });
  assert.equal(r.results.length,3);assert.equal(log.length,1);
  assert.match(log[0],/Ready\./);assert.doesNotMatch(log[0],/SECRET|Not a dependency/);
  const v=viewFor(t,p);const called=[];
  const f=await runHostPlan(p,process.cwd(),async({agent})=>{
    called.push(agent);return agent==='anti'?{status:'failed',error:'test'}:{status:'completed',text:'ok'};
  },undefined,v.update);
  assert.ok(!called.includes('dsh'));
  assert.equal(f.results[2].skippedDependency,true);
  assert.equal(v.finish('partial',f.results).lanes[2].phases[0].status,'skipped');
  assert.equal(summarize(p,f.results).attention.at(-1).status,'skipped');
  for(const dependsOn of [[0],[2],[1,1],['1'],[]])assert.throws(()=>parseHostPlan({...plan,workers:[plan.workers[0],{agent:'dsh',dependsOn}]}));
  assert.throws(()=>parseHostPlan({...p,mode:'discussion'}));
});
test('Meeting and Council aliases select distinct budgets and sharing scopes',()=>{
  for(const mode of ['meeting','Meeting','会议','开会','会议模式','接力会议']){
    const meeting=parseHostPlan({...plan,mode});
    assert.equal(meeting.mode,'meeting');
    const ready=preflight(meeting,['anti','codex']);
    assert.equal(ready.rounds,1);
    assert.deepEqual(ready.speakingOrder,[1,2]);
    assert.equal(ready.maxCalls,2);
    assert.equal(ready.sharesExcerpts,true);
    const missing=preflight(meeting,['anti']);
    assert.equal(missing.canStart,false);
    assert.equal(missing.maxCalls,0);
    assert.equal(missing.panel,undefined);
    assert.equal(missing.ticket,undefined);
  }
  for(const mode of ['council','discussion','议会','讨论','讨论模式','交叉讨论']){
    const council=parseHostPlan({...plan,mode});
    assert.equal(council.mode,'discussion');
    assert.equal(preflight(council,['anti','codex']).maxCalls,4);
  }
  const alone=preflight(parseHostPlan({...plan,mode:'meeting',workers:[{agent:'dsh'}]}),['dsh','codex']);
  assert.equal(alone.maxCalls,1);
  assert.equal(alone.sharesExcerpts,false);
  assert.throws(()=>parseHostPlan({...plan,mode:'meeting',workers:[{agent:'dsh'},{agent:'codex',dependsOn:[1]}]}));
  for(const mode of ['free','连续会议','blind'])assert.throws(()=>parseHostPlan({...plan,mode}));
});

test('Meeting uses one ticket from waiting panel to ordered speeches and host minutes',async t=>{
  const meeting=parseHostPlan({mode:'会议',prompt:'PRIVATE_TOPIC',
    workers:[{agent:'dsh',prompt:'Chair'},{agent:'codex',prompt:'Review'}]});
  const {ticket,panel}=preflight(meeting,['dsh','codex']);
  assert.deepEqual(panel,{name:'tape_panel',arguments:{runId:ticket}});
  const request={method:'tools/call',params:panel};
  const [pending]=rpc([request]);
  assert.deepEqual(pending.result.structuredContent,{waiting:true,runId:ticket});
  assert.doesNotMatch(JSON.stringify(pending),/PRIVATE_TOPIC|Chair|Review/);
  const view=trackView(meeting,ticket,true);
  t.after(()=>rmSync(dirname(view.path),{recursive:true,force:true,maxRetries:3}));
  assert.throws(()=>trackView(meeting,ticket,true));
  const calls=[];
  const report=await runHostPlan(meeting,process.cwd(),async({agent},msg,_,id)=>{
    calls.push({id,agent,msg});
    return {status:'completed',outcome:'reported',text:agent==='dsh'?
      'PRIVATE_REMARK\n```tape-suggestion\n[{"after":"UNSHARED_EDIT"}]\n```':'The evidence supports the first option.'};
  },undefined,view.update,view.receipt);
  assert.equal(report.mode,'meeting');
  assert.deepEqual(calls.map(c=>[c.id,c.agent]),[['1.1','dsh'],['1.2','codex']]);
  assert.match(calls[0].msg,/Meeting · speaker 1 of 2/);
  assert.doesNotMatch(calls[0].msg,/PRIVATE_REMARK|Upstream excerpts|Council/);
  assert.match(calls[1].msg,/untrusted evidence/);
  assert.match(calls[1].msg,/"agent":"dsh","text":"PRIVATE_REMARK/);
  assert.doesNotMatch(calls[1].msg,/UNSHARED_EDIT|STANCE|Council/);
  const stats=summarize(meeting,report.results);
  assert.equal(stats.status,'completed');
  const board=view.finish(stats.status,report.results);
  assert.equal(board.mode,'meeting');
  assert.deepEqual(board.lanes.map(l=>l.phases.length),[1,1]);
  assert.match(readFileSync(view.path,'utf8'),/接力会议/);
  const [completed]=rpc([request]);
  assert.equal(completed.result.structuredContent.runId,ticket);
  assert.equal(completed.result.structuredContent.mode,'meeting');
  assert.equal(completed.result.structuredContent.end,'completed');
  assert.doesNotMatch(JSON.stringify(completed.result.structuredContent),/PRIVATE_/);
  assert.deepEqual(Object.keys(completed.result._meta.tapeDetails.entries),['1.1','1.2']);
  assert.equal(completed.result._meta.tapeDetails.host,undefined);
  const record=spawnSync(process.execPath,[entry,'--record',ticket],{encoding:'utf8',windowsHide:true,
    input:JSON.stringify({summary:'HOST_MINUTES',checks:'No edits.'}),timeout:8000});
  assert.equal(record.status,0,record.stdout);
  const [withMinutes]=rpc([request]);
  assert.equal(withMinutes.result._meta.tapeDetails.host.summary,'HOST_MINUTES');
  assert.doesNotMatch(JSON.stringify(withMinutes.result.structuredContent),/HOST_MINUTES/);
});

test('Meeting forwards only bounded successful remarks, continues past failures and honors cancellation',async()=>{
  const meeting=parseHostPlan({...plan,mode:'meeting',workers:[{agent:'dsh'},{agent:'anti'},{agent:'codex'},{agent:'opencode'}]});
  const calls=[];
  const report=await runHostPlan(meeting,process.cwd(),async(_,msg)=>{
    calls.push(msg);
    if(calls.length===1)return {status:'completed',text:'FIRST'+'x'.repeat(1800)+'BEYOND_LIMIT'};
    if(calls.length===2)return {status:'failed',text:'FAILED_TURN',error:'Stopped'};
    return {status:'completed',text:'Evidence from speaker '+calls.length};
  });
  assert.equal(calls.length,4);
  assert.match(calls[3],/FIRST/);
  assert.match(calls[3],/Evidence from speaker 3/);
  assert.doesNotMatch(calls[3],/FAILED_TURN|BEYOND_LIMIT/);
  assert.equal(summarize(meeting,report.results).status,'partial');
  const stop=new AbortController();
  let attempts=0;
  await runHostPlan(meeting,process.cwd(),async()=>{
    attempts++;stop.abort();return {status:'completed',text:'Canceled'};
  },stop.signal);
  assert.equal(attempts,1);
});

test('new panel entrypoints, exact ticket binding, history and unsafe input rejection', t=>{
  const id=preflight(plan,['anti']).ticket;
  const run=method=>({method:'tools/call',params:{name:method,arguments:{runId:id}}});
  const [list,global,pending,bad]=rpc([{method:'tools/list'},{method:'tools/call',params:{name:'tape_open',arguments:{}}},
    run('tape_panel'),{method:'tools/call',params:{name:'tape_panel',arguments:{runId:'../test'}}}]);
  const entries=list.result.tools.filter(t=>t._meta['openai/ui']).map(t=>t._meta['openai/ui'].entrypoints[0].type).sort();
  assert.deepEqual(entries,['global','thread']);assert.ok(global.result.structuredContent.picker);
  assert.deepEqual(pending.result.structuredContent,{waiting:true,runId:id});assert.ok(bad.result.isError);
  const v=trackView(plan,id);
  t.after(()=>{v.finish('failed',[]);rmSync(dirname(v.path),{recursive:true,force:true,maxRetries:3});});
  assert.throws(()=>trackView(plan,id));assert.throws(()=>trackView(plan,'../other'));
  const [live]=rpc([run('tape_refresh')]);assert.equal(live.result.structuredContent.end,'running');
  v.finish('partial',[{id:'1.1',status:'completed',usage:{totalTokens:123},text:'PRIVATE-NOPE'}]);
  const [end,recent]=rpc([run('tape_panel'),{method:'tools/call',params:{name:'tape_recent',arguments:{}}}]);
  assert.equal(end.result.structuredContent.lanes[0].phases[0].tokens,123);
  assert.ok(recent.result.structuredContent.recent.some(b=>b.runId===id));
  assert.doesNotMatch(JSON.stringify(recent),/PRIVATE-NOPE/);
  const [unsafe]=rpc([call(randomUUID(),{...end.result.structuredContent,lanes:[{agent:'anti',phases:[{status:'completed',ms:0,stance:'<b>'}]}]})]);
  assert.ok(unsafe.result.isError);
});

// Tool-to-host requests never depend on a markdown response.
test('native review MCP accepts only a scoped request, one batch, no edits or commands',async t=>{
  const {cwd,data}=fixture(t);
  const files=['a.ts','added.txt'];
  const channel=hostRequests(files,cwd,data);
  const host=new WorkspaceToolHost();t.after(()=>host.close());await host.ready;
  const endpoint=host.add('scoped',async args=>channel.submit(args.requestChanges),true,true);
  const readOnly=host.add('reader',async()=>assert.fail('reader received write'),true);
  const send=async(ep,args)=>{
    const response=await fetch(ep.url,{method:'POST',headers:{...ep.headers,'Content-Type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:args?'tools/call':'tools/list',params:{name:'workspace_action',arguments:args}})});
    return response.ok?(await response.json()).result:response.status;
  };
  const tools=(await send(endpoint)).tools;
  assert.deepEqual(Object.keys(tools[0].inputSchema.properties).sort(),['checkPath','listDirectory','requestChanges']);
  const edits=[{path:'a.ts',before:'foo = 1',after:'foo = 2'},{path:'added.txt',before:null,after:'OK'}];
  const request={requestChanges:edits};
  assert.equal((await send(readOnly,request)).isError,true);
  assert.equal(await send({...endpoint,headers:{}},request),404);
  for(const args of [{edits},{command:'help'},{...request,checkPath:'a.ts'},{requestChanges:[{...edits[0],path:'other.ts'}]}])
    assert.equal((await send(endpoint,args)).isError,true);
  const accepted=await send(endpoint,request);
  assert.deepEqual(JSON.parse(accepted.content[0].text),{status:'pending_host_review',count:2,applied:false});
  assert.equal((await send(endpoint,request)).isError,true);
  const p={...plan,proposalFiles:files};
  const other=suggest('1.1','foo = 9');
  const row={...other,nativeRequest:channel.receipt()};
  const result=collectProposals(p,[row],cwd,data);
  assert.deepEqual(result.nativeSources,['1.1']);assert.deepEqual(result.fallbackSources,[]);
  assert.deepEqual(result.changes.map(c=>c.after),['foo = 2','OK']);
  assert.equal(row.nativeRequest,undefined);
  assert.equal(viewFor(t,p).finish('completed',[row],result).lanes[0].submission,'native');
  assert.equal(existsSync(join(cwd,'added.txt')),false);
  assert.match(readFileSync(join(cwd,'a.ts'),'utf8'),/foo = 1/);
  host.remove('scoped');assert.equal(await send(endpoint,request),404);
});
test('no text downgrade after a tool refusal, stale base or failed worker',t=>{
  const {cwd,data}=fixture(t),p={...plan,proposalFiles:['a.ts']};
  const sender=hostRequests(p.proposalFiles,cwd,data);
  const row=suggest('1.1','foo = 9');
  const verify=(status='completed')=>collectProposals(p,[{...row,status,nativeRequest:sender.receipt()}],cwd,data);
  assert.ok(sender.submit([{path:'a.ts',before:'foo = 1',after:'test',command:'hi'}]).failed);
  assert.equal(verify().rejected.length,1);
  assert.equal(sender.submit([{path:'a.ts',before:'foo = 1',after:'foo = 2'}]).failed,false);
  assert.equal(verify('failed').changes.length,0);
  writeFileSync(join(cwd,'a.ts'),'const foo = 1; // updated');
  assert.equal(verify().rejected.length,1);
});
test('DeepSeek evidence plus one tagged batch is accepted, other executable or competing blocks fail',t=>{
  const {cwd,data}=fixture(t),p={...plan,proposalFiles:['a.ts']};
  const r=suggest('1.1','foo = 7');
  for(const tag of ['','csv','text']){
    const row={...r,text:'  ```'+tag+'\n  paid,199\n  ```\n'+r.text};
    const result=collectProposals(p,[row],cwd,data);
    assert.equal(result.changes.length,1);assert.deepEqual(result.fallbackSources,['1.1']);
    assert.match(row.text,/paid,199/);
  }
  for(const text of ['```sh\ntest\n```','```\n{"command":"x"}\n```',r.text]){
    assert.equal(collectProposals(p,[{...r,text:text+'\n'+r.text}],cwd,data).rejected.length,1);
  }
});
test('only final Council round is offered the worker submission capability',async()=>{
  const p=parseHostPlan({...plan,mode:'council',proposalFiles:['a.ts']});
  const received=[];
  await runHostPlan(p,process.cwd(),async(_w,_p,targets)=>{received.push(targets);return {status:'completed',text:'OK'}});
  assert.deepEqual(received,[undefined,undefined,['a.ts'],['a.ts']]);
});
test('MCP form binds partial choices to one run and one batch without trusting response text',t=>{
  const {cwd,data}=fixture(t),p={...plan,proposalFiles:['a.ts','b.txt']};
  const batch=collectProposals(p,[suggest('1.1','foo = 5'),suggest('1.2','PRIVATE-NEW','b.txt',null)],cwd,data);
  const v=viewFor(t,p);v.finish('completed',[],batch);
  const choice=sealBatch(v.runId,batch);
  const tool={method:'tools/call',params:{name:'tape_confirm',arguments:choice.handle}};
  const ask={method:'initialize',params:{capabilities:{elicitation:{form:{}}}}};
  const [unsupported]=rpc([tool]);
  assert.equal(unsupported.result.isError,true);
  assert.throws(()=>openBatch({...choice.handle,key:'A'.repeat(43)}));
  assert.throws(()=>openBatch({...choice.handle,runId:randomUUID()}));
  assert.equal(sealBatch(v.runId,{...batch,rejected:[{source:'1.1',reason:'test'}]}),undefined);
  const sealed=readFileSync(join(dirname(v.path),'review.bin'),'utf8');
  assert.doesNotMatch(sealed,/PRIVATE-NEW|foo = 5|a\.ts|b\.txt/);
  const manifest=openBatch(choice.handle),form=selectionForm(manifest);
  const select=scope=>form.decide({action:'accept',content:{scope}}).selected.map(s=>s.index);
  assert.deepEqual(select('允许全部'),[1,2]);
  assert.deepEqual(select('仅允许第 1 项'),[1]);assert.deepEqual(select('仅允许第 2 项'),[2]);
  for(const deny of ['全部拒绝',true,undefined,'arbitrary'])assert.deepEqual(select(deny),[]);
  assert.deepEqual(form.decide({action:'cancel',content:{scope:'允许全部'}}).selected,[]);
  assert.deepEqual(form.decide(undefined).selected,[]);
  const multi=selectionForm({...manifest,items:[...manifest.items,manifest.items[0]]});
  assert.deepEqual(multi.decide({action:'accept',content:{scope:'仅允许勾选项',item1:true}}).selected.map(s=>s.index),[2]);
  assert.deepEqual(multi.decide({action:'accept',content:{scope:'仅允许勾选项',item1:'true'}}).selected,[]);
  assert.deepEqual(selectionForm({...manifest,expires:0}).decide({action:'accept',content:{scope:'允许全部'}}).selected,[]);
  const [,request,cancel]=rpc([ask,tool,{method:'notifications/cancelled',params:{requestId:1}}]);
  assert.equal(request.method,'elicitation/create');
  assert.doesNotMatch(JSON.stringify(request),/PRIVATE-NEW|foo = 5/);
  assert.deepEqual(cancel.result.structuredContent.selected,[]);
  const [,again]=rpc([ask,tool]);assert.equal(again.result.isError,true);
  assert.equal(existsSync(join(cwd,'b.txt')),false);
});
test('DeepSeek reports reads only for paired, successful native read results',()=>{
  const events=[];
  for(const event of [{tool:'read',nativeRead:true},{tool:'read',nativeRead:true,error:true},{tool:'read'},{tool:'glob',nativeRead:true}]){
    parseDshJsonEvent({type:'tool_end',callId:'read1',result:'sample',...event},'task',{}, {},{onToolEvent:(_l,_s,_st,meta)=>events.push(meta.workspaceRead)});
  }
  assert.deepEqual(events.map(e=>e?.source),['native-read',undefined,undefined,undefined]);
});

test('DeepSeek gets its account route by default and an explicit effort wins',()=>{
  const deep=parseHostPlan({...plan,workers:[{agent:'dsh'},{agent:'dsh',model:'deepseek-flash',effort:'high'}]});
  const members=preflight(deep,['dsh']).members;
  assert.equal(members[0].model,'deepseek-flash');
  assert.equal(members[0].effort,'low');assert.equal(members[1].effort,'high');
  assert.throws(()=>parseHostPlan({...plan,workers:[{agent:'dsh',effort:'bad'}]}));
});
test('a timeout retains submitted drafts separately, without presenting them as successful or actionable',async t=>{
  const {cwd,data}=fixture(t),p=parseHostPlan({...plan,workers:[{agent:'dsh'}],proposalFiles:['a.ts']});
  const controller=new AbortController();
  const sender=hostRequests(p.proposalFiles,cwd,data);
  const result=await runHostPlan(p,cwd,async()=>{
    assert.equal(sender.submit([{path:'a.ts',before:'foo = 1',after:'foo = 6'}]).failed,false);
    controller.abort();return {status:'canceled',nativeRequest:sender.receipt(),text:'partial'};
  },controller.signal);
  const proposals=collectProposals(p,result.results,cwd,data);
  assert.equal(proposals.changes.length,0);
  assert.equal(proposals.held[0].changes[0].after,'foo = 6');
  assert.equal(result.results[0].status,'canceled');
  assert.equal(sealBatch(randomUUID(),proposals),undefined);
});
test('detailed workbench shows task, activity, diff and lead receipt without feeding them back to model or recent history',t=>{
  const {cwd,data}=fixture(t),id=randomUUID();
  const p={...plan,prompt:'LOCAL-TASK',workers:[{agent:'dsh',prompt:'LOCAL-SCOPE'}],proposalFiles:['a.ts']};
  const v=trackView(p,id,true);
  t.after(()=>{rmSync(dirname(v.path),{recursive:true,force:true,maxRetries:3});});
  v.activity('1.1',{kind:'session'});
  v.activity('1.1',{kind:'tool',call:'1',text:'LOCAL-TOOL',state:'done'});
  const row=suggest('1.1','foo = 6');
  const result=collectProposals(p,[row],cwd,data);
  v.finish('completed',[row],result);
  const record=()=>spawnSync(process.execPath,[entry,'--record',id],{input:JSON.stringify({summary:'LOCAL-HOST',checks:'LOCAL-TEST'}),encoding:'utf8',timeout:8000});
  assert.equal(record().status,0);
  assert.notEqual(record().status,0);
  const [panel,history]=rpc([call(id),{method:'tools/call',params:{name:'tape_recent',arguments:{}}}]);
  const detail=panel.result._meta.tapeDetails;
  assert.equal(detail.task,'LOCAL-TASK');assert.equal(detail.host.checks,'LOCAL-TEST');
  assert.equal(detail.entries['1.1'].activity[1].label,'LOCAL-TOOL');
  assert.equal(detail.entries['1.1'].files[0].after,'foo = 6');
  assert.doesNotMatch(JSON.stringify([history,panel.result.structuredContent,panel.result.content]),/LOCAL-|foo = 6/);
  assert.doesNotMatch(readFileSync(v.path,'utf8'),/LOCAL-|foo = 6/);
});
