import { constants, copyFileSync, lstatSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { ChatMessage, ToolEventItem } from '../shared/types';
import { CODEX_IMAGE_GENERATION } from '../shared/artifact-kind';

const ID_SEGMENT = /^[a-z0-9_-]{1,160}$/i;

export function resolveCodexImageOutput(
  threadId: unknown,
  itemId: unknown,
  savedPath?: unknown,
  codexHome?: string,
): string | undefined {
  if (typeof threadId !== 'string' || !ID_SEGMENT.test(threadId) ||
      typeof itemId !== 'string' || !ID_SEGMENT.test(itemId)) return;

  const root = resolve(codexHome || process.env.CODEX_HOME?.trim() || join(homedir(), '.codex'), 'generated_images');
  const folder = join(root, threadId);
  const path = join(folder, itemId + '.png');
  if (savedPath != null && (typeof savedPath !== 'string' || !isAbsolute(savedPath) || relative(path, savedPath))) return;

  try {
    // Require ordinary directories and a regular file. A junction or symlink
    // must not turn a provider event into an arbitrary local file card.
    if (lstatSync(root).isDirectory() && lstatSync(folder).isDirectory() && lstatSync(path).isFile()) return path;
  } catch {
    // The file may have been removed since the original turn.
  }
}

export function restoreCodexImageOutputs(message: ChatMessage, codexHome?: string, migrateLegacy = false): void {
  if (message.role !== 'assistant' || message.agent !== 'codex' || message.sourceUntrusted ||
      !message.jobId || !message.engineSessionId) return;

  const prefix = message.jobId + ':';
  const outputs = new Map<string, string | undefined>();
  function restore(tool: ToolEventItem) {
    if (tool.label !== CODEX_IMAGE_GENERATION || tool.status !== 'done' || !tool.id.startsWith(prefix)) return;
    const itemId = tool.id.slice(prefix.length);
    if (!outputs.has(itemId)) {
      const savedPath = tool.filePaths?.[0];
      let path = resolveCodexImageOutput(message.engineSessionId, itemId, savedPath, codexHome);
      if (!path && codexHome && migrateLegacy) {
        const legacy = resolveCodexImageOutput(message.engineSessionId, itemId, savedPath);
        if (legacy) {
          const directory = join(codexHome, 'generated_images', message.engineSessionId!);
          try {
            mkdirSync(directory, { recursive: true });
            copyFileSync(legacy, join(directory, itemId + '.png'), constants.COPYFILE_EXCL);
          } catch { /* A retry may find a copy made by another Tape process. */ }
          path = resolveCodexImageOutput(message.engineSessionId, itemId, undefined, codexHome);
        }
      }
      outputs.set(itemId, path);
    }
    const path = outputs.get(itemId);
    tool.filePaths = path ? [path] : undefined;
  }

  for (const tool of message.toolEvents ?? []) restore(tool);
  for (const block of message.blocks ?? []) {
    if (block.tool) restore(block.tool);
  }
}
