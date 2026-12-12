import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { mkdtempSync, mkdirSync, rmSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { antigravityNativeTurn, dshNativeTurn, parseHostPlan, preflight, runHostPlan, collectProposals, hostRequests, summarize, trackView, sealBatch } from '../build/test-core.mjs';

const plan = worker => parseHostPlan({mode:'lead',prompt:'Check the file',workers:[worker]});
const scopedPlan = {mode:'lead',prompt:'Inspect the inputs',proposalFiles:['total.json','checks.txt'],workers:[
  {agent:'dsh',proposalFiles:[]},
  {agent:'dsh',proposalFiles:['total.json']},
  {agent:'anti'},
]};
test('member proposal targets narrow the preflight, prompt and actual tool allowlist',async()=>{
  const p=parseHostPlan(scopedPlan);
  assert.deepEqual(preflight(p,['dsh','anti']).members.map(m=>m.proposalFiles),[[],['total.json'],p.proposalFiles]);
  const seen=new Map();
  await runHostPlan(p,process.cwd(),async(_w,prompt,files,id)=>{
    seen.set(id,{prompt,files});return {status:'completed',text:'Read complete.'};
  });
  assert.equal(seen.get('1.1').files,undefined);
  assert.match(seen.get('1.1').prompt,/evidence-only/);
  assert.doesNotMatch(seen.get('1.1').prompt,/requestChanges|total\.json/);
  assert.deepEqual(seen.get('1.2').files,['total.json']);
  assert.match(seen.get('1.2').prompt,/requestChanges/);
  assert.doesNotMatch(seen.get('1.2').prompt,/checks\.txt/);
  assert.deepEqual(seen.get('1.3').files,p.proposalFiles);
  for(const targets of [null,'total.json',['Total.json'],['outside.txt'],['total.json','total.json'],['../total.json']]){
    assert.throws(()=>parseHostPlan({...scopedPlan,workers:[{agent:'anti',proposalFiles:targets}]}));
  }
  assert.throws(()=>plan({agent:'dsh',proposalFiles:['outside.txt']}),/subset/);
  assert.deepEqual(plan({agent:'dsh',proposalFiles:[]}).workers[0].proposalFiles,[]);
});

test('member limits bind native, compatibility and held drafts, including sparse Council participants',async t=>{
  const root=mkdtempSync(join(tmpdir(),'tape-scoped-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const cwd=join(root,'workspace'),data=join(root,'data');
  mkdirSync(cwd);mkdirSync(data);
  const total={path:'total.json',before:null,after:'{}'};
  const checks={path:'checks.txt',before:null,after:'unused'};
  const p=parseHostPlan({...scopedPlan,mode:'council'});
  const seen=new Map();
  const r=await runHostPlan(p,cwd,async(_w,_p,targets,id)=>{
    seen.set(id,targets);
    if(id==='1.1')return {status:'failed',error:'not available'};
    if(id==='2.2'){
      const sender=hostRequests(targets,cwd,data);
      assert.equal(sender.submit([checks]).failed,true);
      assert.equal(sender.submit([total]).failed,false);
      return {status:'completed',text:'Scoped correction.',nativeRequest:sender.receipt()};
    }
    return {status:'completed',text:'Checked.'};
  });
  assert.equal(seen.get('1.2'),undefined);
  assert.deepEqual(seen.get('2.2'),['total.json']);
  assert.deepEqual(collectProposals(p,r.results,cwd,data).nativeSources,['2.2']);
  const proposal=(id,change)=>({id,round:2,status:'completed',text:'```tape-suggestion\n'+JSON.stringify([change])+'\n```'});
  const native=(id,change,status='completed')=>({id,round:2,status,nativeRequest:{changes:[change]}});
  const result=collectProposals(p,[proposal('2.1',total),proposal('2.2',checks),native('2.1',total),
    native('2.2',checks),native('2.1',total,'failed'),native('2.5',total),proposal('2.2',total)],cwd,data);
  assert.equal(result.rejected.length,5);
  assert.equal(result.held.length,0);
  assert.deepEqual(result.fallbackSources,['2.2']);
  assert.deepEqual(result.changes.map(c=>c.path),['total.json']);
  assert.deepEqual(readdirSync(cwd),[]);
});

test('evidence-only examples never block another member’s native confirmation',t=>{
  const root=mkdtempSync(join(tmpdir(),'tape-evidence-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const cwd=join(root,'workspace'),data=join(root,'data');
  mkdirSync(cwd);mkdirSync(data);
  const p=parseHostPlan({...scopedPlan,workers:scopedPlan.workers.slice(0,2)});
  const view=trackView(p);
  t.after(()=>rmSync(dirname(view.path),{recursive:true,force:true}));
  const change={path:'total.json',before:null,after:'{}'};
  const sender=hostRequests(['total.json'],cwd,data);
  assert.equal(sender.submit([change]).failed,false);
  for(const text of ['```json\n{"before":1,"after":2}\n```','```tape-suggestion\n'+JSON.stringify([change])+'\n```','```json\n{"after":']) {
    const rows=[{agent:'dsh',id:'1.1',round:1,status:'completed',text},
      {agent:'dsh',id:'1.2',round:1,status:'completed',text:'Submitted.',nativeRequest:sender.receipt()}];
    const proposals=collectProposals(p,rows,cwd,data);
    assert.deepEqual(proposals.rejected,[]);
    assert.deepEqual(proposals.changes[0].sources,['1.2']);
    assert.equal(rows[0].text,text);
    assert.equal(summarize(p,rows,undefined,proposals).status,'completed');
    if(text.startsWith('```tape-suggestion')){
      const board=view.finish('completed',rows,proposals);
      assert.ok(sealBatch(board.runId,proposals)?.handle);
    }
  }
  assert.deepEqual(readdirSync(cwd),[]);
});

test('blocked batches report rejected, conflicting and held sources without replacing upstream failures',async()=>{
  const p=parseHostPlan(scopedPlan);
  const rows=p.workers.map(({agent},i)=>({id:'1.'+(i+1),agent,status:'completed'}));
  const batch={rejected:[{source:'1.1',reason:'Invalid request'}],held:[],
    changes:[{state:'conflict',sources:['1.2']},{state:'conflict',sources:['1.3']}]};
  const summary=summarize(p,rows,undefined,batch);
  assert.equal(summary.status,'partial');
  assert.equal(summary.completed,3);
  assert.deepEqual(summary.attention.map(i=>[i.id,i.status]),[['1.1','rejected'],['1.2','conflict'],['1.3','conflict']]);
  const controller=new AbortController();
  const one=plan({agent:'dsh'});
  const result=await runHostPlan(one,process.cwd(),async()=>{
    controller.abort();
    return {status:'failed',error:'UPSTREAM_FAILURE: invalid response'};
  },controller.signal);
  const canceled=summarize(one,result.results,'timeout',{rejected:[],changes:[],held:[{source:'1.1'}]});
  assert.equal(canceled.status,'timeout');
  assert.equal(canceled.attention[0].status,'canceled');
  assert.match(canceled.attention[0].reason,/UPSTREAM_FAILURE/);
  assert.equal(canceled.attention[1].status,'held');
});
test('preflight preserves the chosen Anti effort, rejects a conflicting variant and unsupported efforts',()=>{
  const anti = {agent:'anti',model:'fixture-sonnet',effort:'low'};
  assert.equal(preflight(plan(anti),['anti']).members[0].effort,'low');
  assert.equal(plan({...anti,effort:'medium'}).workers[0].effort,'medium');
  assert.throws(()=>plan({...anti, model:'fixture-sonnet-max'}),/conflicts/);
  assert.throws(()=>plan({...anti,effort:'automatic'}));
  assert.throws(()=>plan({agent:'dsh',effort:'medium'}));
  assert.throws(()=>plan({agent:'dsh',model:'bad model'}));
});

async function acp(t,input={},options=[]) {
  const calls=[],events=[],errors=[];
  const run=antigravityNativeTurn({
    write:p=>calls.push(p),emit:e=>events.push(e),ready(){},finish:e=>errors.push(e),
  },{hostReview:true,prompt:'test',cwd:process.cwd(),...input});
  t.after(()=>run.close());
  const receive=p=>run.receive(JSON.stringify({jsonrpc:'2.0',...p}));
  const reply=async(method,result)=>{
    const last=calls.at(-1);
    assert.equal(last.method,method);
    receive({id:last.id,result});
    await setImmediate();
  };
  const update=update=>receive({method:'session/update',params:{sessionId:'fixture',update}});
  const say=text=>update({sessionUpdate:'agent_message_chunk',content:{type:'text',text}});
  run.start();
  await reply('initialize',{agentCapabilities:{mcpCapabilities:{http:true}}});
  await reply('session/new',{sessionId:'fixture',configOptions:options});
  assert.equal(calls.at(-1).params.value,'plan');
  await reply('session/set_config_option',{});
  return {calls,events,errors,reply,say,update};
}

const select=(category,id,...options)=>({category,id,options:options.map(value=>({value}))});
test('ACP chooses a supported variant or a separate effort selector without a duplicate setting',async t=>{
  const req={model:'fixture-sonnet',effort:'low'};
  const v=await acp(t,req,[select('model','family','fixture-sonnet-low')]);
  assert.equal(v.calls.at(-1).params.value,'fixture-sonnet-low');
  await v.reply('session/set_config_option',{});
  assert.equal(v.calls.at(-1).method,'session/prompt');
  const s=await acp(t,req,[select('model','family','fixture-sonnet')]);
  assert.equal(s.calls.at(-1).params.configId,'family');
  await s.reply('session/set_config_option',{configOptions:[select('thought_level','strength','low','high')]});
  assert.deepEqual(s.calls.at(-1).params,{sessionId:'fixture',configId:'strength',value:'low'});
  await s.reply('session/set_config_option',{});
  assert.equal(s.calls.at(-1).method,'session/prompt');
  const legacy=await acp(t,req);
  await legacy.reply('session/set_model',{});
  assert.equal(legacy.calls.at(-1).params.value,'low');
  const denied=await acp(t,req,[select('model','family','fixture-sonnet')]);
  await denied.reply('session/set_config_option',{configOptions:[select('thought_level','strength','high')]});
  assert.match(denied.errors[0],/不支持强度/);
  assert.equal(denied.calls.filter(c=>c.method==='session/prompt').length,0);
});

test('ACP review does not spend a second prompt on an MCP refusal',async t=>{
  const s=await acp(t,{workspaceTool:{type:'http',url:'http://127.0.0.1:9/mcp/fixture',headers:{},readOnly:true}});
  s.say('I will inspect the code.');
  s.update({sessionUpdate:'tool_call_update',toolCallId:'x',title:'MCP Tool workspace_action',
    status:'failed',rawOutput:'user denied permission to run command'});
  await s.reply('session/prompt',{stopReason:'end_turn'});
  assert.equal(s.calls.filter(c=>c.method==='session/prompt').length,1);
  assert.match(s.errors[0],/权限被拦截/);
});

test('ACP read receipts require a matching read, a safe target and successful nonempty output',async t=>{
  const reads=[];
  const s=await acp(t,{onVerifiedRead:id=>reads.push(id)});
  for(const [id,kind,path,status,output] of [
    ['ok','read','package.json','completed','project metadata'],
    ['other','execute','package.json','completed','project metadata'],
    ['empty','read','package.json','completed',''],
    ['denied','read','package.json','completed','Permission denied'],
    ['external','read','../package.json','completed','outside'],
    ['bad','read','package.json','failed','failure'],
  ]){
    s.update({sessionUpdate:'tool_call',kind,toolCallId:id,rawInput:{path}});
    s.update({sessionUpdate:'tool_call_update',toolCallId:id,status,rawOutput:output});
  }
  s.update({sessionUpdate:'tool_call_update',toolCallId:'ok',status:'completed',rawOutput:'replay'});
  s.say('Completed the check.');
  await s.reply('session/prompt',{stopReason:'end_turn'});
  assert.deepEqual(reads,['ok']);
});

test('an explicit Anti quota banner suppresses queued jobs for that model only',async()=>{
  const workers=['same','same','same','other'].map(model=>({agent:'anti',model}));
  const calls=[];
  const r=await runHostPlan(parseHostPlan({mode:'lead',prompt:'Check',workers}),process.cwd(),async w=>{
    calls.push(w.model);
    return {status:'completed',text:w.model==='same'?'⚠ Third-party quota reached. Resets in 2h.':'Two files are missing.'};
  });
  assert.deepEqual(calls,['same','same','other']);
  assert.match(r.results[2].error,/未再次调用/);
  assert.equal(r.results[3].status,'completed');
});

test('multiple progress notices without results cannot unblock downstream work',async()=>{
  const p=plan({agent:'anti'});
  const r=await runHostPlan(p,process.cwd(),async()=>({status:'completed',text:'准备检查。\n我先核对配置。'}));
  assert.equal(r.results[0].status,'failed');
  const ok=await runHostPlan(p,process.cwd(),async()=>({status:'completed',text:'准备检查。\n检查完成，共有 4 个文件。'}));
  assert.equal(ok.results[0].status,'completed');
});

test('ACP rejects truncation, missing post-tool answer and quota after prelude, but keeps actual results',async t=>{
  for(const [reason,text,error] of [
    ['max_tokens','Partial summary',/max_tokens/],
    ['end_turn','',/没有返回最终答复/],
    ['end_turn','⚠ Third-party quota reached. Resets in 2h.',/quota reached/],
    ['end_turn','Read complete, two files matched.'],
  ]){
    const s=await acp(t);
    s.say('Let me inspect the project.');
    s.update({sessionUpdate:'tool_call',toolCallId:'read',title:'Read'});
    s.update({sessionUpdate:'tool_call_update',toolCallId:'read',status:'completed'});
    if(text)s.say(text);
    await s.reply('session/prompt',{stopReason:reason});
    if(error)assert.match(s.errors[0],error);
    else {
      assert.deepEqual(s.errors,[undefined]);
      assert.equal(s.events.find(e=>e.type==='native.final_answer').text,text);
    }
  }
});

// Emulate the wire API only. No executable, account data, network or real session is used.
async function harness(t, sequence) {
  const events=[],calls=[],cwd=process.cwd();
  const replies={
    'permissionPresets/catalog':{defaultPreset:'read-only',options:[{value:'read-only'}]},
    'session/create':{sessionId:'test'},
    'session/projections':{values:{permissions:{currentValue:'read-only'},workingDirectory:cwd}},
    'session/state':{cursor:0},
    'session/prompt':{accepted:true},
    'session/events':{records:[['turn/start',{}],...sequence].map(([type,payload],idx)=>({
      event:{seq:idx+1,type,data:{turn:1,...payload}},
    }))},
  };
  const original=globalThis.fetch;
  globalThis.fetch=async (url,init)=>{
    assert.equal(url.hostname,'127.0.0.1');
    if(url.pathname==='/connect')return new Response(null,{status:302,headers:{'set-cookie':'tape=fixture'}});
    const {method,rpcId}=JSON.parse(init.body);
    if (method==='session/events' && calls.includes(method)) throw Error('Missing terminal event');
    calls.push(method);
    assert.ok(Object.hasOwn(replies,method),method);
    return Response.json({rpcId,result:{ok:true,value:replies[method]}});
  };
  try {
    const {promise,resolve}=Promise.withResolvers();
    const conn=dshNativeTurn({ready(){},emit:e=>events.push(e),finish:resolve},{cwd,prompt:'test',hostReview:true});
    try {
      conn.start();
      conn.receive('http://127.0.0.1:9/?token=fixture');
      const error=await promise;
      assert.equal(calls.filter(c=>c==='session/prompt').length,1);
      return {error,events};
    } finally {conn.close();}
  } finally {globalThis.fetch=original;}
}
const message=text=>['assistant/message',{message:{content:[{type:'text',text}]}}];
const read=['tool/call',{name:'read',callId:'r',arguments:{path:'package.json'}}];
const readResult=['tool/result',{message:{toolCallId:'r',content:[{type:'text',text:'data'}]}}];
const end=['turn/end',{reason:{kind:'completed'}}];
test('DSH retains verified reads and sends only the answer following the last tool to the next worker',async t=>{
  const r=await harness(t,[message('Preparing to inspect'),read,readResult,message('Two verified files.'),end]);
  assert.equal(r.error,undefined);
  assert.equal(r.events.find(e=>e.type==='tool_end').nativeRead,true);
  assert.equal(r.events.find(e=>e.type==='native.final_answer').text,'Two verified files.');
  const badRead=await harness(t,[read,['tool/result',{...readResult[1],meta:{exitCode:1}}],message('Read failed.'),end]);
  assert.equal(badRead.events.find(e=>e.type==='tool_end').nativeRead,undefined);
});
test('DSH missing final/tool receipts block dependent jobs, and upstream failures retain sanitized details',async t=>{
  const noFinal=await harness(t,[message('Preparing'),read,readResult,end]);
  assert.match(noFinal.error,/没有返回最终答复/);
  const noReceipt=await harness(t,[read,message('Done'),end]);
  assert.match(noReceipt.error,/缺少工具回执/);
  const failed=await harness(t,[['turn/end',{reason:{kind:'error',error:{code:'UPSTREAM_FAILURE',message:'Bad input https://example.invalid/secret?token=no'}}}]]);
  assert.match(failed.error,/UPSTREAM_FAILURE/);
  assert.doesNotMatch(failed.error,/example\.invalid/);
  const calls=[];
  const p=parseHostPlan({mode:'lead',prompt:'Check',workers:[{agent:'dsh'},{agent:'anti',dependsOn:[1]}]});
  const r=await runHostPlan(p,process.cwd(),async w=>{
    calls.push(w.agent);return {status:'failed',text:'Preparing',error:noFinal.error};
  });
  assert.deepEqual(calls,['dsh']);
  assert.equal(r.results[1].skippedDependency,true);
});
