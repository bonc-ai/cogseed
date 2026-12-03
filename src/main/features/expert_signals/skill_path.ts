/**
 * Pure helpers to classify a SKILL.md path back to its source system.
 *
 * Used at the `read_file` chokepoint to emit `skill_invoked` signals — when
 * the LLM reads a SKILL.md body (Claude Code progressive disclosure), we
 * want to know its source: A.custom / A.platform / B / system / external.
 *
 * Why this lives in `features/expert_signals/` (not in a shared util):
 * the parsing is a one-trick pony for signal attribution; no other caller
 * needs it. Keeping it next to its consumer avoids over-abstracting.
 *
 * **No FS access**: pure path-string comparison against the three root
 * helpers from `paths.ts`. Reading the SKILL.md body would violate
 * PC/CLAUDE.md §3 (model layer doesn't read business data) and is
 * unnecessary — the system label is derivable from the absolute path
 * alone.
 *
 * See `Common/docs/plans/expert-signals-skill-attribution.md` §3.3.
 */

import * as path from 'node:path';

import {
  userSkillsDir,
  userMarketplaceSkillsDir,
  userAgentsDir,
  userSystemSkillsDir,
  globalSkillRoots,
} from '../../paths';
import type { SkillSystem } from './types';

export type { SkillSystem } from './types';

export interface ParsedSkillPath {
  system: SkillSystem;
  /** Directory name of the skill (last segment before `SKILL.md`). */
  skill_id: string;
  /** Owning agent id — only set for System B (`<uid>/cloud/agents/<aid>/skills/<sid>/SKILL.md`). */
  agent_id?: string;
}

/** Returns true iff the absolute path resolves to a SKILL.md inside one of
 *  the three skill roots for the given uid. */
export function isSkillMdPath(absPath: string, uid: string): boolean {
  return parseSkillPath(absPath, uid) !== null;
}

export interface ParsedSkillReference {
  system: SkillSystem;
  skill_id: string;
  agent_id?: string;
}

/** Extract distinct skill packages referenced by a shell command. Pure text
 *  scan: only literal package paths count (`cloud/skills/<id>`,
 *  `local/marketplace/skills/<id>`, `cloud/agents/<aid>/skills/<id>`).
 *  Variable indirection and bare `run-skill.cjs <id>` ids are invisible here
 *  and are intentionally not guessed. */
export function skillReferencesInText(text: string): ParsedSkillReference[] {
  const found = new Map<string, ParsedSkillReference>();
  const add = (row: ParsedSkillReference) => {
    found.set(`${row.system}::${row.skill_id}`, row);
  };
  const source = String(text || '');
  const custom = /(?:cloud)\/skills\/([A-Za-z0-9][A-Za-z0-9_-]*)/g;
  for (const match of source.matchAll(custom)) add({ system: 'A.custom', skill_id: match[1] });
  const platform = /(?:local\/marketplace)\/skills\/([A-Za-z0-9][A-Za-z0-9_-]*)/g;
  for (const match of source.matchAll(platform)) add({ system: 'A.platform', skill_id: match[1] });
  const system = /(?:local\/system)\/skills\/([A-Za-z0-9][A-Za-z0-9_-]*)/g;
  for (const match of source.matchAll(system)) add({ system: 'system', skill_id: match[1] });
  const agent = /cloud\/agents\/([A-Za-z0-9][A-Za-z0-9_-]*)\/skills\/([A-Za-z0-9][A-Za-z0-9_-]*)/g;
  for (const match of source.matchAll(agent)) add({ system: 'B', skill_id: match[2], agent_id: match[1] });
  return [...found.values()];
}

/** Parse a SKILL.md absolute path into `{ system, skill_id, agent_id? }`.
 *  Returns `null` if the path is not under any of the three roots, doesn't
 *  end in SKILL.md, or has an unexpected segment count. */
export function parseSkillPath(absPath: string, uid: string): ParsedSkillPath | null {  if (!absPath || !uid) return null;
  const abs = path.resolve(absPath);
  if (path.basename(abs) !== 'SKILL.md') return null;

  const a = _tryUnderRoot(abs, userSkillsDir(uid), 1);
  if (a) return { system: 'A.custom', skill_id: a.segments[0] };

  const p = _tryUnderRoot(abs, userMarketplaceSkillsDir(uid), 1);
  if (p) return { system: 'A.platform', skill_id: p.segments[0] };

  // System built-in capabilities: `<uid>/local/system/skills/<sid>/SKILL.md`.
  const sys = _tryUnderRoot(abs, userSystemSkillsDir(uid), 1);
  if (sys) return { system: 'system', skill_id: sys.segments[0] };

  // System B: `<uid>/cloud/agents/<aid>/skills/<sid>/SKILL.md`
  const b = _tryUnderRoot(abs, userAgentsDir(uid), 3);
  if (b && b.segments[1] === 'skills') {
    return { system: 'B', skill_id: b.segments[2], agent_id: b.segments[0] };
  }

  // External interop skills: `~/.claude/skills/<sid>`、`~/.codex/skills/<sid>`.
  // Read-only capabilities; attribution is by path prefix, independent of the
  // global-roots offering gate (a read that happened is recorded regardless).
  for (const root of globalSkillRoots()) {
    const ext = _tryUnderRoot(abs, root, 1);
    if (ext) return { system: 'external', skill_id: ext.segments[0] };
  }

  return null;
}

/** If `abs` lives under `root` with exactly `expectedDirSegments` directory
 *  segments between root and the SKILL.md file, return those segments;
 *  otherwise return null. Rejects paths that escape root via `..` (we'd
 *  see segments starting with `..` from path.relative). */
function _tryUnderRoot(abs: string, root: string, expectedDirSegments: number): { segments: string[] } | null {
  const rel = path.relative(path.resolve(root), abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const segments = rel.split(path.sep);
  // Expected: [...dirSegments, 'SKILL.md']
  if (segments.length !== expectedDirSegments + 1) return null;
  if (segments[segments.length - 1] !== 'SKILL.md') return null;
  return { segments: segments.slice(0, expectedDirSegments) };
}
