import { isA2AContactId } from './a2aComposeGuard';

// Offsets refer to UTF-16 textarea selections. Only a picker action can create a binding.
export interface Mention { id: string; start: number; end: number }
export interface Addressing { members: string[]; marks: Mention[] }
export type Edit = { start: number; end: number };

export function taskText(text: string, marks: Mention[]) {
  return marks.reduceRight((value, mark) => value.slice(0, mark.start) + value.slice(mark.end), text).trim();
}

export function shiftMentions(marks: Mention[], range: Edit, length: number) {
  const delta = length - (range.end - range.start);
  return marks.filter(m => m.end <= range.start || m.start >= range.end)
    .map(m => m.start >= range.end ? { ...m, start: m.start + delta, end: m.end + delta } : m);
}

export function editAddressing(before: string, after: string, addressing: Addressing, caret: number) {
  if (before === after) return addressing;
  // Limit matching around the caret so two identical names retain their own IDs.
  let start = 0;
  while (start < caret && start < before.length && before[start] === after[start]) start++;
  let end = before.length;
  let tail = after.length;
  while (end > start && tail > caret && before[end - 1] === after[tail - 1]) { end--; tail--; }
  const marks = shiftMentions(addressing.marks, { start, end }, tail - start);
  const members = addressing.members.filter(id => !addressing.marks.some(m => m.id === id) || marks.some(m => m.id === id));
  return { members, marks };
}

export function replaceMention(text: string, addressing: Addressing, range: Edit, id: string, name: string, owner: string) {
  const token = '@' + name;
  const separator = /\s/.test(text[range.end] ?? '') ? '' : ' ';
  const prefix = range.start && !/\s/.test(text[range.start - 1]) ? ' ' : '';
  const insert = prefix + token + separator;
  const marks = shiftMentions(addressing.marks, range, insert.length);
  const start = range.start + prefix.length;
  marks.push({ id, start, end: start + token.length });
  const members = addressing.members.filter(key => !addressing.marks.some(m => m.id === key) || marks.some(m => m.id === key));
  if (!isA2AContactId(id) && id !== owner && !members.includes(id)) members.push(id);
  return {
    text: text.slice(0, range.start) + insert + text.slice(range.end),
    addressing: { marks: marks.sort((a, b) => a.start - b.start), members },
    caret: range.start + insert.length,
  };
}

export function removeMember(text: string, addressing: Addressing, id: string) {
  let marks = addressing.marks;
  for (const mark of addressing.marks.filter(m => m.id === id).reverse()) {
    const end = mark.end + Number(text[mark.end] === ' ');
    text = text.slice(0, mark.start) + text.slice(end);
    marks = shiftMentions(marks, { start: mark.start, end }, 0);
  }
  return { text, addressing: { members: addressing.members.filter(key => key !== id), marks } };
}
