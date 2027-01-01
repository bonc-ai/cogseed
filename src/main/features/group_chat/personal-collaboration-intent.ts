/** A name is a lookup hint only. No route, authority or state is derived here. */
export interface CollaborationTarget {
  rawTarget: string;
  lookupKeys: string[];
}

/** Optional display fields are untrusted catalog prose. Suppress a field
 * entirely if it looks like a path, a generated id or markup. */
export function collaborationDisplayText(value?: string, knownIds: readonly string[] = []): string {
  const text = value?.trim().replace(/\s+/gu, ' ') ?? '';
  if (knownIds.some(id => id && text.includes(id))) return '';
  return /[\\/<>\x00-\x1f]|[a-f0-9]{12,}|[a-f0-9]{8}-[a-f0-9]{4}-|marketplace|\(no agents\)|agent\.json/iu.test(text)
    ? '' : text.slice(0, 160);
}

export type InviteFollowUp =
  | { kind: 'clarify'; target: CollaborationTarget }
  | { kind: 'confirm' | 'cancel' }
  | { kind: 'select'; value: string };

function shortLine(text: string): string {
  if (text.length > 180 || /[\r\n\u2028\u2029]/u.test(text)) return '';
  return text.trim().replace(/[。！!.]+$/u, '').trim();
}

function instruction(text: string): string {
  const value = shortLine(text);
  if (/(?:[别勿莫不]\s*(?:再\s*)?(?:让|叫|请|邀请|回答|回复)|不要|不用|不必|无需|不想|禁止|比如|例如|举个例子|如果|假设|假装|假如|测试一下|\b(?:don['’]t|do not|never|example|not)\b)/iu.test(value)) return '';
  if (/^[「『“"‘']/u.test(value)) return '';
  return value;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  const pairs: Record<string, string> = { '「': '」', '“': '”', '"': '"', '『': '』', '‘': '’', "'": "'" };
  return pairs[trimmed[0]] === trimmed.at(-1) ? trimmed.slice(1, -1).trim() : trimmed;
}

export function normalizeCollaborationName(value: string): string {
  return value.trim().replace(/\s+/gu, ' ');
}

export function collaborationTarget(value: string): CollaborationTarget | undefined {
  if (/[\r\n\u2028\u2029]/u.test(value)) return;
  const rawTarget = normalizeCollaborationName(unquote(value));
  const stripped = unquote(rawTarget.replace(/^(?:助手|助理|assistant)\s*[:：]?\s*/iu, ''));
  if (!stripped || rawTarget.length > 96 || /[「」『』“”"‘’<>@，,。！？!?：:、；;\r\n]/u.test(stripped)) return;
  if (/^(?:他|她|它|你|谁|哪个助手|我)$/u.test(stripped)) return;
  if (/^(?:i|me|my|we|us|our|you|your|he|him|his|she|her|it|its|they|them|their|for|to|with|about|from|in|on|by|of|that|this|someone|anyone|everyone)(?:\s|$)/iu.test(stripped)) return;
  if (/\s(?:should|could|would|will|can|must|whether|if|that|to|for)(?:\s|$)/iu.test(stripped)) return;
  return { rawTarget, lookupKeys: stripped === rawTarget ? [rawTarget] : [rawTarget, stripped] };
}

/** Whole instructions only. Quotation of the *name* is valid, quotation of
 * the request itself, surrounding discussion and multi-turn prose are not. */
export function parsePersonalCollaborationIntent(text: string): CollaborationTarget | undefined {
  const value = instruction(text);
  if (/^请\s*(?:你\s*)?(?:帮我\s*)?(?:解释|分析|讨论|告诉我|问|教我|说明|演示)/u.test(value)) return;
  if (/(?:如何|怎么|为什么|能否|是否|可不可以|能不能|要不要|会不会|\b(?:whether|how|what|who|why|if|pretend|suppose)\b)/iu.test(value)) return;
  // A polite prefix alone is not a delegation verb. Require a marked
  // assistant, quoted name, or a separate delegation verb after it.
  if (/^请/u.test(value) && !/^请\s*(?:你\s*)?(?:帮我\s*)?(?:让|叫|邀请|助手|助理|assistant|[a-z0-9]|[「『“"‘'])/iu.test(value)) return;
  const match = /^(?:请\s*)?(?:你\s*)?(?:帮我\s*)?(?:让|叫|请|邀请)\s*(.{1,96}?)\s*(?:来|直接)?(?:给我|帮我)?(?:回答|回复|答复)(?:一下)?(?:我的问题|我|这个问题|这个提问|这个消息)?(?:吧)?$/u.exec(value)
    ?? /^(?:please\s+)?(?:ask|let|have)\s+(.{1,96}?)\s+(?:to\s+)?(?:answer|reply|respond)(?:\s+(?:to\s+)?(?:me|this|this question|my question))?$/iu.exec(value);
  if (!match || /^(?:直接|帮我|马上|再|立刻|赶紧|请|别|不要|你|我)/u.test(match[1].trim())) return;
  return collaborationTarget(match[1]);
}

/** Caller must first establish a live invitation in this exact conversation.
 * A bare selection is meaningful only against its previously offered choices. */
export function parsePendingInviteFollowUp(text: string, selecting = false): InviteFollowUp | undefined {
  if (/^(?:取消|不用了|算了|不要|否|cancel|no|キャンセル|cancelar)$/iu.test(shortLine(text))) return { kind: 'cancel' };
  const value = instruction(text);
  if (!value) return;
  if (/^(?:是的?|好的?|确认|邀请[它他她]?|可以|行|yes|confirm|ok|はい|确认邀请|sim|confirmar)$/iu.test(value)) return { kind: 'confirm' };
  const match = /^(?:[他她它]的?)?(?:名字叫|叫|就是)\s*(.{1,96})$/u.exec(value)
    ?? /^(?:(?:its|his|her) name is|named)\s+(.{1,96})$/iu.exec(value);
  if (match) {
    const target = collaborationTarget(match[1]);
    return target && { kind: 'clarify', target };
  }
  if (selecting && collaborationTarget(value)) return { kind: 'select', value: normalizeCollaborationName(unquote(value)) };
}
