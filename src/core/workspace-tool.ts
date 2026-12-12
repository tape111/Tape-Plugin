import { TAPE_VERSION } from '../shared/version';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

function wireObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export const WORKSPACE_TOOL = 'mcp__tape__workspace_action';

export interface WorkspaceToolEndpoint {
  type: 'http';
  readOnly?: boolean;
  review?: boolean;
  url: string;
  headers: Record<string, string>;
}

type Execute = (args: Record<string, unknown>, signal: AbortSignal) => Promise<{ text: string; failed: boolean }>;

export const readTool = {
  name: 'workspace_action',
  description: 'Read verified workspace facts. Supply exactly one option. An empty list or exists=false is a successful check. No writes, shell, or external paths.',
  inputSchema: {
    type: 'object',
    properties: {
      checkPath: { type: 'string', description: 'A literal workspace-relative path to check.' },
      listDirectory: { type: 'string', description: 'A workspace directory, e.g. ".". Returns up to 40 visible names.' },
    },
    additionalProperties: false,
  },
};

export const readToolHint = 'Tape workspace_action is read-only: checkPath or listDirectory. entries=[] and exists=false are valid results. Use native reads only if allowed.';

// This capability submits a batch to the parent and cannot invoke the desktop edit tool.
export const reviewTool = {
  ...readTool,
  description:'Check a path, list a directory, or send requestChanges for host review. Use exactly one option. No file writes, commands or permission grants.',
  inputSchema:{
    ...readTool.inputSchema,
    properties:{
      ...readTool.inputSchema.properties,
      requestChanges:{type:'array',minItems:1,maxItems:8,description:'Submit all proposed edits together. Use an exact before snippet, or null for creation.',
        items:{type:'object',additionalProperties:false,required:['path','before','after'],properties:{
          path:{type:'string'},before:{type:['string','null']},after:{type:'string'},
        }}},
    },
  },
};
export const reviewToolHint = 'Use Tape workspace_action with requestChanges for a single batch of proposed changes. The host reviews it separately. You cannot execute or grant permission. checkPath and listDirectory are independent read operations.';

const actionTool = {
  name: 'workspace_action',
  description: 'Use checkPath by itself to check whether a literal path exists in the current workspace. For edits and commands, Tape applies the task permissions, asks for approval when required, and returns the actual result. Do not repeat an already-applied or denied operation.',
  inputSchema: {
    type: 'object',
    properties: {
      ...readTool.inputSchema.properties,
      edits: { type: 'array', items: {
        type: 'object', required: ['path', 'before', 'after'], properties: {
          path: { type: 'string' }, before: { type: ['string', 'null'] }, after: { type: 'string' },
        },
      } },
      command: { type: 'object', required: ['command', 'writeScopes'], properties: {
        command: { type: 'string' }, cwd: { type: 'string' }, writeScopes: { type: 'array', items: { type: 'string' } },
      } },
    },
    additionalProperties: false,
  },
};

