import type { ChatMessage, GuidancePosition, MessageBlock } from './types';

export function captureGuidancePosition(message: ChatMessage | undefined): GuidancePosition {
  const blocks = message?.blocks ?? [];
  const tail = blocks.at(-1);
  return {
    blockId: tail?.id,
    blockIndex: blocks.length - 1,
    textLength: tail?.text?.length ?? 0,
  };
}

export type TimelineMessage = ChatMessage & { previousPart?: boolean; sourceMessageId?: string };

function sortGuidance(guides: ChatMessage[]): void {
  guides.sort((left, right) => {
    const time = (left.createdAt ?? '').localeCompare(right.createdAt ?? '');
    const leftPosition = left.nativeGuidance?.position;
    const rightPosition = right.nativeGuidance?.position;
    return time || (leftPosition?.blockIndex ?? -1) - (rightPosition?.blockIndex ?? -1) ||
      (leftPosition?.textLength ?? 0) - (rightPosition?.textLength ?? 0);
  });
}

export function getGuidedRegeneration(messages: ChatMessage[], assistantIndex: number) {
  const assistant = messages[assistantIndex];
  if (assistant?.role !== 'assistant') return undefined;
  let userIndex = assistantIndex - 1;
  while (userIndex >= 0 && (messages[userIndex].role !== 'user' || messages[userIndex].nativeGuidance)) {
    userIndex--;
  }
  if (userIndex < 0) return undefined;
  const guides = messages.filter((message) =>
    message.role === 'user' && message.nativeGuidance?.messageId === assistant.id);
  sortGuidance(guides);
  const prompt = [messages[userIndex].text, ...guides.map((guide, index) =>
    `本轮引导 ${index + 1}：\n${guide.text}`)].join('\n\n');
  return { userIndex, prompt };
}

function splitAtGuidance(blocks: MessageBlock[], guidances: ChatMessage[]): MessageBlock[][] {
  const parts: MessageBlock[][] = [[]];
  let blockIndex = 0;
  let offset = 0;
  for (const guide of guidances) {
    const position = guide.nativeGuidance?.position;
    if (position) {
      const at = position.blockId ? blocks.findIndex((block) => block.id === position.blockId) : -1;
      const end = at >= 0 ? at : Math.min(position.blockIndex, blocks.length);
      const part = parts.at(-1)!;
      while (blockIndex < end) {
        const block = blocks[blockIndex++];
        part.push(offset ? { ...block, text: block.text?.slice(offset) } : block);
        offset = 0;
      }
      const block = blocks[blockIndex];
      if (block && blockIndex === end) {
        if (block.type === 'tool') {
          part.push(offset ? { ...block, text: block.text?.slice(offset) } : block);
          blockIndex++;
          offset = 0;
        } else {
          const text = block.text ?? '';
          const limit = Math.min(position.textLength, text.length);
          if (limit > offset) part.push({ ...block, text: text.slice(offset, limit) });
          offset = Math.max(offset, limit);
        }
      }
    }
    parts.push([]);
  }
  parts.at(-1)!.push(...blocks.slice(blockIndex).flatMap((block, index) =>
    index !== 0 || offset === 0 ? [block] : (block.text?.length ?? 0) > offset
      ? [{ ...block, text: block.text!.slice(offset) }] : []));
  return parts;
}

export function projectGuidanceTimeline(messages: ChatMessage[]): TimelineMessage[] {
  const targets = new Set(messages.filter((message) => message.role === 'assistant').map((message) => message.id));
  const byTarget = new Map<string, ChatMessage[]>();
  for (const message of messages) {
    const target = message.nativeGuidance?.messageId;
    if (message.role !== 'user' || !target || !targets.has(target)) continue;
    const group = byTarget.get(target) ?? [];
    group.push(message);
    byTarget.set(target, group);
  }
  if (!byTarget.size) return messages;
  for (const guides of byTarget.values()) sortGuidance(guides);
  return messages.flatMap((message): TimelineMessage[] => {
    if (message.role === 'user' && message.nativeGuidance && targets.has(message.nativeGuidance.messageId)) return [];
    const guides = byTarget.get(message.id);
    if (!guides) return [message];
    const blocks = message.blocks ?? [];
    const parts = splitAtGuidance(blocks, guides);
    const joined = (section: MessageBlock[], type: MessageBlock['type']) =>
      section.filter((block) => block.type === type).map((block) => block.text ?? '').join('');
    const separatedTools = new Set(parts.slice(0, -1).flat().flatMap((block) => block.tool ? [block.tool.id] : []));
    const rows: TimelineMessage[] = guides.flatMap((guide, index) => {
      const section = parts[index];
      if (!section.length) return [guide];
      const previous: TimelineMessage = {
        id: `${message.id}-before-${guide.clientRequestId ?? guide.id}`,
        role: 'assistant',
        agent: message.agent,
        mode: message.mode,
        model: message.model,
        createdAt: message.createdAt,
        text: joined(section, 'text'),
        blocks: section,
        status: 'completed',
        previousPart: true,
        sourceMessageId: message.id,
      };
      return [previous, guide];
    });
    const section = parts.at(-1)!;
    return [...rows, {
      ...message,
      blocks: section,
      text: blocks.some((block) => block.type === 'text') ? joined(section, 'text') : message.text,
      thinking: blocks.some((block) => block.type === 'thinking') ? joined(section, 'thinking') : message.thinking,
      toolEvents: message.toolEvents?.filter((tool) => !separatedTools.has(tool.id)),
    }];
  });
}
