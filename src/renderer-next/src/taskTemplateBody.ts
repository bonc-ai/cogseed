/**
 * Inline Agent / Skill tags for Hub task-template bodies (FR-038).
 *
 * The task-content textarea is the source of truth: each template dependency is
 * encoded as a compact invisible token in the text, the same wire shape the
 * classic composer uses (`chat-use.js`). Editing the text can therefore remove a
 * dependency — saving re-derives `requirements` and the persisted
 * `message_parts` from the tags that are still present, never from the
 * template's original list.
 *
 * Stored task `content` stays clean text: only `message_parts` (skill tags)
 * and `requirements` (skill + agent tags) survive the save.
 */

export type TaskUseKind = 'skill' | 'agent';
export type TaskUseToken = { kind: TaskUseKind; id: string; name: string };
export type TaskBodyToken = { start: number; end: number; ref: TaskUseToken };
export type TaskBodyPart =
  | { type: 'text'; text: string }
  | { type: 'use'; kind: 'skill'; id: string; name: string };

const TOKEN_START = '\u2063';
const TOKEN_META = '\u2062';
const TOKEN_END = '\u2064';
const TOKEN_ZERO = '\u200B';
const TOKEN_ONE = '\u200C';
const TOKEN_PAD = '  ';

function normalizeRef(value: { kind: unknown; id: unknown; name?: unknown }): TaskUseToken | null {
  if (value.kind !== 'skill' && value.kind !== 'agent') return null;
  const id = String(value.id ?? '').trim();
  if (!id) return null;
  const name = String(value.name ?? id).trim() || id;
  return { kind: value.kind, id, name };
}

function encodeMeta(ref: TaskUseToken): string {
  const payload = encodeURIComponent(JSON.stringify(ref));
  let out = '';
  for (let i = 0; i < payload.length; i += 1) {
    const code = payload.charCodeAt(i);
    for (let bit = 7; bit >= 0; bit -= 1) out += (code & (1 << bit)) ? TOKEN_ONE : TOKEN_ZERO;
  }
  return out;
}

function decodeMeta(encoded: string): TaskUseToken | null {
  if (!encoded) return null;
  let payload = '';
  for (let i = 0; i + 7 < encoded.length; i += 8) {
    let code = 0;
    for (let bit = 0; bit < 8; bit += 1) {
      const ch = encoded.charAt(i + bit);
      if (ch !== TOKEN_ZERO && ch !== TOKEN_ONE) return null;
      code = (code << 1) | (ch === TOKEN_ONE ? 1 : 0);
    }
    payload += String.fromCharCode(code);
  }
  try {
    return normalizeRef(JSON.parse(decodeURIComponent(payload)));
  } catch {
    return null;
  }
}

/** One inline token with the visible label the textarea renders around it. */
export function encodeTaskUseToken(ref: TaskUseToken, visible: string): string {
  const token = normalizeRef(ref);
  if (!token || !visible) return '';
  return `${TOKEN_START}${visible}${TOKEN_PAD}${TOKEN_META}${encodeMeta(token)}${TOKEN_END}`;
}

export function findTaskUseTokens(text: string): TaskBodyToken[] {
  const src = String(text ?? '');
  const tokens: TaskBodyToken[] = [];
  let pos = 0;
  while (pos < src.length) {
    const start = src.indexOf(TOKEN_START, pos);
    if (start < 0) break;
    const metaStart = src.indexOf(TOKEN_META, start + TOKEN_START.length);
    const end = metaStart >= 0 ? src.indexOf(TOKEN_END, metaStart + TOKEN_META.length) : -1;
    if (metaStart < 0 || end < 0) {
      pos = start + TOKEN_START.length;
      continue;
    }
    const ref = decodeMeta(src.slice(metaStart + TOKEN_META.length, end));
    if (ref) tokens.push({ start, end: end + TOKEN_END.length, ref });
    pos = end + TOKEN_END.length;
  }
  return tokens;
}

/** Text without any inline tag (what is stored as `content`). */
export function stripTaskUseTokens(text: string): string {
  const src = String(text ?? '');
  const tokens = findTaskUseTokens(src);
  if (!tokens.length) return src;
  let out = '';
  let last = 0;
  for (const token of tokens) {
    out += src.slice(last, token.start);
    last = token.end;
  }
  out += src.slice(last);
  return out.replace(/[ \t]{2,}/g, ' ').replace(/^[ \t]+|[ \t]+$/g, '');
}

