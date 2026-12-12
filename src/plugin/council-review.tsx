import {useRef,useState} from 'react';
import {ArrowDownRight, ChevronDown} from 'lucide-react';
import {AgentIcon,AGENT_META} from '../renderer/components/AgentIcon';
import {PHASE_LABEL,STANCE_META} from '../renderer/components/CouncilMeta';
import {names,seconds,type Board} from './board';
import {RichText,Copy} from './track-flow';
import type {Details} from './details';

/** Read-only comparison. Excerpts stay in the panel unless the user copies them.
 * No actions, external links, tool calls or changes to an approval selection. */
export function CouncilReview({board,details,inspect}:{
  board:Board;details:Details;inspect:(member:number,round:number)=>void;
}){
  const [member,choose]=useState(0);
  const [selected,select]=useState<string[]>([]);
  const [preview,show]=useState(false);
  const previewText=useRef<HTMLTextAreaElement>(null);
  const rows=board.lanes.flatMap((lane,i)=>lane.phases.map((phase,round)=>{
    const id=(round+1)+'.'+(i+1), row=details.entries[id];
    const title=round===0?PHASE_LABEL.propose:PHASE_LABEL.critique;
    const stance=phase.stance?STANCE_META[phase.stance].label:'';
    return {id,member:i,round,phase,row,title,stance,
      heading:'TRK '+String(i+1).padStart(2,'0')+' · '+AGENT_META[lane.agent].short+' · '+title+(stance?' · '+stance:''),
      available:phase.status==='completed'&&!!row?.answer.trim()};
  }));
  const marked=rows.filter(r=>r.available&&selected.includes(r.id));
  const excerpt=['Tape 议会摘录（成员意见，未经主代理核验，不代表执行授权）',
    ...marked.map(r=>r.heading+'\n'+r.row.answer.split('\n').map(line=>'> '+line).join('\n'))].join('\n\n');
  return <section className="round-review" aria-label="对照成员两轮答复">
    <div className="line review-pick" role="group" aria-label="选择对照成员">
      {board.lanes.map((lane,i)=><button key={i} aria-pressed={member===i} onClick={()=>choose(i)}>
        <AgentIcon agent={lane.agent} size={13}/>{AGENT_META[lane.agent].short} {String(i+1).padStart(2,'0')}
      </button>)}
    </div>
    <div className="review-pair">
      {rows.filter(r=>r.member===member).map(({id,round,phase,row,title,stance,available,heading})=>
        <section className="review-answer" key={id}>
          <div className="line"><b>{title}</b>
            {stance&&<span className={'stance '+phase.stance}>{stance}</span>}
            <span className="push"/>
            <button title="定位到成员轨道" onClick={()=>inspect(member,round)}>查看轨道<ArrowDownRight size={12}/></button>
          </div>
          <div className="line review-meta">{names[phase.status]}
            {phase.ms>0&&<time>{seconds(phase.ms)}</time>}
            {phase.reads!==undefined&&<span>读取 {phase.reads}</span>}
            {phase.tokens!==undefined&&<code>{phase.tokens.toLocaleString('en-US')} tokens</code>}
          </div>
          {row?.error&&<div className="flow-error">{row.error}</div>}
          {row?.answer?<div className="review-body" role="region" aria-label={heading} tabIndex={0}><RichText text={row.answer}/></div>
            :!row?.error&&<div className="sub">{phase.status==='skipped'?'该成员未进入此轮':phase.status==='waiting'?'等待前一轮答复':'暂无答复正文'}</div>}
          {available&&<label className="excerpt-choice"><input type="checkbox" checked={selected.includes(id)}
            aria-label={'摘录 '+heading} onChange={e=>{const checked=e.target.checked;
              select(prev=>checked?[...prev,id]:prev.filter(v=>v!==id));
            }}/>加入摘录</label>}
        </section>)}
    </div>
    {marked.length>0&&<>
      <div className="line excerpt-actions">
        <button aria-expanded={preview} onClick={()=>show(!preview)}>已选 {marked.length} 条<ChevronDown size={12} className={preview?'up':''}/></button>
        <button onClick={()=>{select([]);show(false);}}>清空</button><span className="push"/>
        <Copy text={excerpt} name="复制摘录" onDenied={()=>{
          show(true);
          requestAnimationFrame(()=>previewText.current?.select());
        }}/>
      </div>
      {preview&&<textarea ref={previewText} aria-label="所选摘录" value={excerpt} readOnly rows={6} onFocus={e=>e.currentTarget.select()}/>}
      <small>仅摘录勾选的答复，不发送给模型，也不授权执行。</small>
    </>}
  </section>;
}
