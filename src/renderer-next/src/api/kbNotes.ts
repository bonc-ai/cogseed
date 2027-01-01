import { z } from 'zod';
import { invokeContract, streamChannel } from './bridge';
import { deleteKbEntry, readKbTree } from './kb';

const noteResult = z.object({ ok: z.literal(true), path: z.string() }).passthrough();
const noteContentResult = z.object({ content: z.string() }).passthrough();
const archiveResult = z.object({
  ok: z.literal(true),
  results: z.array(z.object({ source: z.string(), destination: z.string(), ok: z.boolean(), error: z.string().optional() })),
});
const spaceTextResult = z.object({ ok: z.literal(true) }).passthrough();

export type NoteDestination = { scope: 'global'; dir: string } | { scope: 'space'; spaceId: string };

function requireWorkspaceSpaceId(spaceId?: string) {
  if (spaceId === '') throw new Error('workspace notes require spaceId');
  return spaceId;
}

export async function readNotes(spaceId?: string) {
  const tree = await readKbTree(requireWorkspaceSpaceId(spaceId));
  return {
    notes: (tree.find(item => item.type === 'dir' && item.name === 'notes')?.children ?? [])
      .filter(item => item.type === 'file' && /\.(?:md|txt|markdown)$/i.test(item.name))
      .sort((left, right) => (right.mtime ?? 0) - (left.mtime ?? 0) || left.name.localeCompare(right.name)),
    directories: tree.filter(item => item.type === 'dir' && !['notes', 'external'].includes(item.name)),
  };
}

export async function readNote(path: string, spaceId?: string) {
  const owner = requireWorkspaceSpaceId(spaceId);
  return owner
    ? (await invokeContract({ channel: 'spaces.files.readText', result: noteContentResult }, { spaceId: owner, name: path })).content
    : (await invokeContract({ channel: 'contexts.read', result: noteResult.extend({ content: z.string() }) }, { path })).content;
}

export async function createNote(path: string, content: string, spaceId?: string) {
  const owner = requireWorkspaceSpaceId(spaceId);
  if (!owner) {
    return invokeContract({ channel: 'contexts.write', result: noteResult }, { path, content, createOnly: true });
  }
  await invokeContract({ channel: 'spaces.files.createText', result: spaceTextResult }, { spaceId: owner, name: path });
  return invokeContract({ channel: 'spaces.files.updateText', result: spaceTextResult }, { spaceId: owner, name: path, content });
}

export function saveNote(path: string, content: string, spaceId?: string) {
  const owner = requireWorkspaceSpaceId(spaceId);
  return owner
    ? invokeContract({ channel: 'spaces.files.updateText', result: spaceTextResult }, { spaceId: owner, name: path, content })
    : invokeContract({ channel: 'contexts.update', result: noteResult }, { path, content });
}

export async function deleteNote(path: string, spaceId?: string) {
  const result = await deleteKbEntry(path, requireWorkspaceSpaceId(spaceId));
  if (!result.ok) throw new Error(result.error);
}

export async function archiveNote(path: string, destination: NoteDestination, sourceSpaceId?: string) {
  const owner = requireWorkspaceSpaceId(sourceSpaceId);
  const result = await invokeContract({ channel: 'library.transfer', result: archiveResult }, {
    mode: 'move',
    source: owner ? { scope: 'space', spaceId: owner } : { scope: 'global' },
    paths: [path], destination,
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
