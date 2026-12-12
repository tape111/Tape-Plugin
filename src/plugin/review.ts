import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { AGENT_IDS, AGENT_LABELS } from '../shared/agents';
import { discoverManagedCodex, findLatestCodexExe } from '../core/detect';
import { EngineManager } from '../core/engine-manager';
import { parseHostPlan, runHostPlan } from '../core/host-review';
import { createLogger, redactText } from '../core/log';
import type { ScheduledTaskStateUpdate } from '../core/parallel-scheduler';

async function readPlan() {
  let body = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    body += chunk;
    if (body.length > 64000) throw new Error('Plan exceeds 64000 characters');
  }
  return parseHostPlan(JSON.parse(body.replace(/^\uFEFF/, '')));
}

// A local, script-free view. Only known engine labels and scheduler states are written here.
function trackView(plan: ReturnType<typeof parseHostPlan>) {
  const path = join(mkdtempSync(join(tmpdir(), 'tape-tracks-')), 'tracks.html');
  const states = new Map<string, string>();
  const start = Date.now();
  const paint = (finished = false) => {
    const rows = plan.workers.map(({agent},i) => {
      const lane = (round: number) => {
        const status = states.get(round + '.' + (i + 1)) ?? (finished ? 'skipped' : 'waiting');
        return `<span class="${status}">${status}</span>`;
      };
      return `<div><b>${AGENT_LABELS[agent]}</b>${lane(1)}${plan.mode === 'discussion' ? lane(2) : ''}</div>`;
    });
    writeFileSync(path, `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
      ${finished ? '' : '<meta http-equiv="refresh" content="2">'}<title>Tape · ${plan.mode}</title>
      <style>body{font:15px system-ui;background:#f7f8f5;color:#27463d;margin:8vh auto;padding:16px;max-width:760px}
      div{display:grid;grid-template-columns:1.3fr repeat(${plan.mode === 'discussion' ? 2 : 1},1fr);gap:8px;padding:16px 0;border-top:1px solid #dce2dc}
      span{border-left:3px solid #c5cec8;padding-left:8px}.completed{border-color:#098361}.failed,.rate_limited,.canceled{color:#a13928;border-color:currentColor}
      .running{border-color:#4975d5;background:#e8effa}small{color:#57685f}</style>
      <small>TAPE / ${plan.mode.toUpperCase()} · ${Math.round((Date.now()-start)/1000)}s · ${new Date().toLocaleTimeString()}</small>
      <h2>${finished ? '本轮已结束' : '协作进行中'}</h2><div><b>引擎</b>独立分析${plan.mode === 'discussion' ? '<b>交叉讨论</b>' : ''}</div>${rows.join('')}`);
  };
  paint();
  console.error('Tracks: ' + path);
  return { path, update(event: ScheduledTaskStateUpdate) { states.set(event.taskId, event.status); paint(); }, finish() { paint(true); } };
}

async function main() {
  const option = process.argv[2];
  if (process.argv.length > 3 || (option && !['--engines', '--tracks'].includes(option))) throw new Error('Use --engines or submit a JSON plan on stdin, optionally with --tracks');
  const plan = option === '--engines' ? undefined : await readPlan();
  const cwd = process.cwd();
  if (!findLatestCodexExe()) await discoverManagedCodex('');
  const root = tmpdir();
  const dataDir = mkdtempSync(join(root, 'tape-review-'));
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  let manager: EngineManager | undefined;
  let view: ReturnType<typeof trackView> | undefined;
  try {
    const hub = manager = new EngineManager({ appRoot: import.meta.dirname, defaultWorkspace: cwd, dataDir,
      initialConnectionMode: 'local', disableBackgroundServices: true, logToFile: false,
      // Normal shutdown of the shared engine manager logs a desktop cancellation warning.
      logger: createLogger('tape-plugin', { mirrorStderr: process.env.TAPE_PLUGIN_DEBUG === '1' }) });
    const config = hub.getConfig();
    for (const agent of AGENT_IDS) config.engines[agent].enabled = true;
    hub.saveConfig(config);
    const engines = hub.getEngineStatuses().map(({agent, installed, transport}) => ({
      agent, detected: !!installed && transport !== 'cli', transport,
    }));
    if (!plan) return { engines };
    for (const worker of plan.workers) {
      if (!engines.some(e => e.agent === worker.agent && e.detected)) throw new Error('Unavailable engine: ' + worker.agent);
    }
    const session = hub.createSession(cwd, plan.workers[0].agent);
    if (option === '--tracks') view = trackView(plan);
    const report = await runHostPlan(plan, cwd, (worker, prompt) =>
      hub.runHostReview(session.id, worker.agent, prompt, worker.model, controller.signal), controller.signal, view?.update);
    return { ...report, tracks: view?.path };
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    manager?.shutdown();
    view?.finish();
    if (dirname(dataDir) === root && basename(dataDir).startsWith('tape-review-')) {
      try { rmSync(dataDir, {recursive:true,force:true,maxRetries:3}); }
      catch { console.error('Temporary review data retained: ' + dataDir); }
    }
  }
}

try { console.log(JSON.stringify(await main())); }
catch (error) {
  console.log(JSON.stringify({ error: error instanceof SyntaxError ? 'Malformed JSON plan' : redactText(String(error)) }));
  process.exitCode = 1;
}
