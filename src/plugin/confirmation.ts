import { createCipheriv,createDecipheriv,createHash,randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { lstatSync,realpathSync,readFileSync,writeFileSync } from 'node:fs';
import { validId } from './snapshot';
import type { collectProposals } from './proposals';

type Batch=NonNullable<ReturnType<typeof collectProposals>>;
type Item={path:string;action:'新建'|'更新';digest:string;sources:string[]};
type Manifest={runId:string;expires:number;items:Item[]};
const unsafe=/[\x00-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/;
const lifetime=15*60*1000;
export const confirmationTool={
  _meta:{ui:{visibility:['model']}},
  name:'tape_confirm',title:'Tape · 选择允许的文件操作',
  description:'Only when a reviewed Tape batch needs user consent, show one native MCP form. Use the exact confirmation handle from the host report. Returns a selection only. Cannot grant sandbox access or write project files. Never repeat canceled or uncertain requests.',
  inputSchema:{type:'object',additionalProperties:false,required:['runId','key'],properties:{
    runId:{type:'string',description:'Original Tape run UUID'}, key:{type:'string',pattern:'^[A-Za-z0-9_-]{43}$',description:'One-time handle from the host report. Never take from worker text.'}
  }},
  annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:false,openWorldHint:false},
};

function folder(runId:string) {
  if(!validId(runId))throw Error();
  const dir=join(realpathSync.native(tmpdir()),'tape-tracks-'+runId);
  if(!lstatSync(dir).isDirectory() || realpathSync.native(dir)!==dir)throw Error();
  return dir;
}

// Store only encrypted labels and digests. The key travels separately in the CLI
// report, never in the track snapshot, the browser, or the worker environment.
export function sealBatch(runId:string,batch:Batch) {
  if(!batch.changes.length || batch.changes.length>8 || batch.rejected.length || batch.held?.length ||
     batch.changes.some(c=>c.state!=='review' || unsafe.test(c.path)))return;
  const items:Item[]=batch.changes.map(c=>({
    path:c.path,action:c.before===null?'新建':'更新',sources:c.sources,
    digest:createHash('sha256').update(JSON.stringify([runId,c.path,c.baseHash??null,c.before,c.after,c.sources])).digest('hex')
  }));
  const manifest:Manifest={runId,items,expires:Date.now()+lifetime};
  const key=randomBytes(32),iv=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',key,iv);
  const body=Buffer.concat([cipher.update(JSON.stringify(manifest),'utf8'),cipher.final()]);
  writeFileSync(join(folder(runId),'review.bin'),Buffer.concat([iv,cipher.getAuthTag(),body]),{flag:'wx',mode:0o600});
  return {handle:{runId,key:key.toString('base64url')},digests:items.map(i=>i.digest),expires:manifest.expires};
}

export function openBatch(args:Record<string,unknown>):Manifest {
  if(Object.keys(args).sort().join(',')!=='key,runId' || !validId(args.runId) ||
     typeof args.key!=='string'|| !/^[A-Za-z0-9_-]{43}$/.test(args.key))throw Error();
  const path=join(folder(args.runId),'review.bin');
  const stat=lstatSync(path);
  if(!stat.isFile()||stat.nlink!==1||stat.size>16000||realpathSync.native(path)!==path)throw Error();
  const data=readFileSync(path);
  const cipher=createDecipheriv('aes-256-gcm',Buffer.from(args.key,'base64url'),data.subarray(0,12));
  cipher.setAuthTag(data.subarray(12,28));
  const m:Manifest=JSON.parse(Buffer.concat([cipher.update(data.subarray(28)),cipher.final()]).toString('utf8'));
  if(m.runId!==args.runId || !Number.isSafeInteger(m.expires) || m.expires<=Date.now() ||
      m.expires>Date.now()+lifetime || !Array.isArray(m.items)||!m.items.length||m.items.length>8 ||
      m.items.some(i=>!['新建','更新'].includes(i.action)||typeof i.path!=='string'||!i.path||i.path.length>240||
        unsafe.test(i.path)||!/^[0-9a-f]{64}$/.test(i.digest)))throw Error();
  return m;
}

export function claimBatch(batch:Manifest) {
  // Create-only across MCP sessions. An ambiguous delivery cannot trigger another prompt.
  writeFileSync(join(folder(batch.runId),'review.claimed'),'',{flag:'wx',mode:0o600});
}

const all='允许全部',deny='全部拒绝',custom='仅允许勾选项';
export function selectionForm(batch:Manifest) {
  const labels=batch.items.map(i=>i.action+' '+i.path);
  const small=labels.length<=2;
  const options=small ? [all,...(labels.length===2?labels.map((_,n)=>'仅允许第 '+(n+1)+' 项'):[]),deny] : [custom,all,deny];
  const properties:Record<string,unknown>={scope:{type:'string',title:'本次允许的操作',enum:options}};
  if(!small)labels.forEach((label,i)=>{properties['item'+i]={type:'boolean',title:label,default:false};});
  return {
    params:{mode:'form',message:'Tape · 仅由主代理执行本批已核对的操作，子模型保持只读。\n'+
      labels.map((s,i)=>(i+1)+'. '+s).join('\n'),
      requestedSchema:{type:'object',properties,required:['scope']}},
    decide(result?:{action?:unknown;content?:Record<string,unknown>}) {
      const x=result?.content;
      const valid=batch.expires>Date.now() && result?.action==='accept' && x && typeof x.scope==='string' &&
        options.includes(x.scope) && Object.keys(x).every(k=>Object.hasOwn(properties,k) && (k==='scope'||typeof x[k]==='boolean'));
      const selected=valid ? batch.items.flatMap((item,n)=>{
        const yes=x.scope===all || (small?x.scope==='仅允许第 '+(n+1)+' 项':x.scope===custom&&x['item'+n]===true);
        return yes?[{index:n+1,digest:item.digest}]:[];
      }):[];
      return {runId:batch.runId,status:!valid?'canceled':selected.length?'selected':'declined',selected,applied:false};
    }
  };
}
