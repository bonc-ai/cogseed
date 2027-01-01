/** Only a complete, explicit user instruction may change the default speaker.
 * Never interpret task descriptions, quoted examples or model prose as consent. */
export function responderInstruction(text: string | undefined): string | null | undefined {
  const value = text?.trim().replace(/[。！!.]+$/u, '').trim();
  if (!value || value.length > 180 || /[\r\n]/.test(value)) return undefined;
  if (/^(?:请)?(?:切回主助手|回到主助手|交还主助手|返回主助手|结束接管|取消接管|恢复主助手|让主助手接回对话|back to (?:the )?(?:main|primary) assistant|end takeover)$/i.test(value)) return null;
  const match = /^(?:请)?(?:接下来|后续|之后|从现在起|现在起)\s*[，,]?\s*(?:都)?(?:请|让|由)?\s*(.{1,96}?)\s*(?:(?:来|直接)?(?:和我沟通|跟我沟通|和我对话|跟我对话|回复我|回答我|接管(?:对话|会话|后续对话|聊天)?))$/u.exec(value)
    ?? /^(?:请)?(?:让|由)\s*(.{1,96}?)\s*(?:来)?接管(?:对话|会话|后续对话|聊天)$/u.exec(value)
    ?? /^(@[^，,。!?！？]{1,96}?)\s*[，,]?\s*(?:请)?(?:接下来|后续|从现在起)?(?:由你|你来|来)?接管(?:对话|会话|聊天)?$/u.exec(value)
    ?? /^(?:please )?(?:let|have) (.{1,96}?) take over(?: (?:the |this )?(?:conversation|chat))?$/i.exec(value);
  return match?.[1].trim() || undefined;
}

export function matchesResponder(request: string | null | undefined, name: string, mentioned = false): boolean {
  if (!request || (!mentioned && request.startsWith('@'))) return false;
  return request.replace(/^@/, '').trim().toLowerCase() === name.trim().toLowerCase();
}

export interface PersonalResponder {
  ownerId: string;
  spaceId: string | null;
  agentId: string;
  sourceId: string;
}

export interface ResponderUpdate {
  previous?: PersonalResponder;
  next?: PersonalResponder;
}
