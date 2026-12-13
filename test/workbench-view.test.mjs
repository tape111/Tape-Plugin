import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync,rmSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {trackView} from '../build/test-core.mjs';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';

function start(t,workers,mode='lead'){
  const view=trackView({prompt:'LOCAL_GOAL',mode,workers},randomUUID(),true);
  const dir=dirname(view.path);
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}));
  return {view,read:()=>JSON.parse(readFileSync(join(dir,'details.json'),'utf8'))};
}

test('a busy Windows reader cannot lose the final snapshot and failed replacements leave no draft',t=>{
  const {view}=start(t,[{agent:'dsh'}]);
  const dir=dirname(view.path);
  let code='EIO', attempted=0;
  const rename=fs.renameSync;
  const warnings=[];
  t.mock.method(console,'error',s=>warnings.push(s));
  fs.renameSync=(from,to)=>{
    if(to===join(dir,'status.json') && ++attempted===1)throw Object.assign(Error('fake lock'),{code});
    return rename(from,to);
  };
  syncBuiltinESMExports();
  try {
    view.update({taskId:'1.1',status:'running'});
    assert.equal(attempted,1);
    assert.match(warnings[0],/EIO/);
    assert.equal(fs.readdirSync(dir).some(f=>f.endsWith('.tmp')),false);
    if(process.platform==='win32'){attempted=0;code='EPERM';}
    view.finish('completed',[{id:'1.1',status:'completed',text:'ok'}]);
    assert.equal(attempted,2);
    assert.equal(JSON.parse(readFileSync(join(dir,'status.json'),'utf8')).end,'completed');
    assert.equal(warnings.length,1);
    assert.equal(fs.readdirSync(dir).some(f=>f.endsWith('.tmp')),false);
  } finally { fs.renameSync=rename; syncBuiltinESMExports(); }
});

test('detailed tracks preserve Anti and DeepSeek effort labels without disclosing them on the status board',t=>{
  const workers=['medium','xhigh','max','unfamiliar'].map(effort=>({agent:'anti',model:'PRIVATE_MODEL',effort}));
  workers.push({agent:'dsh',model:'deepseek-flash',effort:'low'});
  const {view,read}=start(t,workers);
  const board=view.finish('canceled',[]);
  assert.deepEqual(Object.values(read().entries).map(e=>e.model),[
    'PRIVATE_MODEL · 中强度','PRIVATE_MODEL · 超高强度','PRIVATE_MODEL · 最高强度',
    'PRIVATE_MODEL · unfamiliar','deepseek-flash · 低强度',
  ]);
  assert.doesNotMatch(JSON.stringify(board),/PRIVATE_MODEL|LOCAL_GOAL|deepseek-flash/);
});

test('timed-out drafts survive missed activity events, rejected previews never become held drafts',t=>{
  const {view,read}=start(t,[{agent:'dsh'},{agent:'anti'}]);
  const draft={path:'ok.txt',before:null,after:'DRAFT'};
  view.activity('1.2',{kind:'batch',changes:[{path:'wrong.txt',before:null,after:'REJECTED_CONTENT'}]});
  const board=view.finish('timeout',[{id:'1.1',status:'canceled'},{id:'1.2',status:'completed',text:'reply'}],{
    changes:[],held:[{source:'1.1',changes:[draft]}],rejected:[{source:'1.2'}],
  });
  const {entries}=read();
  assert.deepEqual(entries['1.1'].files,[{...draft,held:true}]);
  assert.equal(entries['1.2'].files.length,0);
  assert.match(entries['1.2'].error,/未通过/);
  assert.equal(board.proposals,0);
  assert.equal(board.lanes[0].held,1);
  assert.equal(board.lanes[1].rejected,1);
  assert.doesNotMatch(JSON.stringify(board),/DRAFT|REJECTED_CONTENT|ok\.txt/);
  assert.doesNotMatch(JSON.stringify(entries),/REJECTED_CONTENT/);
});

test('Council preserves both rounds, conflicting authors and a separate late host receipt',t=>{
  const {view,read}=start(t,[{agent:'anti'},{agent:'dsh'}],'discussion');
  const rows=['1.1','1.2','2.1','2.2'].map(id=>({id,status:'completed',text:'LOCAL_ANSWER_'+id}));
  const changes=['2.1','2.2'].map(source=>({path:'sum.js',before:'old',after:'new_'+source,sources:[source],state:'conflict'}));
  const board=view.finish('completed',rows,{changes,rejected:[],held:[]});
  assert.equal(board.conflicts,2);
  assert.deepEqual(board.lanes.map(l=>l.conflicts),[1,1]);
  const result=spawnSync(process.execPath,[join(import.meta.dirname,'../plugins/tape/skills/tape-review/scripts/review.mjs'),'--record',view.runId],
    {input:JSON.stringify({summary:'HOST_REVIEW',checks:'Needs revision'}),encoding:'utf8',windowsHide:true,timeout:8000});
  assert.equal(result.status,0,result.stderr);
  const {entries,host}=read();
  assert.equal(host.summary,'HOST_REVIEW');
  for(const {id,text} of rows){
    assert.equal(entries[id].answer,text);
    if(id.startsWith('1.'))assert.equal(entries[id].files.length,0);
    else{
      assert.equal(entries[id].files[0].after,'new_'+id);
      assert.equal(entries[id].files[0].conflict,true);
    }
  }
  assert.doesNotMatch(readFileSync(view.path,'utf8'),/LOCAL_ANSWER|HOST_REVIEW|sum\.js/);
});
