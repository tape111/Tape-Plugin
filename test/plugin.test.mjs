import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, linkSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash,randomUUID } from 'node:crypto';
import { collectProposals, parseHostPlan, runHostPlan, trackView, preflight, summarize } from '../build/test-core.mjs';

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
test('CLI preflight never prints the task or dispatches a worker',()=>{
  const result=spawnSync(process.execPath,[entry,'--plan'],{input:JSON.stringify({...plan,prompt:'PRIVATE-MARKER'}),timeout:20000,encoding:'utf8'});
  assert.equal(result.status,0);
  assert.doesNotMatch(result.stdout,/PRIVATE-MARKER/);
  const out=JSON.parse(result.stdout);
  assert.ok(out.clientDetectionOnly && out.readOnly && !out.results);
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
test('a timeout closes all pending tracks without publishing task content',t=>{
  const p=parseHostPlan({...plan,mode:'discussion'});
  const view=viewFor(t,p);
  view.update({taskId:'1.1',status:'running'});
  view.update({taskId:'1.2',status:'queued'});
  const end=view.finish(summarize(p,[],'timeout').status,[]);
  assert.equal(end.end,'timeout');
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