export class WorkspaceToolHost {
  private readonly jobs = new Map<string, { readOnly: boolean; review:boolean; key: string; controller: AbortController; run: Execute; busy: boolean; remaining: number }>();
  private readonly server = createServer(async (request, response) => {
    const job = this.jobs.get(request.url ?? '');
    if (!job || request.headers.authorization !== 'Bearer ' + job.key || request.headers.origin) {
      response.writeHead(404).end();
      return;
    }
    if (request.method !== 'POST') {
      response.writeHead(405).end();
      return;
    }
    response.setHeader('Cache-Control', 'no-store');
    const controller = new AbortController();
    response.once('close', () => {
      if (!response.writableFinished) controller.abort();
    });
    const signal = AbortSignal.any([job.controller.signal, controller.signal]);
    let id: unknown = null;
    const reply = (payload: Record<string, unknown>) => {
      if (response.destroyed) return;
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ jsonrpc: '2.0', id, ...payload }));
    };
    try {
      const chunks: Buffer[] = [];
      let length = 0;
      for await (const chunk of request) {
        length += chunk.length;
        if (length > 768 * 1024) {
          response.writeHead(413).end();
          return;
        }
        chunks.push(chunk);
      }
      const message = wireObject(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      if (message.jsonrpc !== '2.0') throw new Error('Invalid request');
      id = message.id;
      if (id === undefined) {
        response.writeHead(202).end();
        return;
      }
      if (message.method === 'initialize') {
        const supported = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
        const version = String(wireObject(message.params).protocolVersion ?? '');
        reply({ result: {
          protocolVersion: supported.includes(version) ? version : '2025-03-26',
          serverInfo: { name: 'Tape', version: TAPE_VERSION }, capabilities: { tools: {} },
        } });
      } else if (message.method === 'ping') reply({ result: {} });
      else if (message.method === 'tools/list') reply({ result: { tools: [job.review ? reviewTool : job.readOnly ? readTool : actionTool] } });
      else if (message.method === 'tools/call' && wireObject(message.params).name === actionTool.name) {
        if (job.busy || job.remaining <= 0 || signal.aborted) {
          reply({ result: { isError: true, content: [{ type: 'text',
            text: job.busy ? 'Wait for the current operation before requesting another.' : 'This task cannot perform more operations.' }] } });
          return;
        }
        const args = wireObject(wireObject(message.params).arguments);
        if (job.readOnly && (Object.keys(args).length !== 1 ||
            !(Object.hasOwn(args,'checkPath') || Object.hasOwn(args,'listDirectory') || (job.review && Object.hasOwn(args,'requestChanges'))))) {
          reply({ result: { isError:true, content:[{type:'text',text:'Read-only. Supply checkPath or listDirectory alone.'}] } });
          return;
        }
        job.remaining--;
        job.busy = true;
        try {
          const result = await job.run(args, signal);
          reply({ result: { isError: result.failed, content: [{ type: 'text', text: result.text }] } });
        } finally { job.busy = false; }
      } else reply({ error: { code: -32601, message: 'Unknown method' } });
    } catch {
      reply({ error: { code: -32603, message: 'Tape could not complete the operation. Check the operation receipt before retrying.' } });
    }
  });

  readonly ready:Promise<void>;
  constructor() {
    this.ready=new Promise(resolve=>{
      this.server.once('listening',()=>resolve());
      this.server.once('error',()=>resolve());
    });
    this.server.on('error', () => { /* Engines can use their normal proposal channel. */ });
    this.server.listen(0, '127.0.0.1');
    this.server.unref();
  }

  add(id: string, run: Execute, readOnly = false, review=false): WorkspaceToolEndpoint | undefined {
    const address = this.server.address() as AddressInfo | null;
    if (!address) return;
    const path = '/mcp/' + id;
    const key = randomBytes(32).toString('base64url');
    this.jobs.get(path)?.controller.abort();
    this.jobs.set(path, { readOnly, review:readOnly && review, key, controller: new AbortController(), run, busy: false, remaining: 16 });
    return { ...(readOnly ? {readOnly:true,...(review?{review:true}:{})} : {}), type: 'http', url: 'http://127.0.0.1:' + address.port + path, headers: { Authorization: 'Bearer ' + key } };
  }

  remove(id: string) {
    const path = '/mcp/' + id;
    const job = this.jobs.get(path);
    if (!job) return;
    this.jobs.delete(path);
    job.controller.abort();
  }

  close() {
    for (const job of this.jobs.values()) job.controller.abort();
    this.jobs.clear();
    this.server.close();
    this.server.closeAllConnections();
  }
}

export function acpWorkspaceTools(endpoint: WorkspaceToolEndpoint | undefined, capabilities: Record<string, unknown>) {
  if (!endpoint || wireObject(capabilities.mcpCapabilities).http !== true) return [];
  return [{
    type: endpoint.type, url: endpoint.url, name: 'tape',
    headers: Object.entries(endpoint.headers).map(([name, value]) => ({ name, value })),
  }];
}
