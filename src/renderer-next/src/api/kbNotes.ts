import { z } from 'zod';
import { invokeContract, streamChannel } from './bridge';
import { deleteKbEntry, readKbTree } from './kb';

const noteResult = z.object({ ok: z.literal(true), path: z.string() });
const archiveResult = z.object({
  ok: z.literal(true),
  results: z.array(z.object({ source: z.string(), destination: z.string(), ok: z.boolean(), error: z.string().optional() })),
});

export type NoteDestination = { scope: 'global'; dir: string } | { scope: 'space'; spaceId: string };

export async function readNotes() {
  const tree = await readKbTree();
  return {
    notes: (tree.find(item => item.type === 'dir' && item.name === 'notes')?.children ?? [])
      .filter(item => item.type === 'file' && /\.(?:md|txt|markdown)$/i.test(item.name))
      .sort((left, right) => (right.mtime ?? 0) - (left.mtime ?? 0) || left.name.localeCompare(right.name)),
    directories: tree.filter(item => item.type === 'dir' && !['notes', 'external'].includes(item.name)),
  };
}

export async function readNote(path: string) {
  const result = await invokeContract({ channel: 'contexts.read', result: noteResult.extend({ content: z.string() }) }, { path });
  return result.content;
}

export function createNote(path: string, content: string) {
  return invokeContract({ channel: 'contexts.write', result: noteResult }, { path, content, createOnly: true });
}

export function saveNote(path: string, content: string) {
  return invokeContract({ channel: 'contexts.update', result: noteResult }, { path, content });
}

export async function deleteNote(path: string) {
  const result = await deleteKbEntry(path);
  if (!result.ok) throw new Error(result.error);
}

export async function archiveNote(path: string, destination: NoteDestination) {
  const result = await invokeContract({ channel: 'library.transfer', result: archiveResult }, {
    mode: 'move', source: { scope: 'global' }, paths: [path], destination,
  });
  const item = result.results.find(row => row.source === path);
  if (!item?.ok) throw new Error(item?.error ?? 'transfer_failed');
}

export function draftNote(question: string, onEvent: (event: { type?: string; text?: string; noMaterial?: boolean; notFound?: boolean }) => void, spaceId?: string) {
  return streamChannel('kbqa.askStream', { question, space_id: spaceId ?? null, k: 8 }, onEvent);
}

export function revealNoteAttachment(path: string) {
  return invokeContract({ channel: 'contexts.reveal', result: z.object({ ok: z.literal(true) }) }, { path });
}
