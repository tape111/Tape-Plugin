import {redactText} from '../core/log';
import type {Plan,ReviewResult} from '../core/host-review';
import type {ReviewActivity,RequestedChange} from '../core/host-requests';
import type {Details,DetailEntry} from './details';
import type {collectProposals} from './proposals';

const clean=(value:string|undefined,max:number)=>{
  const text=redactText(value??'').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g,'').replace(/(?:[A-Z]:[\\/]|\/)(?:Users|home)[\\/][^\\/\s]+/gi,'~');
  return text.length<=max?text:text.slice(0,max-6)+'…（截断）';
};
const preview=(c:RequestedChange)=>({path:clean(c.path,240),before:c.before===null?null:clean(c.before,4000),after:clean(c.after,8000)});
const effortNames:Record<string,string>={low:'低强度',medium:'中强度',high:'高强度',xhigh:'超高强度',max:'最高强度'};
function modelLabel(model?:string,effort?:string){
  const description=effort&&Object.hasOwn(effortNames,effort)?effortNames[effort]:effort;
  return [clean(model,92),clean(description,24)].filter(Boolean).join(' · ');
}
export function liveReview(plan:Plan,runId:string,start:number) {
  const details:Details={runId,task:clean(plan.prompt,1800),budget:plan.timeoutSeconds??600,entries:{}};
  const calls=new Map<string,DetailEntry['activity'][number]>();
  plan.workers.forEach((w,i)=>{
    for(let r=1;r<=(plan.mode==='discussion'?2:1);r++)details.entries[r+'.'+(i+1)]={
      task:clean(w.prompt,1500),model:modelLabel(w.model,w.effort),
      last:0,answer:'',error:'',activity:[],files:[],
    };
  });
  return {details,
    activity(id:string,e:ReviewActivity){
      const row=details.entries[id];if(!row)return;
      const at=row.last=Date.now()-start;
      if(e.kind==='reply'){row.answer=clean(e.text?.split(/^[ \t]*\x60\x60\x60(?:tape-suggestion|json)\b/im)[0],12000);return;}
      if(e.kind==='usage')return;
      if(e.kind==='batch')row.files=(e.changes??[]).map(preview);
      const label=e.kind==='start'?'引擎已启动':e.kind==='session'?'已连接会话':e.kind==='batch'?'工具已提交 '+row.files.length+' 项修改':
        clean(e.text,180).replace(/^mcp__tape__workspace_action(?=\s|$)/i,'Tape 工作区工具');
      const key=id+'@'+e.call;
      const prev=e.call?calls.get(key):undefined;
      if(prev){
        prev.state=e.state;
        if(label && label!=='工具完成' && !prev.label.includes(' · ') && label.length>prev.label.length)prev.label=label;
        return;
      }
      const item={at,label,state:e.state};
      if(e.call&&calls.size<320)calls.set(key,item);
      row.activity.push(item);
      if(row.activity.length>32)row.activity.splice(2,1);
    },
    receipt(r:ReviewResult) {
      const row=details.entries[r.id];if(!row)return;
      row.answer=clean(r.text||row.answer,12000);
      row.error=clean(r.error,1000);
      if(r.status==='completed' && !row.activity.some(a=>a.label==='已收到答复'))row.activity.push({at:Date.now()-start,label:'已收到答复'});
    },
    finish(review:ReturnType<typeof collectProposals>,end:string) {
      for(const [id,row] of Object.entries(details.entries)){
        if(end==='timeout' && (!row.error||row.error==='Stopped by host') && !row.activity.some(a=>a.label==='已收到答复'))
          row.error='达到 '+details.budget+' 秒上限，未正常收齐回执。';
        const queued=row.files;
        const held=review?.held?.find(c=>c.source===id);
        const rejected=review?.rejected.some(c=>c.source===id);
        row.files=review?.changes.filter(c=>c.sources.includes(id)).map(c=>({...preview(c),conflict:c.state==='conflict'}))??[];
        if(held)row.files=held.changes.map(c=>({...preview(c),held:true}));
        else if(!rejected&&!row.files.length&&queued.length)row.files=queued.map(c=>({...c,held:true}));
        if(rejected)row.error=[row.error,'文件申请未通过原文、路径或格式校验，等待主代理核对。'].filter(Boolean).join('\n');
      }
    }
  };
}
