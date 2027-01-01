// Display only. Never change the durable transcript, form payload or user input.
// In particular, a code sample may contain an entire example reply.
function literalLines() {
  let fence = '';
  return (line: string) => {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = '';
      return true;
    }
    if (marker) { fence = marker; return true; }
    return /^(?: {4}|\t)/.test(line);
  };
}

// In a reply, operators between operands are literal. Recognize complete
// spans only and consume code, reference and URL tokens before decoration.
export function replyInline(line: string) {
  const parts: { tag?: 'code' | 'strong' | 'em' | 'del'; text: string; raw: string }[] = [];
  const tokens = /(`+)([^`\n]*)(?:\1|$)|https?:\/\/\S+|\[\[ontology:[^\n]*?\]\]|(?<![\w*\\)])(\*\*|\*|~~)(?![\s*~])([^*`~\n]*?[^\s*`~])\3(?![\w*(])/g;
  let start = 0;
  for (const match of line.matchAll(tokens)) {
    const [raw, fence, code, marker, body] = match;
    const before = line.slice(start, match.index);
    if (before) parts.push({ text: before, raw: before });
    if (fence && raw.length === code.length + fence.length * 2) parts.push({ tag: 'code', text: code, raw });
    else if (marker) parts.push({ tag: marker === '**' ? 'strong' : marker === '*' ? 'em' : 'del', text: body, raw });
    else parts.push({ text: raw, raw });
    start = match.index + raw.length;
  }
  if (start < line.length) parts.push({ text: line.slice(start), raw: line.slice(start) });
  return parts;
}

