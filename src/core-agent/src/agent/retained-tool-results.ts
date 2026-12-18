import { isDeepStrictEqual } from 'node:util';
import type { Message, ToolResultContent, ToolUseContent } from '../shared/types.js';

/** A host has already authorized the business result. The SDK only proves the
 * exact durable provider call exists and has no conflicting result. */
export type RetainedToolResult = Readonly<{
  toolUseId: string;
  toolName: string;
  /** Actual persisted SDK turn identity, never a host job/attempt identifier. */
  turnId: number;
  /** Optional exact original input check. No fingerprint/schema is required. */
  input?: Record<string, unknown>;
  result: Omit<ToolResultContent, 'type' | 'toolUseId'>;
}>;

export type RetainedToolResultReconciliationReceipt = Readonly<{
  applied: number;
  alreadyPresent: number;
  /** SHA-256 of the full durable JSONL after successful synchronous persistence. */
  transcriptSha256: string;
}>;

/** Pure batch validation. Never mutates source messages or writes a valid subset.
 * Repeated ids in different explicitly tagged turns are distinct invocations. */
export function planRetainedToolResults(messages: Message[], retained: readonly RetainedToolResult[]): {
  messages: Message[]; applied: number; alreadyPresent: number;
} {
  const insertions = new Map<number, ToolResultContent[]>();
  const seen = new Map<number, Map<string, ToolResultContent>>();
  let applied = 0;
  let alreadyPresent = 0;
  for (const entry of retained) {
    if (!entry || typeof entry.toolUseId !== 'string' || !entry.toolUseId
      || typeof entry.toolName !== 'string' || !entry.toolName
      || !Number.isSafeInteger(entry.turnId) || entry.turnId <= 0
      || !entry.result || typeof entry.result.content !== 'string'
      || (entry.result.isError !== undefined && typeof entry.result.isError !== 'boolean')
      || Object.keys(entry.result).some(key => !['content', 'isError', 'execution'].includes(key))) {
      throw new Error('Invalid retained tool result identity or result');
    }
    const matches: { index: number; call: ToolUseContent }[] = [];
    messages.forEach((message, index) => {
      if (message.role !== 'assistant') return;
      for (const block of message.content) {
        if (block.type !== 'tool_use' || block.id !== entry.toolUseId) continue;
        // An untagged occurrence cannot be proven to belong to another turn.
        if (message.turnId === undefined) throw new Error('Retained tool result has an untagged tool_use');
        if (message.turnId === entry.turnId) matches.push({ index, call: block });
      }
    });
    if (matches.length !== 1) throw new Error('Retained tool result requires one unique persisted tool_use');
    const { index, call } = matches[0];
    const clusterIds = messages[index].content.filter(c => c.type === 'tool_use').map(c => c.id);
    if (clusterIds.some(id => typeof id !== 'string' || !id) || new Set(clusterIds).size !== clusterIds.length) {
      throw new Error('Ambiguous persisted tool_use cluster');
    }
    if (call.name !== entry.toolName) throw new Error('Retained tool result tool name mismatch');
    if (entry.input !== undefined && !isDeepStrictEqual(entry.input, call.input)) {
      throw new Error('Retained tool result input conflict');
    }
    const canonical: ToolResultContent = {
      type: 'tool_result', toolUseId: entry.toolUseId, content: entry.result.content,
      ...(entry.result.isError !== undefined ? { isError: entry.result.isError } : {}),
      ...(entry.result.execution !== undefined ? { execution: entry.result.execution } : {}),
    };
    const prior = seen.get(index)?.get(entry.toolUseId);
    if (prior) {
      if (!isDeepStrictEqual(prior, canonical)) throw new Error('Conflicting retained tool result batch');
      continue;
    }
    if (!seen.has(index)) seen.set(index, new Map());
    seen.get(index)!.set(entry.toolUseId, canonical);

    let end = index + 1;
    let hasResults = false;
    while (end < messages.length) {
      const row = messages[end];
      if (row.role !== 'user') break;
      if (row.content.length && row.content.every(c => c.type === 'tool_result')) hasResults = true;
      else if (!(hasResults && row.content.length && row.content.every(c => c.type === 'image'))) break;
      if (row.turnId !== undefined && row.turnId !== entry.turnId) throw new Error('Retained tool result cluster turn mismatch');
      end++;
    }
    const existing: ToolResultContent[] = [];
    messages.forEach((row, rowIndex) => {
      if (row.turnId !== undefined && row.turnId !== entry.turnId) return;
      for (const block of row.content) {
        if (block.type !== 'tool_result' || block.toolUseId !== entry.toolUseId) continue;
        if (row.role !== 'user' || rowIndex <= index || rowIndex >= end) {
          throw new Error('Retained tool result outside its tool_use cluster');
        }
        existing.push(block);
      }
    });
    if (existing.length > 1 || (existing.length === 1 && !isDeepStrictEqual(existing[0], canonical))) {
      throw new Error('Retained tool result conflicts with existing result');
    }
    if (existing.length) alreadyPresent++;
    else {
      if (!insertions.has(index)) insertions.set(index, []);
      insertions.get(index)!.push(canonical);
      applied++;
    }
  }
  const planned: Message[] = [];
  messages.forEach((message, index) => {
    planned.push(message);
    const additions = insertions.get(index);
    if (additions) planned.push({ role: 'user', content: additions, turnId: message.turnId });
  });
  // Protocol normalization subsequently merges parallel clusters in declaration
  // order, retaining existing result/image block references for index remapping.
  return { messages: planned, applied, alreadyPresent };
}
