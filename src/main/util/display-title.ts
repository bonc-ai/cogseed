import { redactPaths } from './redact';

const GENERIC_DISPLAY_TITLES = new Set([
  'Conversation task', 'Agent conversation', 'Group Chat run', 'CogSeed task',
  'Local CLI task', 'Commander turn', 'Agent turn', 'Worker turn',
]);

/**
 * Build a short, safe title for user-facing task lists.
 * Generic runtime placeholders return undefined so callers can fall back to a
 * submitted prompt or another stable label.
 */
export function displayTitle(raw?: string): string | undefined {
  const line = raw?.trimStart().split(/[\r\n]/, 1)[0]?.replace(/^[#>*\-\s]+/, '').trim();
  if (!line || GENERIC_DISPLAY_TITLES.has(line)) return undefined;
  const title = redactPaths(line.replace(/\s+/g, ' '))
    .replace(/\bBearer\s+\S+/gi, '[redacted]')
    .replace(/\b(?:token|secret|password|api[_-]?key)\s*[:=]\s*(?:"[^"]*"|'[^']*'|\S+)/gi, '[redacted]')
    .replace(/\b(?:secret-token|secret_|sk-|ghp_|rT_)[a-z0-9_-]*/gi, '[redacted]');
  const chars = Array.from(title);
  return chars.length > 80 ? chars.slice(0, 79).join('').trimEnd() + '…' : title;
}
