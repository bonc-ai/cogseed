/**
 * DeepSeek Harness headless overlay builder.
 *
 * The problem this exists for, measured on a real machine (dsh 0.2.1-rc.5):
 *
 *   - `dsh headless` composes `dsh-base` + the headless patch. That base sets
 *     `agent-default-model` to `deepseek-official` / `deepseek-flash`, served by
 *     `llm-deepseek-api-key` against the public `api.deepseek.com`, keyed by the
 *     `DEEPSEEK_API_KEY` credential reference.
 *   - The GUI runs the `desktop` profile, whose user patch routinely *replaces*
 *     that route with an internal/compat gateway (here: `deepseek-vip` on
 *     `http://10.1.12.1:3103/v1`, keyed by `DEEPSEEK_VIP_API_KEY`). A profile's
 *     user patch is per profile, so headless never sees it.
 *   - Result: the GUI answers fine while `dsh headless` fails with
 *     `AUTH: ... Your api key: ****xxxx is invalid` — the stored public key is
 *     stale, the working VIP key is never consulted.
 *
 * So CogSeed hands headless an overlay that (a) re-enables the credential store
 * the shipped headless patch disables, and (b) re-applies the model-routing rows
 * the user's desktop profile already chose. Copying the routing rows is safe:
 * DSH resolves secrets through `apiKeyEnv` references, never literals, and the
 * builder refuses any row that carries a literal secret — CogSeed must not grow
 * a copy of someone's API key in its own data directory.
 *
 * Verified end-to-end: with this overlay `dsh headless` answers through the
 * internal VIP route (`DSH_OK`), without it the same run fails AUTH.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createLogger } from '../../logger.js';
import { variantRoot } from '../p3394_bridge/runtime-paths.js';

const log = createLogger('local-agents:dsh-overlay');

/** Routing rows worth inheriting from the GUI profile. Anything else in that
 *  patch belongs to the desktop surface (UI plugins, MCP servers) and would not
 *  mount in headless. */
export const DSH_ROUTE_ROW_IDS = ['llm-deepseek', 'llm-pi-ai', 'agent-default-model'] as const;

/** Rows that restore the credential store the headless bundle disables. This is
 *  the documented opt-in (see @deepseek-ai/dsh-headless/README "Credentials"). */
const CREDENTIAL_ROWS = [
  '- id: credentials\n  disabled: false',
  '- id: authorization\n  disabled: false',
  '- id: deepseek-account\n  disabled: false',
];

/** A literal secret assignment inside a row: `apiKey: sk-…`, `token: "…"`.
 *  `apiKeyEnv:` is a reference, not a value, so it must NOT match. */
