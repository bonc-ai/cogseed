/**
 * Machine-local write-stability diagnostics for cognition direct writes and gates.
 *
 * Appends compact, content-free metadata records under `<uid>/local/` whenever
 * an ONTOLOGY.md optimistic-lock conflict or cognition write/admission gate
 * block occurs. Never stores user content, prompts, or snippets, never creates
 * a third knowledge store, and never writes during read-only queries.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { userLocalRoot } from '../../paths';
import { nowIso, safeId } from '../../storage';

export type CognitionWriteDiagnosticKind = 'version_conflict' | 'gate_blocked';

export type CognitionWriteDiagnosticSource =
  | 'ontology_md_store'
  | 'ontology_md_edit'
  | 'candidate_submission'
  | 'candidate_gate';

export interface CognitionWriteDiagnosticRecord {
  schemaVersion: 1;
  kind: CognitionWriteDiagnosticKind;
  source: CognitionWriteDiagnosticSource;
  ontologyId?: string;
  code?: string;
  at: string;
}

export interface CognitionWriteDiagnosticCounts {
  directWriteConflicts: number;
  gateBlocks: number;
}

const DIAGNOSTICS_FILENAME = 'cognition-write-diagnostics.jsonl';
const MAX_READ_BYTES = 2 * 1024 * 1024;

function diagnosticsFilePath(userId: string): string | null {
  if (!safeId(userId) || !process.env.COGSEED_WORKSPACE_ROOT) return null;
  try {
    return path.join(userLocalRoot(userId), DIAGNOSTICS_FILENAME);
  } catch {
    return null;
  }
}

function cleanToken(value: string | undefined, maxLen = 80): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLen);
}

/**
 * Best-effort append of a content-free write diagnostic event.
 * Never throws so callers never alter normal error/control flow.
 */
export function recordCognitionWriteDiagnostic(
  userId: string,
  event: {
    kind: CognitionWriteDiagnosticKind;
    source: CognitionWriteDiagnosticSource;
    ontologyId?: string;
    code?: string;
    at?: string;
  },
): void {
  const filePath = diagnosticsFilePath(userId);
  if (!filePath) return;
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const record: CognitionWriteDiagnosticRecord = {
      schemaVersion: 1,
      kind: event.kind,
      source: event.source,
      ...(cleanToken(event.ontologyId, 120) ? { ontologyId: cleanToken(event.ontologyId, 120) } : {}),
      ...(cleanToken(event.code, 80) ? { code: cleanToken(event.code, 80) } : {}),
      at: event.at || nowIso(),
    };
    fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, 'utf8');
  } catch {
    // Diagnostic telemetry must never interfere with write/gate behavior.
  }
}

/**
 * Pure read-only aggregation of local write conflicts and gate blocks.
 * Never creates directories or files on disk.
 */
export function readCognitionWriteDiagnosticCounts(userId: string): CognitionWriteDiagnosticCounts {
  const filePath = diagnosticsFilePath(userId);
  if (!filePath || !fs.existsSync(filePath)) {
    return { directWriteConflicts: 0, gateBlocks: 0 };
  }
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) {
      return { directWriteConflicts: 0, gateBlocks: 0 };
    }
    let raw: string;
    if (stat.size <= MAX_READ_BYTES) {
      raw = fs.readFileSync(filePath, 'utf8');
    } else {
      const fd = fs.openSync(filePath, 'r');
      try {
        const buf = Buffer.alloc(MAX_READ_BYTES);
        fs.readSync(fd, buf, 0, MAX_READ_BYTES, stat.size - MAX_READ_BYTES);
        raw = buf.toString('utf8');
        const nl = raw.indexOf('\n');
        if (nl >= 0) raw = raw.slice(nl + 1);
      } finally {
        fs.closeSync(fd);
      }
    }
    let directWriteConflicts = 0;
    let gateBlocks = 0;
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const row = JSON.parse(trimmed) as { schemaVersion?: unknown; kind?: unknown };
        if (row?.schemaVersion !== 1) continue;
        if (row.kind === 'version_conflict') directWriteConflicts += 1;
        else if (row.kind === 'gate_blocked') gateBlocks += 1;
      } catch {
        // Skip malformed diagnostic lines gracefully.
      }
    }
    return { directWriteConflicts, gateBlocks };
  } catch {
    return { directWriteConflicts: 0, gateBlocks: 0 };
  }
}
