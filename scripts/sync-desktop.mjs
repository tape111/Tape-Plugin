// Intentional, reviewed vendor import. Builds never require a desktop checkout.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
if (!process.argv[2]) throw Error('Pass the Tape repository path');
const renderer=resolve(process.argv[2],'src/renderer');
const dest=resolve(import.meta.dirname,'../src/renderer/components');
const read=file=>readFileSync(join(renderer,file),'utf8').replaceAll('\r\n','\n');
const save=(file,text)=>writeFileSync(join(dest,file),text.trimEnd()+'\n');
function part(source,start,end) {
  const a=source.indexOf(start), b=source.indexOf(end,a+start.length);
  if(a<0||b<a) throw Error('Desktop source changed. Check '+start);
  return source.slice(a,b).trimEnd()+'\n';
}
mkdirSync(dest,{recursive:true});
for(const name of ['TaskSignal','AgentIcon','TapeLogo']) save(name+'.tsx',read('components/'+name+'.tsx'));
const wb=read('components/WorkbenchPane.tsx');
save('Reel.tsx',`// From Tape WorkbenchPane. Exported here without the Electron workbench.
import type { LeadSubtask } from '../../shared/types';
import { useUiCopy } from '../utils/locale';
`+part(wb,'function MiniReel(', 'function TracksView(').replaceAll(/^function /gm,'export function '));
const css=read('styles.css'), ui=read('desktop-ui.css');
const palette=[':root {',":root[data-theme='light'] {"].map((selector,i)=>{
  const block=part(ui,selector,'\n}');
  const theme=css.split(/\n\}/)[i];
  const colors=theme.split('\n').filter(l=>/^  --(?:anti|codex|dsh|opencode|claude|accent-primary|warn|danger|bg-active|font-mono):/.test(l));
  if(colors.length<7) throw Error('Check original palette');
  return block+colors.join('\n')+'\n}\n';
});
save('desktop.css',['/* Extracted from Tape styles.css and desktop-ui.css */',...palette,
  part(css,'@keyframes tape-flow {','.tape-track-id {'),
  part(css,'@keyframes tapeReelSpin {','@keyframes codexActivityShimmer {'),
  part(css,'\n.agent-icon {','/* --- 4. Codex-style live activity'),
  part(css,'\n.wb-reel-wheel {','.wb-master-actions {'),
  part(ui,'\n.task-state {','.wb-track-retry-route {'),
  part(ui,'\n.task-signal {','.nav-rail-btn > .task-state'),
  part(ui,'.agent-icon--anti.is-animated :is(',":is(.agent-opencode, [data-engine='opencode'])"),
  part(ui,'@keyframes tape-float ','@keyframes tape-arrival '),
].join('\n'));
const drawer=read('components/CouncilCompareDrawer.tsx');
save('CouncilMeta.ts',`// Original Tape Council labels and receipt timing. No desktop-only actions.
import type { CouncilEntry } from '../../shared/types';
`+part(drawer,'const STANCE_META:', 'const STATUS_LABEL:').replace('const STANCE_META','export const STANCE_META')
  +part(drawer,'const PHASE_LABEL:', 'type CouncilConvergence').replace('const PHASE_LABEL','export const PHASE_LABEL')
  +part(drawer,'function formatDuration(', 'function formatTokens(').replace('function formatDuration','export function formatDuration'));
