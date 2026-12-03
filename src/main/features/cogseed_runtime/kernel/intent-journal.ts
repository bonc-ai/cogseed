/**
 * Pre-action intent journal (P2, independent acceptance KACC-02).
 *
 * The Runtime event stream is a notification channel: the worker may finish a
 * side effect before the host has persisted the corresponding intent. To make
 * "record intent, then act" true in the process that performs the action, the
 * worker durably appends a minimal intent line to its own local journal and
 * awaits that write before executing a mutating tool.
 *
 * Machine-private local domain only. No user content, no business data: the
 * action ref, tool name and sequence are enough to prove an intent existed
 * before the action started.
 */

import { readFile } from 'node:fs/promises';
import * as path from 'node:path';

import { cogseedRuntimeRoot } from '../../../paths';
import { appendJsonl } from '../../../storage';

export interface IntentJournalEntry {
  kind: 'tool_intent';
  request_id: string;
  runtime_session_id: string;
  action_ref: string;
  tool_name: string;
  sequence: number;
  at: string;
}

export class RuntimeIntentJournalCorruptError extends Error {
  readonly code = 'E_RUNTIME_INTENT_JOURNAL_CORRUPT';
  constructor(readonly line: number) {
    super(`Runtime intent journal has an invalid record at line ${line}`);
    this.name = 'RuntimeIntentJournalCorruptError';
  }
}

function validIntent(entry: unknown, requestId: string): entry is IntentJournalEntry {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const row = entry as IntentJournalEntry;
  return row.kind === 'tool_intent' && row.request_id === requestId
    && typeof row.runtime_session_id === 'string' && row.runtime_session_id.trim().length > 0
    && typeof row.action_ref === 'string' && row.action_ref.trim().length > 0
    && typeof row.tool_name === 'string' && row.tool_name.trim().length > 0
    && Number.isSafeInteger(row.sequence) && row.sequence >= 0
    && typeof row.at === 'string' && Number.isFinite(Date.parse(row.at));
}

export function runtimeIntentJournalFile(uid: string, requestId: string): string {
  if (!/^[A-Za-z0-9_.:-]{1,160}$/.test(requestId)) throw new Error('invalid intent journal request id');
  return path.join(cogseedRuntimeRoot(uid), 'intents', `${requestId}.jsonl`);
}

/**
 * Append one intent record and resolve only after it is on disk. A rejected
 * write is the caller's signal to refuse the action: there is no side effect
 * without a durable intent.
 */
export async function appendRuntimeIntent(
  uid: string,
  input: {
    requestId: string;
    runtimeSessionId: string;
    actionRef: string;
    toolName: string;
    sequence: number;
    at?: string;
  },
): Promise<void> {
  if (!input.actionRef || !input.toolName) throw new Error('intent requires an action ref and tool name');
  if (!Number.isInteger(input.sequence) || input.sequence < 0) throw new Error('invalid intent sequence');
  const entry: IntentJournalEntry = {
    kind: 'tool_intent',
    request_id: input.requestId,
    runtime_session_id: input.runtimeSessionId,
    action_ref: input.actionRef,
    tool_name: input.toolName,
    sequence: input.sequence,
    at: input.at || new Date().toISOString(),
  };
  if (!validIntent(entry, input.requestId)) throw new Error('invalid runtime intent');
  await appendJsonl(runtimeIntentJournalFile(uid, input.requestId), entry);
}

/** Read this run's intents in order. Missing means no mutations; a malformed,
 * truncated or foreign record means unknown integrity and must block completion.
 * Never rewrite/truncate the journal while diagnosing corrupt evidence. */
export async function readRuntimeIntents(
  uid: string,
  requestId: string,
): Promise<IntentJournalEntry[]> {
  const file = runtimeIntentJournalFile(uid, requestId);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const entries: IntentJournalEntry[] = [];
  for (const [index, line] of text.split('\n').entries()) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new RuntimeIntentJournalCorruptError(index + 1);
    }
    if (!validIntent(parsed, requestId)) throw new RuntimeIntentJournalCorruptError(index + 1);
    entries.push(parsed);
  }
  return entries;
}

/**
 * Action refs that have a durable intent but no closing receipt in the host
 * observation ledger. These are exactly the side effects whose outcome is
 * unknown; the terminal gate treats them as unresolved.
 */
export function unsettledIntentActionRefs(
  intents: readonly IntentJournalEntry[],
  settledActionRefs: Iterable<string>,
): string[] {
  const settled = new Set(settledActionRefs);
  const missing = new Set<string>();
  for (const intent of intents) {
    if (!settled.has(intent.action_ref)) missing.add(intent.action_ref);
  }
  return [...missing].sort();
}
