import { expect, it } from 'vitest';
import { resolveLibrarySelection } from '../../src/renderer-next/src/components/librarySelection';
import { messageFileNames } from '../../src/renderer-next/src/components/useBotTimeline';
import { attachmentDisplayLabel } from '../../src/renderer-next/src/api/composer';
import type { KbNode } from '../../src/renderer-next/src/api/kb';

const file = (path: string): KbNode => ({ type: 'file', name: path.split('/').pop()!, path });
const dir = (path: string, children?: KbNode[]): KbNode => ({ type: 'dir', name: path, path, children });

it('keeps a selected folder as one item and drops overlapping descendants', () => {
  const first = file('a/sub/x.md');
  const nested = dir('a/sub', [first]);
  const parent = dir('a', [file('a/x.md'), nested]);
  const other = file('ab/x.md');
  expect(resolveLibrarySelection([parent, other], [first, parent, nested], 'space-A')).toEqual([
    { path: 'a', spaceId: 'space-A', kind: 'dir' },
  ]);
  expect(resolveLibrarySelection([parent, other], [first, other, parent], 'space-A')).toEqual([
    { path: 'ab/x.md', spaceId: 'space-A', kind: 'file' },
    { path: 'a', spaceId: 'space-A', kind: 'dir' },
  ]);
});

it('distinguishes empty folders from missing, incomplete or replaced sources without partial delivery', () => {
  const ok = file('ready.md');
  const empty = dir('folder', []);
  expect(resolveLibrarySelection([empty], [empty])).toEqual([]);
  for (const remaining of [[], [dir('folder', [dir('folder/sub')])], [file('folder')]]) {
    expect(resolveLibrarySelection([ok, ...remaining], [ok, empty])).toBeNull();
  }
});

it('shows a folder snapshot by name without exposing its child files', () => {
  expect(messageFileNames(['folder:folder-12345678:项目资料', 'notes/alpha.md']))
    .toEqual(['项目资料/', 'alpha.md']);
  expect(attachmentDisplayLabel({ name: 'folder:folder-12345678:项目资料', displayName: '项目资料', kind: 'folder' }))
    .toBe('项目资料/');
});

it('keeps a folder containing many files within the map item limit', () => {
  const many = dir('many', Array.from({ length: 11 }, (_, index) => file(`many/${index}.md`)));
  expect(resolveLibrarySelection([many], [many], 'space-A')).toEqual([
    { path: 'many', spaceId: 'space-A', kind: 'dir' },
  ]);
});
