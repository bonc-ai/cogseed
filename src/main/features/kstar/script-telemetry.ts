/**
 * Structured telemetry & secret-redaction helpers for skill script invocations.
 *
 * Parses both explicit skill tools (`run_skill`/`skill_run`) and shell commands
 * invoking `bin/run-skill.cjs <skillId> <scriptBase> [-- args...]`, scrubbing
 * credential-like patterns before anything is persisted into KSTAR envelopes.
 */
import { createHash } from 'node:crypto';
import { safeId } from '../../storage';

export interface ParsedSkillScriptInvocation {
  skillId: string;
  script: string;
  argsSummary?: string;
}

const SECRET_PATTERNS: ReadonlyArray<{ re: RegExp; replacement: string }> = [
  { re: /\b(?:sk|pk|rk|ghp|gho|github_pat|xoxb|xoxp|AIza)[-_A-Za-z0-9]{12,}\b/g, replacement: '***REDACTED***' },
  { re: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, replacement: 'Bearer ***REDACTED***' },
  // Quoted key/value pairs: API_KEY="...", token='...', {"api_key": "..."}, api_key: "..."
  { re: /(["']?\b(?:[A-Za-z0-9]+[_-]){0,3}(?:api[_-]?key|token|secret|password|passwd|auth(?:orization)?)\b["']?\s*[=:]\s*)(["'])(?:\\.|(?!\2)[^\\\n])+\2/gi, replacement: '$1$2***REDACTED***$2' },
  // Unquoted key/value pairs: api_key=abc, api_key: abc, --api-key=my-secret
  { re: /(["']?\b(?:[A-Za-z0-9]+[_-]){0,3}(?:api[_-]?key|token|secret|password|passwd|auth(?:orization)?)\b["']?\s*[=:]\s*)([^\s'"&;,}\]]+)/gi, replacement: '$1***REDACTED***' },
  // CLI flags with quoted values: --token "my-secret", --token='my-secret', --key="..."
  { re: /(--(?:api-key|token|secret|password|key)(?:\s+|=))(["'])(?:\\.|(?!\2)[^\\\n])+\2/gi, replacement: '$1$2***REDACTED***$2' },
  // CLI flags with unquoted values: --token my-secret, --api-key=my-secret, --key=my-secret
  { re: /(--(?:api-key|token|secret|password|key)(?:\s+|=))([^\s'"&;,}\]]+)/gi, replacement: '$1***REDACTED***' },
];

export function redactScriptTelemetryText(raw: string | undefined, maxChars = 600): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let text = raw.replace(/\r\n/g, '\n').trim();
  if (!text) return undefined;
  for (const { re, replacement } of SECRET_PATTERNS) {
    text = text.replace(re, replacement);
  }
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

function tokenizeCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function normalizeScriptName(raw: string): string | undefined {
  const cleaned = raw.trim().replace(/^scripts[\\/]/, '');
  if (!cleaned || cleaned.includes('/') || cleaned.includes('\\') || cleaned === '.' || cleaned === '..') {
    return undefined;
  }
  return cleaned.slice(0, 120);
}

/**
 * Parse a shell command string for a `bin/run-skill.cjs <skillId> <script> [-- args...]` invocation.
 */
export function parseRunSkillShellCommand(command: string | undefined): ParsedSkillScriptInvocation | undefined {
  if (typeof command !== 'string' || !command.includes('run-skill.cjs')) return undefined;
  const tokens = tokenizeCommand(command);
  const idx = tokens.findIndex((tok) => /(?:^|[\\/])run-skill\.cjs$/i.test(tok));
  if (idx < 0 || idx + 2 >= tokens.length) return undefined;
  const skillId = tokens[idx + 1]?.trim();
  const script = normalizeScriptName(tokens[idx + 2] || '');
  if (!skillId || !safeId(skillId) || !script) return undefined;
  const tail = tokens.slice(idx + 3);
  const stopIdx = tail.findIndex((tok) => tok === '&&' || tok === '||' || tok === ';' || tok === '|');
  const rawArgs = (stopIdx >= 0 ? tail.slice(0, stopIdx) : tail).filter((tok, i) => !(i === 0 && tok === '--'));
  const argsSummary = rawArgs.length ? redactScriptTelemetryText(rawArgs.join(' '), 240) : undefined;
  return { skillId, script, ...(argsSummary ? { argsSummary } : {}) };
}

/**
 * Parse any tool invocation (`run_skill`, `skill_run`, `bash`, `exec`, `shell`) into
 * a structured skill script invocation when present.
 */
export function extractSkillScriptInvocation(
  toolName: string,
  input: Record<string, unknown> | undefined,
): ParsedSkillScriptInvocation | undefined {
  if (!input || typeof input !== 'object') return undefined;
  if (toolName === 'run_skill' || toolName === 'skill_run') {
    const rawSkill = typeof input.skill_id === 'string'
      ? input.skill_id.trim()
      : typeof input.skillId === 'string'
        ? input.skillId.trim()
        : '';
    if (!rawSkill || !safeId(rawSkill)) return undefined;
    const rawScript = typeof input.script === 'string'
      ? input.script
      : typeof input.script_name === 'string'
        ? input.script_name
        : typeof input.entrypoint === 'string'
          ? input.entrypoint
          : '';
    const script = normalizeScriptName(rawScript);
    if (!script) return undefined;
    const argsRaw = Array.isArray(input.args)
      ? input.args.map((v) => String(v)).join(' ')
      : typeof input.args === 'string'
        ? input.args
        : '';
    const argsSummary = redactScriptTelemetryText(argsRaw, 240);
    return { skillId: rawSkill, script, ...(argsSummary ? { argsSummary } : {}) };
  }
  if (toolName === 'bash' || toolName === 'exec' || toolName === 'shell' || toolName === 'run_command') {
    const cmd = typeof input.command === 'string'
      ? input.command
      : typeof input.cmd === 'string'
        ? input.cmd
        : typeof input.script === 'string'
          ? input.script
          : '';
    return parseRunSkillShellCommand(cmd);
  }
  return undefined;
}

/** Extract an integer exit code from a tool result object or error message if present. */
export function extractExitCodeFromToolResult(data: {
  exitCode?: unknown;
  code?: unknown;
  error?: unknown;
  text?: unknown;
}): number | undefined {
  for (const candidate of [data.exitCode, data.code]) {
    if (typeof candidate === 'number' && Number.isInteger(candidate)) return candidate;
  }
  const combined = `${typeof data.error === 'string' ? data.error : ''}\n${typeof data.text === 'string' ? data.text : ''}`;
  const match = /\b(?:exit(?:ed)?(?:\s+with)?(?:\s+code)?|status)\s*[:=]?\s*(-?\d+)\b/i.exec(combined);
  if (match) {
    const parsed = Number.parseInt(match[1], 10);
    if (Number.isInteger(parsed)) return parsed;
  }
  return undefined;
}

/** Stable fingerprint for cooldown deduplication of recurring script failures. */
export function computeScriptErrorFingerprint(input: {
  skillId: string;
  script: string;
  errorText?: string;
  exitCode?: number;
}): string {
  const normalizedErr = String(input.errorText || '')
    .toLowerCase()
    .replace(/(?:\/[\w.-]+)+/g, '<path>')
    .replace(/[a-z]:\\[\w\\.-]+/gi, '<path>')
    .replace(/\bline\s+\d+\b/g, 'line <n>')
    .replace(/\b\d{4,}\b/g, '<num>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
  return 'sfe-' + createHash('sha256')
    .update(JSON.stringify([input.skillId, input.script, input.exitCode ?? '', normalizedErr]))
    .digest('hex')
    .slice(0, 20);
}
