/** Neutral Result Store ref and source-lineage guard shared by cap and reader.
 * Only follows the requested ref's explicit chunk/search ancestry; no index.
 * Keep independent of cap/reader to avoid a circular dependency. */
import * as fs from 'node:fs';
import * as path from 'node:path';

/** These readers must recheck current domain permissions for every further
 * read. A session Result Store ref is not a lasting source-read capability. */
export function isGovernedCognitionResult(toolName: string): boolean {
  return toolName === 'cognition_ontology_query';
}

export function resolveToolResultRef(
  toolResultsDir: string,
  ref: string,
): { ok: true; path: string } | { ok: false; code: string; message: string } {
  return resolveResultRef(toolResultsDir, ref, new Set());
}
function resolveResultRef(toolResultsDir: string, ref: string, seen: Set<string>): { ok: true; path: string } | { ok: false; code: string; message: string } {
  const sourceRequired = () => ({ ok: false as const, code: 'E_RESULT_SOURCE_RECHECK_REQUIRED',
    message: 'This historical cognition result requires a fresh domain read. Use cognition_ontology_query with a topic query or recordId; skills are read from their SKILL.md. Current source permissions and version must be checked again; a historical ref does not grant write authority.' });
  if (isGovernedCognitionResult(ref.split('.')[0])) return sourceRequired();
  if (seen.has(ref) || seen.size >= 32) return sourceRequired();
  seen.add(ref);
  // Accept legacy 64-bit refs plus the current full SHA-256 refs. New writes
  // always use 64 hex chars; compatibility here keeps existing conversations
  // and persisted markers readable after upgrade.
  if (!/^[a-zA-Z0-9_-]{1,48}\.(?:[a-f0-9]{16}|[a-f0-9]{64})$/.test(ref)) {
    return { ok: false, code: 'E_RESULT_REF_INVALID', message: 'Invalid tool-result ref.' };
  }
  const root = path.resolve(toolResultsDir);
  const candidate = path.resolve(root, `${ref}.txt`);
  if (!isInside(root, candidate)) {
    return { ok: false, code: 'E_RESULT_REF_SCOPE', message: 'Tool-result ref resolves outside the active session.' };
  }
  try {
    const realRoot = fs.realpathSync(root);
    const real = fs.realpathSync(candidate);
    if (!isInside(realRoot, real)) {
      return { ok: false, code: 'E_RESULT_REF_SCOPE', message: 'Tool-result ref resolves outside the active session.' };
    }
    if (!fs.statSync(real).isFile()) {
      return { ok: false, code: 'E_RESULT_REF_NOT_FILE', message: 'Tool-result ref is not a regular file.' };
    }
    // Older shared-budget spills may contain a chunk/search of a governed
    // result. Follow only this requested ref's explicit wrapper ancestry,
    // never scan or rewrite historical Result Stores.
    if (/^tool_result_(?:read_chunk|search)\./.test(ref)) {
      const fd = fs.openSync(real, 'r'), header = Buffer.alloc(2_048);
      let size: number; try { size = fs.readSync(fd, header, 0, header.length, 0); } finally { fs.closeSync(fd); }
      const parent = /^<tool-result-(?:chunk|search)\s+ref="([A-Za-z0-9_.-]+)"/.exec(header.subarray(0, size).toString('utf8'))?.[1];
      if (parent) {
        const lineage = resolveResultRef(toolResultsDir, parent, seen);
        if (lineage.ok === false) return sourceRequired();
      }
    }
    return { ok: true, path: real };
  } catch {
    return { ok: false, code: 'E_RESULT_REF_MISSING', message: 'Tool result no longer exists.' };
  }
}

function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}
