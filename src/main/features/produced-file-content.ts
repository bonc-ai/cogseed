/** Pure bounded scanner for output content. One JSON document, JSONL line,
 * Markdown line or logical CSV record is bounded; the file may span many
 * such records. A parse/limit failure is not evidence of a missing field. */
export type OutputIssue = 'incomplete_content' | 'validation_incomplete';
const limit = 1024 * 1024;
const missingValue = /^(?:未获取(?:到)?(?:数据|信息)?|未读取|待补充|待填写|暂无数据|not retrieved|not obtained|TBD)$/iu;
const amountKey = /(?:金额|价格|单价|总价|^(?:amount|total|price|(?:total|invoice|paid)[_ ]?amount)$)/iu;
const noteKey = /^(?:备注|说明|notes?|comments?|remarks?)$/iu;

// Plain-text evidence and Markdown tables are not structured transports.
export function hasMissingOutputValue(text: string): boolean {
  for (const cell of text.split(/[|\t,\r\n]/)) {
    const value = cell.trim().replace(/^.{1,100}?[:：=]\s*/u, '').trim();
    if (value.length > 100) continue;
    if (missingValue.test(value.replace(/^[\s"'*\[({>-]+|[\s"'*\])}。.!！]+$/gu, ''))) return true;
  }
  return false;
}

function missingCell(key: string, value: unknown): boolean {
  if (noteKey.test(key)) return false;
  const text = typeof value === 'string' ? value.trim() : '';
  return (text.length <= 100 && missingValue.test(text.replace(/[。.!！]+$/u, '').trimEnd())) || (amountKey.test(key) &&
    (value == null || (typeof value === 'string' && /^(?:null|N\/A|[-—]+)?$/iu.test(text))));
}

function jsonIssue(record: string): OutputIssue | undefined {
  const pending: unknown[] = [];
  try { pending.push(JSON.parse(record)); }
  catch { return 'validation_incomplete'; }
  while (pending.length) {
    const item = pending.pop();
    if (item && typeof item === 'object') {
      for (const [key, value] of Object.entries(item)) {
        if (value && typeof value === 'object') pending.push(value);
        else if (missingCell(key.trim(), value)) return 'incomplete_content';
      }
    } else if (missingCell('', item)) return 'incomplete_content';
  }
}

/** A quote at the end of a physical line ends a field. Within a quoted
 * field the delimiter and newline are data, and doubled quotes escape. */
function delimitedRows(separator: string) {
  let headers: string[] | undefined;
  let row: string[] = [], field = '', quoted = false, bytes = 0;
  return (line: string | null): OutputIssue | undefined => {
    if (line === null) return quoted ? 'validation_incomplete' : undefined;
    // Charge embedded CRLF as two source bytes. A record terminator is not part of the field.
    const cr = line.endsWith('\r');
    if (cr) line = line.slice(0, -1);
    bytes += Buffer.byteLength(line);
    if (bytes > limit) return 'validation_incomplete';
    if (!quoted && !line.trim() && !line.includes(separator)) { bytes = 0; return; }
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (quoted) {
        if (c !== '"') field += c;
        else if (line[i + 1] === '"') { field += '"'; i++; }
        else {
          quoted = false;
          if (i + 1 < line.length && line[i + 1] !== separator) return 'validation_incomplete';
        }
      } else if (c === separator) {
        row.push(field.trim());
        field = '';
      } else if (c === '"') {
        if (field) return 'validation_incomplete';
        quoted = true;
      } else field += c;
    }
    if (quoted) { field += '\n'; bytes += cr ? 2 : 1; return; }
    row.push(field.trim());
    const count = Math.max(headers?.length ?? 0, row.length);
    for (let i = 0; i < count; i++) {
      if (missingCell(headers?.[i] ?? '', row[i])) return 'incomplete_content';
    }
    headers ??= row;
    row = [];
    field = '';
    bytes = 0;
  };
}

export function outputScanner(ext: string) {
  const delimited = ext === 'csv' || ext === 'tsv' ? delimitedRows(ext === 'csv' ? ',' : '\t') : undefined;
  let pending = '', fence = '', hasText = false, first = true;
  function inspect(line: string): OutputIssue | undefined {
    const text = line.trim();
    if (text) hasText = true;
    if (delimited) return delimited(line);
    if (!text) return;
    if (ext === 'json' || ext === 'jsonl') return jsonIssue(text);
    const marker = /^(\x60{3,}|~{3,})/.exec(text)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && marker === text) fence = '';
      return;
    }
    if (marker) { fence = marker; return; }
    if (hasMissingOutputValue(text)) return 'incomplete_content';
  }
  return {
    push(chunk: string): OutputIssue | undefined {
      if (first) { chunk = chunk.replace(/^\uFEFF/, ''); first = false; }
      const lines = ext === 'json' ? [pending + chunk] : (pending + chunk).split('\n');
      pending = lines.pop()!;
      for (const line of lines) {
        if (Buffer.byteLength(line) > limit + Number(line.endsWith('\r'))) return 'validation_incomplete';
        const issue = inspect(line);
        if (issue) return issue;
      }
      if (Buffer.byteLength(pending) > limit + Number(ext !== 'json' && pending.endsWith('\r'))) return 'validation_incomplete';
    },
    finish(): OutputIssue | undefined {
      return inspect(pending) ?? delimited?.(null) ?? (hasText ? undefined : 'incomplete_content');
    },
  };
}