function plainLine(line: string, rich = false) {
  const value = line
    .replace(/^ {0,3}#{1,6}[ \t]+(?=\S)/, '')
    .replace(/^ {0,3}[-*•][ \t]+(?=\*\*|[\p{L}]|✨|🔹|🔸|📌)/u, '')
    .replace(/^(?:✨|🔹|🔸|📌|◆|▪)\uFE0F?[ \t]*(?=\S)/u, '');
  return rich || !value.includes('**') ? value : replyInline(value)
    .map(part => part.tag === 'strong' ? part.text : part.raw).join('');
}

export function assistantProse(text: string, live = false, rich = false): string {
  const literal = literalLines();
  const lines = text.split('\n');
  return lines.flatMap((line, index) => {
    if (literal(line)) return [line];
    if (/^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line) && lines.length > 1) return [];
    if (/^\s*<(?:p|h[1-6]|strong|b|ul|ol|li|div)(?:\s|>)/i.test(line) && !line.includes('`')) {
      return [cellText(line)];
    }
    const clean = line.replace(/`+[^`]*(?:`+|$)|<span(?:\s[^<>]*)?>([^<>]*)<\/span>/gi,
      (raw, inner?: string) => inner ?? raw);
    const value = plainLine(clean, rich);
    return [live && index === lines.length - 1 && !/^\*\*[^*]+\*\*/.test(value) ? value.replace(/^\*\*(?=[\p{L}]|$)/u, '') : value];
  }).join('\n');
}

type Table = { kind: 'table'; caption?: string; headers?: string[]; rows: string[][] };
export type ReplyCode = { kind: 'code'; language: string; source: string; pending: boolean };
type ReplyBlock = { kind: 'text'; text: string } | Table | ReplyCode;

const SOURCE_REQUEST = /源码|源代码|代码|原文|示例|贴出|贴出来|ソース|コード|\b(?:code|source|snippet|inline|código|fonte)\b/i;
const SOURCE_DENIED = /(?:不要|别|无需|不用|不必|省略|隐藏|去掉|不展示|不显示|不贴|不输出|勿|免)[^。！？\n，,]{0,10}(?:源码|源代码|代码|原文|贴出|ソース|コード|source|code)|\b(?:don'?t|do\s+not|no|without|omit|hide|skip)[^.!?\n]{0,20}\b(?:source|code|snippet)\b/i;

export function fileSourceCandidate(blocks: ReplyBlock[], request?: string): ReplyCode | undefined {
  if (!request || !/文件|生成|保存|导出|网页|制作|ファイル|保存|書き出|\b(?:file|save|export|generate|arquivo|salvar|gerar)\b/i.test(request)) return;
  if (SOURCE_REQUEST.test(request) && !SOURCE_DENIED.test(request)) return;
  const code = blocks.filter(block => block.kind === 'code');
  if (code.length !== 1 || code[0].pending || !code[0].source.trim() || code[0].source.length > 2 * 1024 * 1024) return;
  return code[0];
}

// Parse table data only. No model markup, attributes or URLs enter the DOM as HTML.
const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function withoutHiddenContent(raw: string) {
  return raw.replace(/<!--[\s\S]*?(?:-->|$)|<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '');
}

function cellText(raw: string) {
  return plainLine(withoutHiddenContent(raw)
    .replace(/<br\s*\/?>|<\/(?:p|li|div|h[1-6])>/gi, '\n')
    .replace(/<\/?[a-z][\w-]*(?:\s[^<>]*)?\/?>/gi, '')
    .replace(/<\/?(?:t|tr|td|th|tbody|thead|table)$/i, '')
    .replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (raw, entity: string) => {
      if (!entity.startsWith('#')) return entities[entity.toLowerCase()];
      const n = Number(entity.slice(1).replace(/^x/i, '0x'));
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : raw;
    }).trim());
}

function htmlTable(body: string, pending: boolean): Table {
  const table: Table = { kind: 'table', rows: [] };
  const caption = /<caption\b[^<>]*>([\s\S]*?)<\/caption>/i.exec(body);
  if (caption) table.caption = cellText(caption[1]);
  for (const row of body.split(/<tr\b[^<>]*>/i).slice(1)) {
    if (pending && !/<\/tr\s*>/i.test(row)) break;
    const cells = row.split(/<t[dh]\b[^<>]*>/i).slice(1).map(cell => cellText(cell.split(/<\/t[dh]\s*>/i, 1)[0]));
    if (!cells.length) continue;
    if (!table.headers && !table.rows.length && /^\s*<th\b/i.test(row)) table.headers = cells;
    else table.rows.push(cells);
  }
  return table;
}

function pipeCells(line: string) {
  const cells = [''];
  const trimmed = line.trim();
  for (const part of trimmed.match(/`+[^`]*(?:`+|$)|\\[\s\S]|\||[^`\\|]+|\\/g) ?? []) {
    if (part === '|') cells.push('');
    else cells[cells.length - 1] += part === '\\|' ? '|' : part;
  }
  if (cells[0] === '') cells.shift();
  if (cells.at(-1) === '') cells.pop();
  return cells.map(cell => {
    const value = cell.trim();
    return plainLine(value.includes('`') ? value : value.replace(/<br\s*\/?>/gi, '\n'));
  });
}

function tableStart(line: string) {
  for (const match of line.matchAll(/`+[^`]*(?:`+|$)|<table(?:\s[^<>]*)?>/gi)) {
    if (match[0].startsWith('<')) return match;
  }
}

// Match a single explicit list in the immediately preceding prose. Compare
// strings, never rounded numbers or inferred semantics. Keep every qualifier.
function repeatedList(lines: string[], table: Table) {
  if (table.rows.length < 2 || !table.headers || table.caption) return;
  const bullet = /^ {0,3}[-*•][ \t]+/;
  const first = lines.findIndex(line => bullet.test(line));
  if (first < 0 || lines.some(line => /^ {0,3}(?:`{3,}|~{3,})/.test(line))) return;
  if (lines.filter(line => bullet.test(line)).length !== table.rows.length) return;
  const keys = new Set<string>();
  const rows: string[][] = [];
  for (const [index, row] of table.rows.entries()) {
    const line = lines[first + index];
    if (!line || !bullet.test(line) || row.length !== table.headers.length) return;
    const [key, value] = row;
    if (!key || !value || keys.has(key)) return;
    keys.add(key);
    const item = /^([^:：]+)[:：]\s*(.+)$/.exec(plainLine(line.replace(bullet, '')).trim());
    if (!item || item[1].trim() !== key || !item[2].startsWith(value)) return;
    const note = item[2].slice(value.length).trim();
    if (note && !/^(?:（[^（）]+）|\([^()]+\))$/.test(note)) return;
    rows.push(note ? [key, value + '\n' + note, ...row.slice(2)] : row);
  }
  return { first, rows };
}

export function assistantReplyBlocks(text: string, live = false, rich = false): ReplyBlock[] {
  if (!/^ {0,3}(?:`{3,}|~{3,}|<!doctype\s+html\b|<html(?:\s|>))/im.test(text)) return proseBlocks(text, live, rich);
  const blocks: ReplyBlock[] = [];
  const lines = text.split('\n');
  let start = 0;
  function flush(end: number, streaming = false) {
    const value = lines.slice(start, end).join('\n').replace(/^(?:\r?\n)+|(?:\r?\n)+$|\r$/g, '');
    if (value.trim()) blocks.push(...proseBlocks(value, streaming, rich));
  }
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)/.exec(line);
    const html = /^ {0,3}(?:<!doctype\s+html\b|<html(?:\s|>))/i.test(line);
    if (!fence && !html) continue;
    if (fence?.[1][0] === '`' && fence[2].includes('`')) continue;
    flush(index);
    const marker = fence?.[1];
    const language = html ? 'html' : /^[\w.+#-]{1,32}(?=\s|$)/.exec(fence![2].trim())?.[0] ?? '';
    const first = marker ? index + 1 : index;
    let end = first;
    let htmlClose: RegExpExecArray | null = null;
    while (end < lines.length) {
      if (marker) {
        const found = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(lines[end]);
        if (found?.[1].startsWith(marker)) break;
      } else {
        htmlClose = /<\/html\s*>/i.exec(lines[end]);
        if (htmlClose) break;
      }
      end++;
    }
    const closed = end < lines.length;
    const trailing = htmlClose ? lines[end].slice(htmlClose.index + htmlClose[0].length) : '';
    const source = (marker
      ? lines.slice(first, end)
      : htmlClose
        ? [...lines.slice(first, end), lines[end].slice(0, htmlClose.index + htmlClose[0].length)]
        : lines.slice(first, end + 1)).join('\n').replace(/\r$/, '');
    blocks.push({ kind: 'code', language, source, pending: live && !closed });
    start = end + 1;
    index = end;
    if (trailing.trim()) blocks.push(...proseBlocks(trailing.trim(), live, rich));
  }
  flush(lines.length, live);
  return blocks;
}

function proseBlocks(text: string, live: boolean, rich: boolean): ReplyBlock[] {
  if (!/[|<]/.test(text)) return [{ kind: 'text', text: assistantProse(text, live, rich) }];
  const blocks: ReplyBlock[] = [];
  const literal = literalLines();
  const lines = text.split(/\r?\n/);
  const prose: string[] = [];
  function flush(streaming = false) {
    const value = assistantProse(prose.join('\n'), streaming, rich).replace(/^\n+|\n+$/g, '');
    if (value) blocks.push({ kind: 'text', text: value });
    prose.length = 0;
  }
  function emitTable(table: Table, complete: boolean) {
    const match = complete && repeatedList(prose, table);
    if (match) {
      const after = prose.splice(match.first + match.rows.length);
      prose.length = match.first;
      flush();
      blocks.push({ ...table, rows: match.rows });
      while (after.at(-1) === '') after.pop();
      for (const line of after) prose.push(line);
      return;
    }
    flush();
    if (table.headers || table.rows.length) blocks.push(table);
  }
  inputLines: for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    if (literal(line)) { prose.push(line); continue; }
    // Only consider tags outside inline code. Consume each input line once,
    // including multi-line HTML with indented rows and split streaming tags.
    while (line.includes('<')) {
      const start = tableStart(line);
      if (!start) break;
      const before = line.slice(0, start.index);
      const source = [line.slice(start.index + start[0].length)];
      while (!/<\/table\s*>/i.test(source.at(-1)!) && i + 1 < lines.length) source.push(lines[++i]);
      const last = source.pop()!;
      const end = /<\/table\s*>/i.exec(last);
      source.push(last.slice(0, end?.index));
      const body = withoutHiddenContent(source.join('\n'));
      const table = htmlTable(body, !end && live);
      if (!table.headers && !table.rows.length && (end || !live)) {
        // A literal tag or a malformed fragment is not evidence of a table.
        // Never silently discard a message that cannot be parsed.
        prose.push(before + start[0] + source.join('\n') + (end?.[0] ?? '') + (end ? last.slice(end.index + end[0].length) : ''));
        line = '';
        break;
      }
      if (before) prose.push(before);
      emitTable(table, Boolean(end));
      line = end ? last.slice(end.index + end[0].length) : '';
      if (!end && !live) {
        const tail = body.split(/<\/tr\s*>/i).at(-1)!;
        if (tail !== body && !/<tr\b/i.test(tail)) line = cellText(tail);
      }
      // An exhausted table line is not another blank paragraph.
      if (!line) continue inputLines;
    }
    const separator = lines[i + 1];
    // While the model is spelling out a pipe header, the separator cannot
    // yet distinguish it from prose. Buffer just this candidate line.
    if (live && /^ {0,3}\|/.test(line) && (i === lines.length - 1 ||
      (i === lines.length - 2 && /^\s*\|?\s*:?\s*$/.test(separator)))) break;
    if (line.includes('|') && separator?.includes('|') && /^[\s|:-]+$/.test(separator)) {
      const headers = pipeCells(line);
      const rules = pipeCells(separator);
      const pending = live && i + 2 === lines.length;
      if (headers.length > 1 && rules.length && rules.every(cell => /^:?-+:?$/.test(cell))
        && (rules.length === headers.length || (pending && rules.length < headers.length))) {
        const rows: string[][] = [];
        i++;
        while (lines[i + 1]?.includes('|')) {
          const row = pipeCells(lines[i + 1]);
          if (live && i + 2 === lines.length && (row.length < headers.length || !lines[i + 1].trimEnd().endsWith('|'))) {
            i++;
            break;
          }
          if (row.length !== headers.length) break;
          rows.push(row);
          i++;
        }
        emitTable({ kind: 'table', headers, rows }, !live || i + 1 < lines.length);
        continue;
      }
    }
    if (live && i === lines.length - 1 && !line.includes('`')) {
      line = line.replace(/<(?:t(?:a(?:b(?:l(?:e(?:\s[^<>]*)?)?)?)?)?)?$/i, '');
    }
    prose.push(line);
  }
  flush(live);
  return blocks;
}
