import type {Board} from './board';
export type DetailFile={path:string;before:string|null;after:string;held?:boolean;conflict?:boolean};
export type DetailEntry={model:string;task:string;activity:{at:number;label:string;state?:string}[];
  answer:string;error:string;files:DetailFile[];last:number};
export type Details={runId:string;task:string;budget:number;entries:Record<string,DetailEntry>;host?:{summary:string;checks:string}};

// Validate local display data again inside the browser. No markup or executable actions.
export function readDetails(raw:unknown,b:Board):Details|undefined {
  const d=raw as Details;
  if(!d||d.runId!==b.runId || !d.entries)return;
  const cut=(s:unknown,n:number)=>typeof s==='string'?s.slice(0,n):'';
  const ms=(v:number)=>Number.isSafeInteger(v)&&v>=0?v:0;
  const out:Details={runId:b.runId,task:cut(d.task,1800),budget:ms(d.budget),entries:{}};
  if(d.host?.summary)out.host={summary:cut(d.host.summary,1800),checks:cut(d.host.checks,1000)};
  b.lanes.forEach((l,i)=>l.phases.forEach((_,j)=>{
    const id=(j+1)+'.'+(i+1);
    const row=d.entries[id];
    if(!row||!Array.isArray(row.activity)||!Array.isArray(row.files))return;
    out.entries[id]={model:cut(row.model,120),task:cut(row.task,1500),last:ms(row.last),
      answer:cut(row.answer,12000),error:cut(row.error,1000),
      activity:row.activity.slice(-32).map(e=>({at:ms(e?.at),label:cut(e?.label,180),state:cut(e?.state,12)})),
      files:row.files.slice(0,8).map(f=>({path:cut(f?.path,240),before:f?.before===null?null:cut(f?.before,4000),
        after:cut(f?.after,8000),held:f?.held===true,conflict:f?.conflict===true})),
    };
  }));
  return out;
}
