// Display only. Never change the durable transcript, form payload or user input.
// Keep literal code, references, links, calculations and unmatched streaming
// delimiters intact. React still renders the result as text, never as HTML.
export function assistantProse(text: string): string {
  if (!/[*#•]|^-\s/m.test(text)) return text;
  let fence = '';
  return text.split('\n').map(line => {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = '';
      return line;
    }
    if (marker) { fence = marker; return line; }
    if (/^(?: {4}|\t)/.test(line)) return line;
    return line
      .replace(/^ {0,3}#{1,6}[ \t]+(?=\S)/, '')
      .replace(/^ {0,3}(?:[-*•])[ \t]+(?=\*\*|[\p{L}])/u, '')
      .replace(/`+[^`\n]*(?:`+|$)|https?:\/\/\S+|\[\[ontology:[^\n]*?\]\]|\*\*([^*\s](?:[^*\n]*?[^*\s])?)\*\*/g,
        (raw, emphasized?: string) => emphasized ?? raw);
  }).join('\n');
}
