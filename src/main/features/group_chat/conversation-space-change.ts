// These commands are parsed from the current user's visible text, before any
// space context, references, or model output is added to the turn.
const chineseMove = /^(?:请(?:帮我|你|先|根据(?:聊天|对话)内容识别[^，,]{1,80}[，,]\s*并)?|帮我|麻烦你|先)?\s*(?:自动)?\s*(?:把|将)\s*(?:当前(?:的)?|这个|这条|本|该)?\s*(?:会话|对话|聊天|任务)\s*(?:切换|切|移动|移|转移|转)\s*(?:到|至)\s*(?:(?:已有|现有|已经存在)的?\s*)?(.+)$/u;
const englishMove = /^(?:please\s+)?(?:move|switch|transfer)\s+(?:this|the current)\s+(?:chat|conversation|session)\s+(?:to|into)\s+(?:the\s+)?(?:existing\s+)?(.+)$/iu;
const quoteEnd: Record<string, string> = { '「': '」', '『': '』', '“': '”', '‘': '’', '"': '"', "'": "'", '\x60': '\x60' };
const followUpLead = /^(?:然后|接着|随后|再|(?:and\s+)?then\b)\s*/iu;

interface RequestClause {
  text: string;
  start: number;
  end: number;
  canMove: boolean;
}

function moveTarget(clause: string): string | undefined {
  return chineseMove.exec(clause)?.[1] ?? englishMove.exec(clause)?.[1];
}

function unquotedClauses(text: string): RequestClause[] {
  const clauses: RequestClause[] = [];
  const quotes: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === quotes[quotes.length - 1]) {
      quotes.pop();
    } else if (quoteEnd[char] && (char !== "'" || !/[A-Za-z0-9]/u.test(text[i - 1] || ''))) {
      quotes.push(quoteEnd[char]);
    } else if (quotes.length === 0) {
      const endsSentence = /[\n。！？；!?;]/u.test(char)
        || (char === '.' && /\s|^$/u.test(text[i + 1] || ''));
      const startsFollowUp = (char === '，' || char === ',')
        && followUpLead.test(text.slice(i + 1).trimStart())
        && !!moveTarget(text.slice(start, i).trim());
      if (endsSentence || startsFollowUp) {
        clauses.push({ text: text.slice(start, i).trim(), start, end: i + 1, canMove: char !== '？' && char !== '?' });
        start = i + 1;
      }
    }
  }
  clauses.push({ text: text.slice(start).trim(), start, end: text.length, canMove: quotes.length === 0 });
  return clauses;
}

/** These restrictions can be satisfied by the workspace change itself. */
function isMoveConstraint(clause: string): boolean {
  if (/^(?:如果|若)(?:不能|无法)切换[，,]\s*(?:请)?(?:如实)?说明$/u.test(clause)) return true;
  return clause.split(/[，,]/u).every(part => /^(?:也)?(?:请)?(?:不要|别|无需|不用)\s*(?:(?:创建|新建)(?:一个)?新?(?:工作)?空间|(?:编辑|修改)配置(?:文件)?|(?:保存|记录|沉淀)(?:任何)?认知(?:资产)?)$/u.test(part.trim()));
}

function parseTargetNames(target: string): string[] | undefined {
  const quoted = /^(?:「([^」]+)」|『([^』]+)』|“([^”]+)”|"([^"]+)"|'([^']+)'|‘([^’]+)’|\x60([^\x60]+)\x60)\s*(?:工作空间|工作区|空间|workspace|space)?$/iu.exec(target);
  if (quoted) {
    const name = quoted.slice(1).find(Boolean)?.trim();
    return name ? [name] : undefined;
  }
  // A bare name can include the word "workspace"; check both readings and
  // require a unique saved identity before committing either one.
  if (/[，,：:？?「」『』“”"'<>]/u.test(target)) return undefined;
  const name = target.replace(/\s*(?:工作空间|工作区|空间)$|\s+(?:workspace|space)$/iu, '').trim();
  return [...new Set([target, name].filter(Boolean))];
}

export interface ConversationSpaceMove {
  names: readonly string[];
  followUp?: string;
}

export function parseConversationSpaceMove(text: string): ConversationSpaceMove | undefined {
  // Quoted transcripts and examples cannot give a chat command authority.
  if (text.includes('```') || /^\s*>/m.test(text)) return undefined;
  const clauses = unquotedClauses(text);
  if (clauses.some(({ text: sentence, canMove }) => {
    if (!canMove) return false;
    const clause = sentence.replace(followUpLead, '');
    const afterNegation = clause.replace(/^(?:请\s*)?(?:不要|别|无需|不用|暂不|do not\b|don't\b)\s*/iu, '');
    return afterNegation !== clause && (moveTarget(afterNegation) !== undefined
      || /^(?:切换|切|移动|转移)(?:工作空间|工作区|空间|了)?$/u.test(afterNegation));
  })) return undefined;
  const commands = clauses.flatMap((clause) => {
    const target = clause.canMove && moveTarget(clause.text.replace(followUpLead, ''));
    return target ? [{ ...clause, target: target.trim() }] : [];
  });
  if (commands.length !== 1) return undefined;
  const [command] = commands;
  const names = parseTargetNames(command.target);
  if (!names?.length) return undefined;
  const hasFollowUp = clauses.some(clause => clause.start >= command.end && clause.text && !isMoveConstraint(clause.text));
  const followUp = hasFollowUp
    ? [text.slice(0, command.start).trim(), text.slice(command.end).trim()].filter(Boolean).join('\n')
    : undefined;
  return { names, ...(followUp ? { followUp } : {}) };
}

export type ConversationSpaceChange =
  | { status: 'moved' | 'already_there'; name: string }
  | { status: 'not_found' | 'ambiguous' | 'changed' | 'cancelled' };

export async function moveCurrentConversationToExistingSpace(
  userId: string,
  cid: string,
  names: readonly string[],
  signal?: AbortSignal,
): Promise<ConversationSpaceChange> {
  if (signal?.aborted) return { status: 'cancelled' };
  const { getConversation, setConversationSpace } = await import('../chats');
  const conversation = await getConversation(userId, cid);
  if (!conversation || conversation.kind === 'space_builder' || conversation.a2a || conversation.channel_platform) {
    return { status: 'changed' };
  }
  const { findExistingSpacesByName } = await import('../spaces');
  const matches = await findExistingSpacesByName(userId, names);
  if (matches.length !== 1) {
    return { status: matches.length ? 'ambiguous' : 'not_found' };
  }
  const space = matches[0];
  const changed = await setConversationSpace(userId, cid, space.space_id, conversation.project_id ?? null, {
    expectedSpaceId: conversation.space_id ?? null,
    signal,
  });
  if (!changed) return { status: signal?.aborted ? 'cancelled' : 'changed' };
  return { status: conversation.space_id === space.space_id ? 'already_there' : 'moved', name: space.name };
}