const LITERAL_SECRET_RE = /^\s+(?:apiKey|token|secret|password)\s*:\s*["']?[^\s"'#]+/m;

export interface ComposedDshOverlay {
  /** YAML to hand `dsh --patch`. Always contains the credential rows. */
  yaml: string;
  /** Row ids copied from the GUI profile. Empty when nothing was inherited. */
  inheritedRows: string[];
  /** Why routing was not inherited; absent on success. */
  reason?: 'no_desktop_patch' | 'literal_secret_refused' | 'no_route_rows';
}

/** Split a patch document into top-level `- id: <name>` blocks, preserving the
 *  source text verbatim (indentation and nested lists included).
 *
 *  A block ends at the next column-0 line — `- id:`, `- insert:`, a top-level
 *  key, or a comment — not merely at the next `- id:`. That distinction is
 *  load-bearing: a desktop patch's `- insert:` block can carry MCP servers with
 *  Authorization headers, and swallowing it into the preceding routing row would
 *  copy a bearer token into CogSeed's data tree. */
export function splitPatchRows(source: string): Map<string, string> {
  const rows = new Map<string, string>();
  let currentId: string | null = null;
  let buffer: string[] = [];
  const flush = () => {
    if (currentId && buffer.length) {
      const text = buffer.join('\n').replace(/\s+$/, '');
      if (!rows.has(currentId)) rows.set(currentId, text);
    }
    buffer = [];
  };
  for (const line of String(source || '').split('\n')) {
    const match = /^- id:\s*([A-Za-z0-9_.-]+)\s*$/.exec(line);
    if (match) {
      flush();
      currentId = match[1];
      buffer = [line];
      continue;
    }
    const topLevel = line.length > 0 && !/^\s/.test(line);
    if (topLevel) {
      flush();
      currentId = null;
      continue;
    }
    if (currentId) buffer.push(line);
  }
  flush();
  return rows;
}

/**
 * Compose the overlay from the GUI profile's patch text (null when unreadable).
 * Pure: no filesystem access, so the security rule below is directly testable.
 */
export function composeDshOverlay(desktopPatch: string | null): ComposedDshOverlay {
  if (desktopPatch === null) {
    return { yaml: CREDENTIAL_ROWS.join('\n') + '\n', inheritedRows: [], reason: 'no_desktop_patch' };
  }
  const rows = splitPatchRows(desktopPatch);
  const inheritedRows: string[] = [];
  const picked: string[] = [];
  for (const id of DSH_ROUTE_ROW_IDS) {
    const row = rows.get(id);
    if (!row) continue;
    if (LITERAL_SECRET_RE.test(row)) {
      // Never copy a literal key into CogSeed's data tree. Fall back to the
      // credential-only overlay: the run may still work through the public
      // API-key route, and the user keeps the secret in one place.
      log.warn('refusing to inherit DeepSeek Harness model route: row carries a literal secret', { rowId: id });
      return { yaml: CREDENTIAL_ROWS.join('\n') + '\n', inheritedRows: [], reason: 'literal_secret_refused' };
    }
    inheritedRows.push(id);
    picked.push(row);
  }
  if (!picked.length) {
    return { yaml: CREDENTIAL_ROWS.join('\n') + '\n', inheritedRows, reason: 'no_route_rows' };
  }
  return { yaml: [...CREDENTIAL_ROWS, ...picked].join('\n') + '\n', inheritedRows };
}

function dshHome(): string {
  const fromEnv = (process.env.DSH_HOME || '').trim();
  return fromEnv || path.join(os.homedir(), '.dsh');
}

/** The profile the desktop app boots; overridable for custom deployments. */
function routeProfile(): string {
  return (process.env.COGSEED_DSH_ROUTE_PROFILE || '').trim() || 'desktop';
}

export function dshOverlayPath(): string {
  return path.join(variantRoot(), 'external-gateways', 'dsh', 'headless.patch.yml');
}

/**
 * Build (or refresh) the overlay on disk and return its path.
 *
 * Refreshed on every gateway start so a model route the user changes in the
 * Harness UI reaches the next turn. Best-effort: any failure degrades to "no
 * overlay", which the caller treats as the bare headless template.
 */
export function ensureDshHeadlessOverlay(): { path: string | null; inheritedRows: string[]; reason?: string } {
  try {
    const profilePatch = path.join(dshHome(), 'profiles', routeProfile(), 'cordis.patch.yml');
    let source: string | null = null;
    try {
      source = fs.readFileSync(profilePatch, 'utf8');
    } catch {
      // No GUI profile on this machine (headless-only install) → credential
      // rows only.
      source = null;
    }
    const composed = composeDshOverlay(source);
    const target = dshOverlayPath();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    let existing = '';
    try { existing = fs.readFileSync(target, 'utf8'); } catch { /* first write */ }
    if (existing !== composed.yaml) {
      const tmp = `${target}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, composed.yaml, { mode: 0o600 });
      fs.renameSync(tmp, target);
      log.info('DeepSeek Harness headless overlay written', {
        inherited: composed.inheritedRows,
        ...(composed.reason ? { reason: composed.reason } : {}),
      });
    }
    return {
      path: target,
      inheritedRows: composed.inheritedRows,
      ...(composed.reason ? { reason: composed.reason } : {}),
    };
  } catch (error) {
    log.warn('DeepSeek Harness headless overlay unavailable', { error: String(error) });
    return { path: null, inheritedRows: [], reason: 'write_failed' };
  }
}