/** Visible text with tags replaced by their localized label (a11y / tests). */
export function taskUseLabel(kind: TaskUseKind, id: string, label: (kind: TaskUseKind, id: string) => string): string {
  return label(kind, id) || `${kind}: ${id}`;
}

/**
 * The persisted ordered message content: only the surviving skill tags become
 * `message_parts.use`; agent tags are dependency-only and never invoked.
 * Returns undefined when there is no usable skill tag (plain `content` is used).
 */
export function taskBodyMessageParts(text: string): TaskBodyPart[] | undefined {
  const src = String(text ?? '');
  const tokens = findTaskUseTokens(src);
  if (!tokens.length) return undefined;
  const parts: TaskBodyPart[] = [];
  let last = 0;
  let hasUse = false;
  for (const token of tokens) {
    if (token.start > last) parts.push({ type: 'text', text: src.slice(last, token.start) });
    if (token.ref.kind === 'skill') {
      parts.push({ type: 'use', kind: 'skill', id: token.ref.id, name: token.ref.name });
      hasUse = true;
    }
    last = token.end;
  }
  if (last < src.length) parts.push({ type: 'text', text: src.slice(last) });
  return hasUse ? parts : undefined;
}

/** Tags still in the text whose (kind, id) are declared by the template. */
export function taskBodyRefs<T extends { kind: string; id: string }>(
  text: string, declared: readonly T[],
): T[] {
  const tokens = findTaskUseTokens(text);
  if (!tokens.length) return [];
  const present = new Set(tokens.map(token => `${token.ref.kind}:${token.ref.id}`));
  return declared.filter(ref => present.has(`${ref.kind === 'agent' ? 'agent' : 'skill'}:${ref.id}`));
}

/** Text prepared for the template editor: every declared dependency leads the content as a tag. */
export function taskTemplateBody(content: string, refs: readonly { kind: string; id: string }[], label: (kind: TaskUseKind, id: string) => string): string {
  const tokens = refs
    .map(ref => ({ kind: ref.kind === 'agent' ? 'agent' as const : 'skill' as const, id: ref.id, name: ref.id }))
    .map(ref => encodeTaskUseToken(ref, taskUseLabel(ref.kind, ref.id, label)))
    .filter(Boolean);
  return tokens.length ? `${tokens.join(' ')} ${content}` : content;
}

/**
 * Collapse selection / Backspace / Delete so an inline tag is removed as one
 * unit, like the classic composer. Returns the next text and caret offset.
 */
export function deleteTaskUseToken(
  text: string, selectionStart: number, selectionEnd: number, direction: 'backward' | 'forward',
): { value: string; caret: number } | null {
  const tokens = findTaskUseTokens(text);
  if (!tokens.length) return null;
  let start = selectionStart;
  let end = selectionEnd;
  if (start !== end) {
    let touched = false;
    for (const token of tokens) {
      if (token.start < end && start < token.end) {
        start = Math.min(start, token.start);
        end = Math.max(end, token.end);
        touched = true;
      }
    }
    if (!touched) return null;
  } else {
    const hit = tokens.find(token => {
      if (direction === 'forward') return selectionStart >= token.start && selectionStart < token.end;
      return (selectionStart > token.start && selectionStart <= token.end)
        || (selectionStart === token.end + 1 && text.charAt(token.end) === ' ');
    });
    if (!hit) return null;
    start = hit.start;
    end = hit.end;
  }
  if (text.charAt(end) === ' ') end += 1;
  else if (start > 0 && text.charAt(start - 1) === ' ') start -= 1;
  return { value: text.slice(0, start) + text.slice(end), caret: start };
}

/** Move the caret across a tag in one arrow-key step. */
export function jumpTaskUseToken(text: string, caret: number, direction: 'backward' | 'forward'): number | null {
  const tokens = findTaskUseTokens(text);
  const hit = tokens.find(token => direction === 'forward'
    ? caret >= token.start && caret < token.end
    : (caret > token.start && caret <= token.end)
      || (caret === token.end + 1 && text.charAt(token.end) === ' '));
  if (!hit) return null;
  return direction === 'forward' ? hit.end : hit.start;
}
