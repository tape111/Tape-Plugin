import {useState} from 'react';
import {Check, ChevronDown, Copy as CopySymbol, FilePlus2, FilePenLine, CircleAlert, Terminal, ListChecks} from 'lucide-react';
import {seconds} from './board';
import type {DetailEntry} from './details';

function Copy({text}:{text:string}) {
  const [label,set]=useState('复制');
  const copy=async()=>{
    try{await navigator.clipboard.writeText(text);set('已复制');}
    catch{set('请选中文本复制');}
    setTimeout(()=>set('复制'),2000);
  };
  return <button className="copy" onClick={copy}><CopyIcon/>{label}</button>;
}
function CopyIcon(){return <CopySymbol size={12}/>}
function RichText({text}:{text:string}) {
  return <div className="wb-track-output">{text.split(/\x60\x60\x60/).map((part,i)=>i%2
    ? <pre key={i}>{part.replace(/^[a-zA-Z0-9_-]*\n/,'')}</pre>
    : <div key={i}>{part.split('\n').map((line,j)=>{
      const title=/^#{1,4}\s/.test(line);
      return <div key={j} className={title?'title-line':line?'':'gap-line'}>{line.replace(/^#{1,4}\s+/,'').replace(/^[-*] /,'• ').split(/(\x60[^\x60]+\x60|\*\*[^*]+\*\*)/).map((s,k)=>
        s.startsWith('`')&&s.endsWith('`')?<code key={k}>{s.slice(1,-1)}</code>:s.startsWith('**')&&s.endsWith('**')?<strong key={k}>{s.slice(2,-2)}</strong>:s)}</div>
    })}</div>)}</div>;
}
export function TaskText({text}:{text:string}){
  const [all,set]=useState(false);
  return <div className="task-text"><span className={all?'':'clamped'}>{text}</span>
    {text.length>70&&<button onClick={()=>set(!all)}>{all?'收起':'展开任务'}<ChevronDown size={12} className={all?'up':''}/></button>}</div>;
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
    {row.files.map((f,i)=><details key={f.path+i} className="diff">
      <summary>{f.before===null?<FilePlus2 size={14}/>:<FilePenLine size={14}/>}<b>{f.path}</b>
        <span className="push"/><small>{f.held?'暂存待复核':f.conflict?'存在冲突':f.before===null?'新建':'更新'}</small><ChevronDown size={13}/></summary>
      <div className="line flow-head">{f.held?'轮次未完成，不可直接执行':'改动预览 · 提交时未写入'}<span className="push"/><Copy text={f.after}/></div>
      {f.before!==null&&<pre className="minus">{f.before.split('\n').map(x=>'− '+x).join('\n')}</pre>}
      <pre className="plus">{f.after.split('\n').map(x=>'+ '+x).join('\n')}</pre>
    </details>)}
  </div>;
}
