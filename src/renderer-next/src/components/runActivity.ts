export type ActivityT = (key: string, fallback?: string, vars?: Record<string, string | number>) => string;

/** Compact, stable elapsed label for the live execution footer. */
export function formatExecutionElapsed(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${(seconds % 60).toString().padStart(2, '0')}s`;
}

export type ToolOperationKind = 'reading' | 'writing' | 'working' | 'collaborating' | 'searching';

function singleLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/** One-line thinking excerpt, same idea as HOB's thinkingLine: the newest
 * paragraph, joined with the previous one when too short, tail kept when long. */
export function thinkingLine(thinking: string): string | undefined {
  const parts = thinking
    .split(/\n+/)
    .map((part) => part.replace(/^\s*(?:[-*#>]+|\d+[.)])\s*/, '').replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  let line = parts.pop();
  if (!line) return undefined;
  while ([...line].length < 12 && parts.length) line = `${parts.pop()} ${line}`;
  const chars = [...line];
  return chars.length > 110 ? `…${chars.slice(-109).join('')}` : line;
}

function clipActivity(value: string, max = 60): string {
  const chars = [...singleLine(value)];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('');
}

function basename(value: string): string {
  const clean = value.replace(/[\\/]+$/, '');
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] || clean;
}

function firstArg(args: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

export function toolOperation(name: string): ToolOperationKind {
  if (/^(web_search|skill_search|material_search|search_knowledge|kb_search|search_files|grep_files|list_files|glob|grep|search)/.test(name)) return 'searching';
  if (/^(read_file|stat_file|office_read|skill_read)/.test(name)) return 'reading';
  if (/^(write_file|edit_file|edit_office|create_artifact|create_docx|create_pptx|create_xlsx|publish_outputs|html_to_pdf|markdown_to_pdf)/.test(name)) return 'writing';
  if (/^(dispatch_to|cogseed_delegate|hand_off_to|delegate|collaborate)/.test(name)) return 'collaborating';
  return 'working';
}

/** One-line tool action text, mirroring HOB's router activity labels. */
export function toolActivityLabel(name: string, rawArgs: unknown, t: ActivityT): string {
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs as Record<string, unknown> : {};
  const path = firstArg(args, ['path', 'file_path', 'file']);
  const target = basename(path || firstArg(args, ['name', 'title', 'target', 'url']));
  const query = firstArg(args, ['query', 'pattern', 'keyword', 'q']);
  let label: string;
  switch (name) {
    case 'read_file':
    case 'stat_file':
    case 'office_read':
      label = t('rendererNext.activity.reading', '正在读取 {target}', { target: target || t('rendererNext.activity.file', '文件') });
      break;
    case 'write_file':
    case 'create_artifact':
    case 'create_docx':
    case 'create_pptx':
    case 'create_xlsx':
    case 'html_to_pdf':
    case 'markdown_to_pdf':
      label = t('rendererNext.activity.writing', '正在写入 {target}', { target: target || t('rendererNext.activity.file', '文件') });
      break;
    case 'edit_file':
    case 'edit_office':
      label = t('rendererNext.activity.editing', '正在修改 {target}', { target: target || t('rendererNext.activity.file', '文件') });
      break;
    case 'bash':
      label = t('rendererNext.activity.running', '正在运行 {target}', { target: clipActivity(firstArg(args, ['command', 'cmd']) || 'command', 40) });
      break;
    case 'search_files':
    case 'grep_files':
    case 'list_files':
      label = query
        ? t('rendererNext.activity.finding', '正在查找 {target}', { target: clipActivity(query, 36) })
        : t('rendererNext.activity.findingPlain', '正在查找文件');
      break;
    case 'web_search':
    case 'skill_search':
    case 'material_search':
    case 'search_knowledge':
      label = t('rendererNext.activity.searching', '正在搜索 {target}', { target: clipActivity(query || target || name, 36) });
      break;
    case 'web_fetch':
      label = t('rendererNext.activity.web', '读取网页');
      break;
    case 'dispatch_to':
      label = t('rendererNext.activity.delegating', '交给「{name}」', { name: firstArg(args, ['target_name', 'agent_name', 'assistant_name', 'name']) || t('rendererNext.activity.assistant', '助手') });
      break;
    case 'hand_off_to':
      label = t('rendererNext.activity.handingBack', '交回');
      break;
    case 'publish_outputs':
      label = t('rendererNext.activity.delivering', '正在交付产物');
      break;
    case 'cognition_ontology_query':
    case 'read_cognition_status':
      label = t('rendererNext.activity.cognition', '正在查询认知资产');
      break;
    default:
      label = t('rendererNext.activity.tool', '调用工具 {name}', { name });
  }
  return clipActivity(label, 60);
}

export type ProcessActivity =
  | { kind: 'thinking'; chunk: string }
  | { kind: 'status'; label: string }
  | { kind: 'tool'; phase: 'start'; toolName: string; label: string; operation: ToolOperationKind; id?: string }
  | { kind: 'tool'; phase: 'end'; toolName?: string; id?: string }
  | { kind: 'text' };

/** Decode one group-chat process frame into a one-line live activity update. */
export function processActivity(data: unknown, t: ActivityT): ProcessActivity | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const frame = data as Record<string, unknown>;
  if (frame.type === 'progress') {
    const text = typeof frame.text === 'string' ? frame.text : '';
    if (!text.trim()) return undefined;
    if (frame.origin === 'thinking') return { kind: 'thinking', chunk: text };
    return { kind: 'status', label: clipActivity(text, 90) };
  }
  if (frame.type === 'delta') return { kind: 'text' };
  if (frame.type === 'event') {
    const event = frame.event && typeof frame.event === 'object' ? frame.event as Record<string, unknown> : undefined;
    const tool = event?.stream === 'tool' && event.data && typeof event.data === 'object'
      ? event.data as Record<string, unknown> : undefined;
    if (!tool) return undefined;
    if (tool.phase === 'start') {
      const name = typeof tool.name === 'string' ? tool.name : '';
      return {
        kind: 'tool', phase: 'start', toolName: name,
        label: toolActivityLabel(name, tool.arguments, t),
        operation: toolOperation(name),
        ...(typeof tool.id === 'string' && tool.id ? { id: tool.id } : {}),
      };
    }
    if (tool.phase === 'end') return {
      kind: 'tool', phase: 'end',
      ...(typeof tool.name === 'string' && tool.name ? { toolName: tool.name } : {}),
      ...(typeof tool.id === 'string' && tool.id ? { id: tool.id } : {}),
    };
  }
  return undefined;
}
