import { closeSync, createReadStream, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { ExternalAgentThread } from '../../shared/types';
import type { ExternalThreadPreviewMessage } from '../discovery';
import { wireObject, wireText } from '../native-turn';
import { isClaudeSessionId } from './claude-adapter';

interface SessionFile {
  path: string;
  id: string;
  modified: number;
  size: number;
}

const MAX_HISTORY_BYTES = 96 * 1024 * 1024;
const METADATA_BYTES = 128 * 1024;

function historyFiles(onlyId?: string): SessionFile[] {
  const root = resolve(process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude'), 'projects');
  const files: SessionFile[] = [];
  try {
    if (!lstatSync(root).isDirectory()) return [];
    for (const directory of readdirSync(root, { withFileTypes: true })) {
      if (!directory.isDirectory()) continue;
      const folder = join(root, directory.name);
      try {
        const names = onlyId ? [onlyId + '.jsonl'] : readdirSync(folder);
        for (const name of names) {
          const id = basename(name, '.jsonl');
          if (!name.endsWith('.jsonl') || !isClaudeSessionId(id)) continue;
          const path = join(folder, name);
          try {
            const info = lstatSync(path);
            if (info.isFile()) files.push({ path, id, modified: info.mtimeMs, size: info.size });
          } catch { /* A session may have been moved or pruned. */ }
        }
      } catch { /* An unreadable project must not hide the other sessions. */ }
    }
  } catch { return []; }
  return files.sort((a, b) => b.modified - a.modified);
}

function record(line: string): Record<string, unknown> {
  try { return wireObject(JSON.parse(line)); } catch { return {}; }
}

function historyMessage(row: Record<string, unknown>): ExternalThreadPreviewMessage | undefined {
  if (row.isSidechain || row.isMeta || row.isVisibleInTranscriptOnly) return;
  const role = row.type;
  if (role !== 'user' && role !== 'assistant') return;
  const content = wireObject(row.message).content;
  const text = typeof content === 'string' ? content : Array.isArray(content)
    ? content.map(wireObject).filter((block) => block.type === 'text').map((block) => wireText(block.text)).join('\n')
    : '';
  if (!text.trim() || /^<(?:local-command|command-name|system-reminder)\b/i.test(text.trim())) return;
  return { role, text, createdAt: wireText(row.timestamp) || undefined };
}

function readMetadata(file: SessionFile): ExternalAgentThread | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file.path, 'r');
    const buffer = Buffer.alloc(Math.min(file.size, METADATA_BYTES));
    const count = readSync(fd, buffer, 0, buffer.length, 0);
    let cwd: string | undefined;
    let firstPrompt = '';
    for (const line of buffer.subarray(0, count).toString('utf8').split(/\r?\n/)) {
      const row = record(line);
      if (row.sessionId !== file.id || row.isSidechain) continue;
      const directory = wireText(row.cwd);
      if (!cwd && isAbsolute(directory)) cwd = directory;
      const message = historyMessage(row);
      if (message?.role === 'user') firstPrompt ||= message.text.trim();
      if (firstPrompt && cwd) break;
    }
    if (!firstPrompt) return;
    return {
      agent: 'claude', id: file.id, cwd, title: firstPrompt.replace(/\s+/g, ' ').slice(0, 100),
      updatedAt: new Date(file.modified).toISOString(),
    };
  } catch { return; }
  finally { if (fd !== undefined) closeSync(fd); }
}

export function listClaudeSessions(): ExternalAgentThread[] {
  const files = new Map<string, SessionFile>();
  for (const file of historyFiles()) {
    if (!files.has(file.id)) files.set(file.id, file);
    if (files.size === 120) break;
  }
  return [...files.values()].map(readMetadata).filter((thread): thread is ExternalAgentThread => Boolean(thread));
}

export async function readClaudeHistory(id: string): Promise<ExternalThreadPreviewMessage[]> {
  if (!isClaudeSessionId(id)) throw new Error('无效的 Claude 会话标识。');
  const file = historyFiles(id)[0];
  if (!file) throw new Error('没有找到该 Claude 本机会话。');
  if (file.size > MAX_HISTORY_BYTES) throw new Error('该 Claude 对话超过本地导入大小限制。');
  const stream = createReadStream(file.path, { start: 0, end: Math.max(0, file.size - 1), encoding: 'utf8' });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  const seen = new Set<string>();
  const messages: ExternalThreadPreviewMessage[] = [];
  try {
    for await (const line of lines) {
      const row = record(line);
      if (row.sessionId !== id) continue;
      const message = historyMessage(row);
      const uuid = wireText(row.uuid);
      if (!message || (uuid && seen.has(uuid))) continue;
      if (uuid) seen.add(uuid);
      messages.push(message);
    }
    return messages;
  } finally {
    lines.close();
    stream.destroy();
  }
}
