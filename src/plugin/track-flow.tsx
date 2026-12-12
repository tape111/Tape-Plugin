import {useEffect,useRef,useState} from 'react';
import {Check, ChevronDown, Copy as CopySymbol, FilePlus2, FilePenLine, CircleAlert, Terminal, ListChecks} from 'lucide-react';
import {seconds} from './board';
import type {DetailEntry,DetailFile} from './details';

export function Copy({text,name='复制',onDenied}:{text:string;name?:string;onDenied?:()=>void}) {
  const [label,set]=useState('');
  const timer=useRef<number|undefined>(undefined);
  useEffect(()=>{set('');return ()=>window.clearTimeout(timer.current);},[text]);
  const copy=async()=>{
    window.clearTimeout(timer.current);
    try{await navigator.clipboard.writeText(text);set('已复制');}
    catch{set('请选中文本复制');onDenied?.();}
    timer.current=window.setTimeout(()=>set(''),2000);
  };
  return <button className="copy" onClick={copy} aria-live="polite"><CopyIcon/>{label||name}</button>;
}
function CopyIcon(){return <CopySymbol size={12}/>}
export function RichText({text}:{text:string}) {
  return <div className="wb-track-output">{text.split(/\x60\x60\x60/).map((part,i)=>i%2
    ? <pre key={i}>{part.replace(/^[a-zA-Z0-9_-]*\n/,'')}</pre>
    : <div key={i}>{part.split('\n').map((line,j)=>{
      const title=/^#{1,4}\s/.test(line);
      return <div key={j} className={title?'title-line':line?'':'gap-line'}>{line.replace(/^#{1,4}\s+/,'').replace(/^[-*] /,'• ').split(/(\x60[^\x60]+\x60|\*\*[^*]+\*\*)/).map((s,k)=>
        s.startsWith('`')&&s.endsWith('`')?<code key={k}>{s.slice(1,-1)}</code>:s.startsWith('**')&&s.endsWith('**')?<strong key={k}>{s.slice(2,-2)}</strong>:s)}</div>
    })}</div>)}</div>;
}
export function TaskText({text,noun='任务'}:{text:string;noun?:string}){
  const [all,set]=useState(false);
  const label=useRef<HTMLSpanElement>(null);
  const [clipped,setClipped]=useState(false);
  useEffect(()=>{
    const element=label.current;
    if(!element||all)return;
    const measure=()=>setClipped(element.scrollHeight>element.clientHeight+1);
    const observer=new ResizeObserver(measure);
    observer.observe(element);measure();
    return ()=>observer.disconnect();
  },[all,text]);
  return <div className="task-text"><span ref={label} className={all?'':'clamped'}>{text}</span>
    {(all||clipped)&&<button aria-expanded={all} onClick={()=>set(!all)}>{all?'收起':'展开'+noun}<ChevronDown size={12} className={all?'up':''}/></button>}</div>;
}

export const fileAction=(f:DetailFile)=>f.held?'暂存待复核':f.conflict?'存在冲突':f.before===null?'新建':'更新';

// A worker can send a whole method for a one-line fix. Trim matching edges
// in linear time, keeping the original snippets available on demand.
function SnippetDiff({file:f}:{file:DetailFile}){
  const [all,setAll]=useState(false);
  const before=f.before===null?[]:f.before.split('\n'),after=f.after===''?[]:f.after.split('\n');
  const clipped=[f.before,f.after].some(t=>t?.endsWith('…（截断）'));
  const limit=clipped?0:Math.min(before.length,after.length);
  let head=0,tail=0;
  while(head<limit && before[head]===after[head])head++;
  while(head+tail<limit && before.at(-1-tail)===after.at(-1-tail))tail++;
  const context=(lines:string[])=>lines.length>0&&<pre className="unchanged">{lines.map(x=>'  '+x).join('\n')}</pre>;
  const changed=(lines:string[],sign:string)=>lines.length>0&&<pre className={sign==='+'?'plus':'minus'}>{lines.map(x=>sign+' '+x).join('\n')}</pre>;
  const action=f.held?'轮次未完成，不可直接执行':f.conflict?'存在备选改动，需核对':'改动预览 · 提交时未写入';
  return <>
    <div className="line flow-head">{action}<span className="push"/>
      {!clipped&&f.after!==''&&<Copy text={f.after} name="复制新片段"/>}
    </div>
    {clipped&&<div className="issue">片段已截断，请在主代理中核对完整内容。</div>}
    {(head>2||tail>2)&&<button aria-expanded={all} className="more-text context-toggle" onClick={()=>setAll(!all)}>
      {all?'收起相同的行':'显示另外 '+(Math.max(0,head-2)+Math.max(0,tail-2))+' 行上下文'}<ChevronDown size={12} className={all?'up':''}/>
    </button>}
    {context(before.slice(all?0:Math.max(0,head-2),head))}
    {changed(before.slice(head,before.length-tail),'−')}
    {changed(after.slice(head,after.length-tail),'+')}
    {context(before.slice(before.length-tail,all?undefined:before.length-tail+2))}
  </>;
}

export function TrackFlow({row,running,elapsed,focus}:{row:DetailEntry;running:boolean;elapsed:number;focus:boolean}){
  const [timeline,showTimeline]=useState(false);
  const [full,showFull]=useState(false);
  const age=Math.max(0,elapsed-row.last);
  const steps=timeline?row.activity:row.activity.slice(-3);
  return <div className="wb-track-flow">
    {row.task&&<TaskText text={row.task}/>}
    {!!row.activity.length&&<div className="record">
      <button aria-expanded={timeline} className="line flow-head" onClick={()=>showTimeline(!timeline)}>
        <Terminal size={13}/>运行记录 <small>{row.activity.length}</small><span className="push"/>
        {row.activity.length>3&&<small>{timeline?'收起':'展开全部'}</small>}<ChevronDown size={12} className={timeline?'up':''}/>
      </button>
      <ol className="wb-track-timeline">{steps.map((a,i)=><li key={i} className={'wb-track-event status-'+a.state}>
        <time>{seconds(a.at)}</time>{a.state==='error'?<CircleAlert size={11}/>:a.state==='running'?<i className="busy-dot"/>:<Check size={11}/>}
        <span>{a.label}</span>
      </li>)}</ol>
    </div>}
    {running&&<div role="status" className={'waiting'+(age>20000?' slow':'')}>
      <i className="busy-dot"/>{row.files.length?'已收到文件，等待最终答复':row.answer?'正在接收答复':row.activity.length?'等待引擎返回新内容':'正在启动引擎'}
      {age>=5000&&row.activity.length>0?' · '+Math.floor(age/1000)+' 秒无新回执':''}</div>}
    {row.error&&<div className="flow-error"><CircleAlert size={13}/>{row.error}</div>}
    {row.answer&&<div className="response">
      <div className="line flow-head"><ListChecks size={14}/>成员答复<span className="push"/><Copy text={row.answer}/></div>
      <RichText text={full||focus?row.answer:row.answer.slice(0,520)}/>
      {row.answer.length>520&&!focus&&<button className="more-text" onClick={()=>showFull(!full)}>{full?'收起':'查看完整答复'}</button>}
    </div>}
    {row.files.map((f,i)=><details key={f.path+i} className="diff" data-file-index={i}>
      <summary>{f.before===null?<FilePlus2 size={14}/>:<FilePenLine size={14}/>}<b>{f.path}</b>
        <span className="push"/><small className={f.conflict||f.held?'issue':''}>{fileAction(f)}</small><ChevronDown size={13}/></summary>
      <SnippetDiff file={f}/>
    </details>)}
  </div>;
}
