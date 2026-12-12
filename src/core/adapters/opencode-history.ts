import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdtemp, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ExternalAgentThread } from '../../shared/types';
import type { ExternalThreadPreviewMessage } from '../discovery';

async function fileStamp(path: string) {
  try {
    const info = await stat(path, { bigint: true });
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function fileDigest(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function readExternalDatabase<T>(read: (db: DatabaseSync) => T): Promise<T | undefined> {
  const data = join(process.env.XDG_DATA_HOME?.trim() || join(homedir(), '.local', 'share'), 'opencode');
  const override = process.env.OPENCODE_DB?.trim();
  if (override === ':memory:') return;
  const path = override && isAbsolute(override) ? override : join(data, override || 'opencode.db');
  if (!await fileStamp(path)) return;
  const wal = path + '-wal';
  const journal = path + '-journal';
  const scratch = await mkdtemp(join(tmpdir(), 'tape-opencode-import-'));
  const snapshot = join(scratch, 'opencode.db');
  // SQLite may update SHM when reading a live WAL. Only open the private copy.
  // Hashes catch changes on Windows even when an open writer hasn't updated mtime.
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const [mainBefore, walBefore, journalBefore] = await Promise.all([fileStamp(path), fileStamp(wal), fileStamp(journal)]);
      if (!mainBefore || journalBefore) continue;
      try {
        await copyFile(path, snapshot);
        if (walBefore) await copyFile(wal, snapshot + '-wal');
        else await rm(snapshot + '-wal', { force: true });
        const copies = [[path, snapshot], ...(walBefore ? [[wal, snapshot + '-wal']] : [])];
        let sameContents = true;
        for (const [source, copy] of copies) {
          if (await fileDigest(source) !== await fileDigest(copy)) {
            sameContents = false;
            break;
          }
        }
        const [mainAfter, walAfter, journalAfter] = await Promise.all([fileStamp(path), fileStamp(wal), fileStamp(journal)]);
        if (!sameContents || mainBefore !== mainAfter || walBefore !== walAfter || journalAfter) continue;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      const db = new DatabaseSync(snapshot, { readOnly: true });
      try { return read(db); }
      finally { db.close(); }
    }
    throw new Error('OpenCode 正在写入历史。请在当前写入结束后重试。');
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}

function timestamp(value: unknown): string | undefined {
  return typeof value === 'number' && value > 0 && value <= 8.64e15 ? new Date(value).toISOString() : undefined;
}

export async function listOpenCodeSessions(): Promise<ExternalAgentThread[]> {
  return await readExternalDatabase((db) => {
    const rows = db.prepare(`SELECT id,title,directory,time_updated,time_archived FROM session_v2
      ORDER BY time_updated DESC LIMIT 500`).all();
    return rows.flatMap((row): ExternalAgentThread[] => typeof row.id === 'string' ? [{
      agent: 'opencode', id: row.id, title: typeof row.title === 'string' && row.title || row.id,
      cwd: typeof row.directory === 'string' ? row.directory : undefined, updatedAt: timestamp(row.time_updated),
      ...(timestamp(row.time_archived) ? { archived: true } : {}),
    }] : []);
  }) ?? [];
}

export async function readOpenCodeHistory(sessionId: string): Promise<ExternalThreadPreviewMessage[]> {
  if (!/^[a-z0-9_-]{1,160}$/i.test(sessionId)) throw new Error('Invalid OpenCode session ID');
  const history = await readExternalDatabase((db) => {
    if (!db.prepare('SELECT 1 FROM session_v2 WHERE id = ?').get(sessionId)) return;
    const rows = db.prepare(`SELECT m.id, m.type, m.time_created, CASE WHEN m.type = 'user'
      THEN json_extract(m.data, '$.text') ELSE json_extract(p.data, '$.text') END AS text
      FROM session_message m LEFT JOIN session_part p
      ON m.type = 'assistant' AND p.message_id = m.id AND p.session_id = m.session_id AND p.type = 'text'
      WHERE m.session_id = ? AND m.type IN ('user', 'assistant') ORDER BY m.seq, p.ordinal`);
    const turns: ExternalThreadPreviewMessage[] = [];
    let lastId: unknown;
    let size = 0;
    for (const row of rows.iterate(sessionId)) {
      if (typeof row.text !== 'string' || !row.text.trim()) continue;
      size += row.text.length;
      if (size > 16_000_000) throw new Error('OpenCode transcript exceeds the import size limit');
      if (lastId === row.id) {
        turns[turns.length - 1].text += '\n\n' + row.text;
      } else {
        turns.push({ role: row.type === 'user' ? 'user' : 'assistant', text: row.text, createdAt: timestamp(row.time_created) });
        lastId = row.id;
      }
    }
    return turns;
  });
  if (!history) throw new Error('OpenCode transcript was not found in local history.');
  return history;
}
