import type { RunnerState } from '../runner';

export function thinkingRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function thinkingText(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value) return value;
    if (Array.isArray(value)) {
      const text = value.map((block) => thinkingText(block)).filter(Boolean).join('\n');
      if (text) return text;
    }
    const block = thinkingRecord(value);
    if (block) {
      const text = thinkingText(
        block.thinking_delta, block.reasoning_delta, block.text_delta, block.delta,
        block.thinking, block.reasoning_content, block.reasoning, block.thought,
        block.text, block.summary, block.content,
      );
      if (text) return text;
    }
  }
  return '';
}

const thinkingBlocks = new WeakMap<RunnerState, Map<string, string>>();

/** Completed snapshots may echo a block that was already delivered in deltas. */
export function emitThinking(
  state: RunnerState,
  emit: (delta: string) => void,
  text: string,
  id: unknown,
  snapshot = false,
): void {
  if (!text) return;
  let blocks = thinkingBlocks.get(state);
  if (!blocks) {
    blocks = new Map();
    thinkingBlocks.set(state, blocks);
  }
  const key = typeof id === 'string' || typeof id === 'number' ? String(id) : '';
  const previous = blocks.get(key) ?? '';
  if (snapshot && previous.startsWith(text)) return;
  const continues = snapshot && text.startsWith(previous);
  const delta = continues ? text.slice(previous.length) : text;
  const separator = state.thinkingText && (!previous || (snapshot && !continues)) ? '\n' : '';
  blocks.set(key, snapshot ? text : previous + text);
  state.thinkingText += separator + delta;
  emit(separator + delta);
}
