import { expect, it } from 'vitest';
import { editAddressing, removeMember, replaceMention, taskText } from '../../src/renderer-next/src/components/composerMentions';

const empty = { members: [], marks: [] };
const first = replaceMention('@', empty, { start: 0, end: 1 }, 'one', '助理', 'owner');
const pair = replaceMention(first.text, first.addressing, { start: first.caret, end: first.caret }, 'two', '助理', 'owner');

it('preserves the chosen ID when either of two identical labels is deleted', () => {
  expect(taskText(pair.text, pair.addressing.marks)).toBe('');
  for (const [removed, kept, caret] of [['one', 'two', 0], ['two', 'one', first.caret]] as const) {
    const remaining = removeMember(pair.text, pair.addressing, removed);
    expect(remaining.text).toBe(first.text);
    expect(remaining.addressing).toEqual({ members: [kept], marks: [{ id: kept, start: 0, end: 3 }] });
    expect(editAddressing(pair.text, first.text, pair.addressing, caret)).toEqual(remaining.addressing);
  }
});

it('does not dispatch pasted names or email and retains UTF-16 offsets for the explicit pick', () => {
  const prefix = '📨 a@example.org @助理 ';
  const text = prefix + first.text + '核对预算';
  const next = editAddressing(first.text, prefix + first.text, first.addressing, prefix.length);
  expect(next.members).toEqual(['one']);
  expect(next.marks).toEqual([{ id: 'one', start: prefix.length, end: prefix.length + 3 }]);
  expect(taskText(text, next.marks)).toBe(prefix + ' 核对预算');
  expect(editAddressing('', prefix, empty, prefix.length)).toEqual(empty);
});

it('drops a changed token without disturbing other members or duplicating the owner', () => {
  const edited = editAddressing(pair.text, '@助手 @助理 ', pair.addressing, 3);
  expect(edited.members).toEqual(['two']);
  const result = replaceMention('@助手 @助理 ', edited, { start: 0, end: 3 }, 'owner', '项目助手', 'owner');
  expect(result.addressing.members).toEqual(['two']);
  expect(result.addressing.marks.map(m => m.id)).toEqual(['owner', 'two']);
  expect(taskText(result.text, result.addressing.marks)).toBe('');
});
