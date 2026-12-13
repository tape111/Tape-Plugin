import {useEffect, useRef, useState, type CSSProperties} from 'react';
import {ChevronDown, Columns2, Grid2X2, Maximize2, Minimize2, Rows2, ShieldCheck, Square,
  FileText, CircleAlert, GitBranch, Clock3, Layers, PanelTop, Check} from 'lucide-react';
import {AgentIcon, AGENT_META} from '../renderer/components/AgentIcon';
import {TapeLogo} from '../renderer/components/TapeLogo';
import {PHASE_LABEL,STANCE_META,formatDuration} from '../renderer/components/CouncilMeta';
import {MiniReel, TrackProgressLine} from '../renderer/components/Reel';
import {TaskSignal, trackSignal} from '../renderer/components/TaskSignal';
import {names, seconds, councilNotice, phaseReason, type Board, type Phase} from './board';
import {TaskText,TrackFlow,fileAction} from './track-flow';
import {CouncilReview} from './council-review';
import type {Details,DetailEntry} from './details';

type Lane=Board['lanes'][number];
const layouts=[['single','单轨',Square],['stack','上下排开',Rows2],['columns','左右对照',Columns2],['grid','多格轨道',Grid2X2]] as const;
type Layout=typeof layouts[number][0];
const votes=STANCE_META;
const endNames={running:'运行中',completed:'回执已收齐',partial:'部分完成',failed:'未完成',timeout:'已超时',canceled:'已停止'};
export const clock=(ms:number,date=false)=>new Date(ms).toLocaleString('zh-CN',{
  ...(date?{month:'2-digit',day:'2-digit'}:{}),hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
export const modeName=(b:Board)=>b.mode==='lead'?'Lead 分工':b.mode==='meeting'?'Meeting 会议':'Council 议会';
export const endLabel=(b:Board)=>endNames[b.end];
const issue=(p:Phase)=>['failed','rate_limited','skipped','canceled'].includes(p.status)||p.evidence==='partial'||p.evidence==='blocked';
const phaseLabel=(council:boolean,i:number)=>council?(i===0?PHASE_LABEL.propose:PHASE_LABEL.critique):'成员任务';
function outcome(p:Phase,l:Lane){
  if(p.reasonCode||p.declaredOutcome)return phaseReason(p);
  if(p.status==='skipped')return l.dependsOn?.length?'前置任务未完成，跳过本轨':'未进入本轮评议';
  if(p.status==='waiting')return '等待派发';
  if(p.status==='queued')return l.dependsOn?.length?'等待前置任务':'等待可用成员';
  if(p.status==='running')return '正在执行只读任务';
  if(p.status==='rate_limited')return '额度受限，未取得有效答复';
  if(p.status==='canceled')return '任务已停止';
  if(p.status==='failed')return p.evidence==='blocked'?'操作受阻':'未取得完整答复';
  if(p.evidence==='partial')return '仅收到部分答复';
  if(p.evidence==='blocked')return '操作受阻';
  if(p.evidence==='verified')return '已取得读取回执';
  if(p.evidence==='reported')return '成员自述，无读取回执';
  return '已收到答复';
}
function State({phase:p,lane:l}:{phase:Phase;lane:Lane}){
  if(p.status==='skipped'||p.status==='waiting')return <span className="sub">{p.status==='skipped'?'已跳过':'未开始'}</span>;
  return <TaskSignal agent={l.agent} state={trackSignal(p.status,false,p.evidence)} showLabel/>;
}
const label=(l:Lane,i:number)=>'TRK '+String(i+1).padStart(2,'0')+' · '+AGENT_META[l.agent].short;
const number=(n:number)=>n.toLocaleString('en-US');
function LaneCard({lane:l,index,round,focus,onFocus,expanded,toggle,council,row,elapsed,board,inspect}:{
  board:Board;inspect:(member:number,round:number)=>void;
  row?:DetailEntry;elapsed:number;
  lane:Lane;index:number;round:number;focus:boolean;onFocus:()=>void;expanded:boolean;toggle:()=>void;council:boolean;
}){
  const p=l.phases[round], running=p.status==='running', meta=AGENT_META[l.agent];
  const endRound=round===l.phases.length-1;
  const meeting=board.mode==='meeting';
  const turn=meeting?'第 '+(index+1)+' 位发言':phaseLabel(council,round);
  const status=p.status==='waiting'?'queued':p.status==='skipped'?'canceled':p.status;
  const action=focus?'恢复多轨':'聚焦此轨';
  return <section className={'wb-track-card agent-'+l.agent+' status-'+p.status} data-lane={index} tabIndex={-1}
    aria-label={label(l,index)} style={{'--track-accent':meta.colorVar} as CSSProperties}>
    <TrackProgressLine running={running}/>
    <header className="wb-track-head" onDoubleClick={e=>{if(!(e.target as Element).closest('button'))onFocus();}}>
      <span className="wb-track-engine"><AgentIcon agent={l.agent} size={15} animated={running}/>{meta.short}</span>
      <span className="index">TRK {String(index+1).padStart(2,'0')}</span>
      <span className="push"/><State phase={p} lane={l}/>
      <button className="focus" onClick={onFocus} title={action} aria-label={action+' '+label(l,index)}>
        {focus?<Minimize2 size={13}/>:<Maximize2 size={13}/>}
      </button>
    </header>
    <button className="content" onClick={toggle} aria-expanded={expanded} aria-label={'展开或收起 '+label(l,index)+' 详情'}>
      <span className="line"><MiniReel status={status}/><b>{!council&&!meeting&&row?.model?row.model:turn}</b>
        {p.stance&&<span className={'stance '+p.stance}>{votes[p.stance].label}</span>}
        <span className="push"/>{p.ms>0&&<time>{formatDuration(p.ms)}</time>}<ChevronDown size={14} className={expanded?'up':''}/>
      </span>
      {(!row||issue(p)||!running&&!row.answer)&&<span className={'note'+(issue(p)?' issue':'')}>{meeting&&p.status==='waiting'?'等待发言':meeting&&p.status==='skipped'?'未发言':outcome(p,l)}</span>}
      {row?.model&&(council||meeting)&&<span className="note">{row.model}</span>}
    </button>
    {!!l.dependsOn?.length&&<div className="dependencies"><GitBranch size={12}/>依赖 {l.dependsOn.map(n=>{
      const upstream=board.lanes[n-1];
      return <button key={n} className={issue(upstream.phases[0])?'issue':''}
        onClick={()=>inspect(n-1,0)} title="查看前置任务">{label(upstream,n-1)} · {names[upstream.phases[0].status]}</button>;
    })}</div>}
    {expanded&&<div className="detail">
      {l.phases.map((q,n)=><div key={n} className={'line'+(n===round?' selected':'')}>
        <span className="round-dot"/>{meeting?turn:phaseLabel(council,n)}<span className="push"/><State phase={q} lane={l}/>
        {q.ms>0&&<time>{formatDuration(q.ms)}</time>}
      </div>)}
      {p.reads!==undefined&&<div className="line"><FileText size={12}/>读取成功 {p.reads} · 其他工具 {p.tools??0} · 异常 {p.errors??0}</div>}
      {p.tokens!==undefined&&<div className="line">用量回执<span className="push"/><code>{number(p.tokens)} tokens</code></div>}
      {p.stance&&<small>评议立场不授予操作权限。</small>}
    </div>}
    {row&&<TrackFlow key={round} row={row} elapsed={elapsed} running={running} focus={focus}/>}
    <footer className="line"><span className="access">只读</span>
      {endRound&&!!l.changes&&<span className="positive">{l.submission==='native'?'工具提交':l.submission==='fallback'?'兼容导入':'建议'} · {l.changes} 项</span>}
      {endRound&&!!l.rejected&&<span className="issue">建议需复核</span>}
      {endRound&&!!l.held&&<span className="issue">暂存 {l.held} 项</span>}
      {endRound&&!!l.conflicts&&<span className="issue">冲突 {l.conflicts} 项</span>}
      <span className="push"/>{p.tokens!==undefined&&<code>{number(p.tokens)} tokens</code>}
    </footer>
  </section>;
}

function initial(key:string,local:boolean){
  if(local)try{return JSON.parse(sessionStorage.getItem(key)??'null')??{};}catch{}
  return {};
}
export function Workbench({board:b,source,local,details}:{board:Board;source:string;local:boolean;details?:Details}){
  const deck=useRef<HTMLDivElement>(null);
  const key='tape-v3-'+b.runId;
  const [saved]=useState(()=>initial(key,local));
  const [layout,setLayout]=useState<Layout>(layouts.find(x=>x[0]===saved?.layout)?.[0]??'stack');
  const [chosen,setChosen]=useState<number|undefined>(saved?.chosen===0||saved?.chosen===1?saved.chosen:undefined);
  const [focused,focus]=useState<number|undefined>(Number.isInteger(saved?.focused)?saved.focused:undefined);
  const [single,pick]=useState<number>(Number.isInteger(saved?.single)?saved.single:0);
  const [opened,expand]=useState<number[]>(Array.isArray(saved?.opened)?saved.opened:[]);
  const [onlyIssues,filter]=useState(saved?.onlyIssues===true);
  const [summary,setSummary]=useState(saved?.summary===true);
  const [compare,setCompare]=useState(saved?.compare===true);
  useEffect(()=>{if(local)try{sessionStorage.setItem(key,JSON.stringify({layout,chosen,focused,single,opened,onlyIssues,compare,summary}));}catch{}},
    [local,key,layout,chosen,focused,single,opened,onlyIssues,compare,summary]);
  const council=b.mode==='discussion';
  const meeting=b.mode==='meeting';
  const last=council&&b.lanes.some(l=>!['waiting','skipped'].includes(l.phases[1].status))?1:0;
  const round=council?(chosen??last):0;
  const phases=b.lanes.flatMap(l=>l.phases);
  const returned=phases.filter(p=>p.status==='completed').length;
  const total=phases.reduce((n,p)=>n+(p.tokens??0),0);
  const files=b.lanes.flatMap((lane,i)=>lane.phases.flatMap((_,r)=>
    details?.entries[(r+1)+'.'+(i+1)]?.files.map((file,j)=>({file,i,r,j}))??[]));
  const held=Math.max(files.filter(f=>f.file.held).length,b.lanes.reduce((n,l)=>n+(l.held??0),0));
  const requiresAttention=(lane:Lane,i:number)=>!!lane.rejected||!!lane.held||!!lane.conflicts||lane.phases.some(issue)||
    files.some(f=>f.i===i&&(f.file.conflict||f.file.held));
  const errors=b.lanes.filter(requiresAttention).length;
  const filtered=!!(errors&&onlyIssues);
  const indices=b.lanes.map((_,i)=>i).filter(i=>!filtered||requiresAttention(b.lanes[i],i));
  const active=indices.includes(single)?single:indices[0];
  const selected=focused!==undefined&&indices.includes(focused)?focused:undefined;
  const visible=selected!==undefined?[selected]:layout==='single'?[active]:indices;
  const running=b.end==='running';
  const approval=b.proposals?b.proposals+' 项修改建议':b.rejected||held?'建议需复核':running?'等待成员回执':'本轮无修改建议';
  const showIssue=b.conflicts>0||b.rejected>0||held>0;
  const inspect=(member:number,phase:number,fileIndex?:number)=>{
    filter(false);
    if(council)setChosen(phase);
    if(layout==='single')pick(member);
    if(focused!==undefined)focus(member);
    requestAnimationFrame(()=>{
      const lane=deck.current?.querySelector<HTMLElement>('[data-lane="'+member+'"]');
      const file=fileIndex===undefined?null:lane?.querySelector<HTMLDetailsElement>('[data-file-index="'+fileIndex+'"]');
      if(file)file.open=true;
      const target=file?.querySelector('summary')??lane;
      target?.focus({preventScroll:true});
      target?.scrollIntoView({block:'start'});
    });
  };
  return <div className="wb-tracks">
    <div className="toolbar">
      <span className="group" role="group" aria-label="磁带轨排布">{layouts.map(([value,text,Icon])=>
        <button key={value} title={text} aria-label={text} aria-pressed={layout===value} onClick={()=>{setLayout(value);focus(undefined);}}><Icon size={15}/></button>)}</span>
      <span className="push"/>
      {!!errors&&<button className="issues" aria-pressed={filtered} onClick={()=>{filter(!filtered);focus(undefined);}}>
        <CircleAlert size={13}/>{filtered?'显示全部':'异常 '+errors}</button>}
    </div>
    <section className="wb-master-banner">
      <button className="line master" aria-expanded={summary} onClick={()=>setSummary(!summary)}>
        <span className="master-icon"><TapeLogo size={18}/></span>
        <b>{council?'议会主轨':meeting?'接力会议':'主轨'}</b>
        <span className="sub">{endLabel(b)}</span><span className="push"/>
        <time>{seconds(b.elapsed)}</time><ChevronDown size={14} className={summary?'up':''}/>
      </button>
      {details&&<TaskText text={details.task}/>}
      {meeting&&<nav className="subtabs" aria-label="发言顺序">{b.lanes.map((lane,i)=>
        <button key={i} onClick={()=>inspect(i,0)} aria-current={lane.phases[0].status==='running'?'step':undefined}
          title={'第 '+(i+1)+' 位发言 · '+names[lane.phases[0].status]}>
          {i+1} · {AGENT_META[lane.agent].short} <State phase={lane.phases[0]} lane={lane}/>
        </button>)}</nav>}
      {meeting&&details&&!details.host&&!running&&<small>等待主代理整理会议纪要</small>}
      {details?.host&&<div className="host-result">
        <b>{meeting?'会议纪要 · 主代理':'主代理回执'}</b><TaskText text={details.host.summary} noun={meeting?'纪要':'回执'}/>
        {details.host.checks&&<div className="host-checks"><FileText size={13}/>{details.host.checks}</div>}
      </div>}
      <div className="line counts"><span>回执 <b>{returned} / {phases.length}</b></span>
        {!!total&&<code>{number(total)} tokens</code>}<span className="push"/><span>{b.lanes.length} 位成员</span></div>
      <div className="rail">{phases.map((p,i)=><i key={i} className={p.status}/>)}</div>
      {!!files.length&&<details className="file-index">
        <summary className="line"><FileText size={13}/>文件修改建议 <b>{new Set(files.map(f=>f.file.path)).size}</b>
          <span className="push"/>{!!held&&<span className="issue">暂存 {held}</span>}
          {!!b.conflicts&&<span className="issue">冲突 {b.conflicts}</span>}<ChevronDown size={13}/></summary>
        {files.map(({file:f,i,r,j})=><button className="line" key={i+'-'+r+'-'+j} onClick={()=>inspect(i,r,j)}>
          <span className="index">{label(b.lanes[i],i)}</span>
          <span className="file-path">{f.path}</span>
          <span className={f.held||f.conflict?'issue':'positive'}>{fileAction(f)}</span>
        </button>)}
      </details>}
      {summary&&<div className="detail">
        <div className="line">读取有回执 {phases.filter(p=>p.evidence==='verified').length} · 仅自述 {phases.filter(p=>p.evidence==='reported').length}</div>
        <div className="line">用量已报 {phases.filter(p=>p.tokens!==undefined).length} / {phases.length} · 跳过 {phases.filter(p=>p.status==='skipped').length}</div>
        <small>主代理负责汇总、审批和执行。仅统计已返回的用量。{details?'本轮上限 '+details.budget+' 秒。':''}</small>
      </div>}
    </section>
    {council&&<section className="council">
      <div className="rounds" role="group" aria-label="切换运行轮次">
        {[0,1].map(n=><button key={n} aria-pressed={round===n} onClick={()=>setChosen(n)}>
          {n?'02 交叉质询':'01 独立提案'} <small>{b.lanes.filter(l=>l.phases[n].status==='completed').length}/{b.lanes.length}</small></button>)}
      </div>
      <div className="line compare-row"><button className="compare" aria-expanded={compare} onClick={()=>setCompare(!compare)}>
        <Columns2 size={13}/>结果对照<ChevronDown size={12} className={compare?'up':''}/></button>
        <span className="push"/>{round===1&&<div className="vote-line">{(['approve','amend','object'] as const).map(v=><span className={'stance '+v} key={v}>{votes[v].label} {b.lanes.filter(l=>l.phases[1].stance===v).length}</span>)}</div>}</div>
      {compare&&<div className="compare-table"><table>
        <thead><tr><th>成员</th><th>提案</th><th>质询</th><th>立场</th></tr></thead>
        <tbody>{b.lanes.map((l,i)=><tr key={i}>
          <th><button title={label(l,i)} onClick={()=>{filter(false);focus(i);setCompare(false);}}>
            <AgentIcon agent={l.agent} size={13}/>TRK {String(i+1).padStart(2,'0')}</button></th>
          {l.phases.map((p,n)=><td key={n}><State phase={p} lane={l}/></td>)}
          <td>{l.phases[1].stance?<span className={'stance '+l.phases[1].stance}>{votes[l.phases[1].stance].label}</span>:'—'}</td>
        </tr>)}</tbody>
      </table><small>只统计明确表态，未表态不计入赞成。</small>
        {details&&<CouncilReview board={b} details={details} inspect={inspect}/>}
      </div>}
      {councilNotice(b)&&<p className="warning">{councilNotice(b)}</p>}
    </section>}
    <div className="line section-title"><Layers size={13}/>{council?'议会成员':meeting?'成员发言':'子轨道'}<span className="push"/>
      {selected!==undefined&&<button onClick={()=>focus(undefined)}><Minimize2 size={12}/>恢复多轨</button>}
    </div>
    {layout==='single'&&selected===undefined&&<div className="subtabs">{indices.map(i=>
      <button key={i} aria-pressed={i===active} onClick={()=>pick(i)}><AgentIcon agent={b.lanes[i].agent} size={13}/>{label(b.lanes[i],i)}</button>)}</div>}
    <div className={'wb-track-grid '+(selected===undefined?layout:'focused')} ref={deck}>
      {visible.map(i=><LaneCard key={i} lane={b.lanes[i]} index={i} round={round} focus={selected===i}
        board={b} inspect={inspect}
        row={details?.entries[(round+1)+'.'+(i+1)]} elapsed={b.elapsed}
        onFocus={()=>focus(selected===i?undefined:i)} expanded={opened.includes(i)}
        toggle={()=>expand(old=>old.includes(i)?old.filter(n=>n!==i):[...old,i])} council={council}/>)}
    </div>
    <section className={'approval-dock'+(showIssue?' caution':'')}>
      <div className="line"><ShieldCheck size={16}/><b>主代理审批</b><span className="push"/>{approval}</div>
      {showIssue&&<div className="issue">{[b.conflicts&&('冲突 '+b.conflicts+' 项'),b.rejected&&('未通过 '+b.rejected+' 份'),held&&('暂存 '+held+' 项')].filter(Boolean).join(' · ')}</div>}
      <p>{details?.host?'本轮结果见主轨。成员回执与主代理执行结果分开记录。':showIssue?'冲突、暂存或未通过校验的操作不会自动提交审批。':b.proposals?'主代理核对范围，需要确认时合并为一张表单。':'子模型只读。执行结果以主代理回执为准。'}</p>
    </section>
    <footer className="line status"><PanelTop size={12}/>{source}<span className="push"/><Clock3 size={11}/>{clock(b.updated)}{!running&&<Check size={12}/>}</footer>
  </div>;
}
