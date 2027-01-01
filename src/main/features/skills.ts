/**
 * Skills — listing, custom CRUD, inline edit chat.
 *
 * Four sections:
 *   1. Builtin skill sync (startup)
 *   2. Skill reading / listing (frontmatter, tree, file content)
 *   3. Custom skill CRUD (create/update/delete/write-file)
 *   4. Skill inline edit chat (per user × skill, prefix injection, file-block extraction)
 *
 * Two skill sources:
 *   marketplace — <uid>/local/marketplace/skills/<id>/
 *   custom      — <uid>/cloud/skills/<id>/
 *
 * core-agent integration: after any custom-skill mutation we call
 * `invalidateSkills()` from `model/core-agent/skill-registry` so the next
 * chat turn picks up the new / updated / removed skill.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  userSkillsDir, userSkillChatDir, userSessionFile, WS_ROOT, SRC_ROOT,
  userMarketplaceSkillsDir, userSystemSkillsDir, userSkillCatalogCacheFile,
  userAgentsDir, agentEvolvedSkillsDir, agentPrivateSkillsDir,
} from '../paths';
import { currentAppVersion } from './marketplace';
import { isBundledSkillId } from './builtin_bundled';
import { chatAttachmentDirForConversation } from '../util/project-layout';
import { evictSession } from '../model/core-agent/session-store';
import { getActiveUserId } from './users';
import { createLogger } from '../logger';
import { t, buildLanguageDirective, descriptionLang } from '../i18n';
import { buildAttachmentManifest } from './chat_attachments';
import { getLanguage, getUiLanguage } from './config';

// Custom skills live per-user at `<uid>/cloud/skills/`. Resolved lazily
// from the active uid.
function CUSTOM_SKILLS_DIR(userId = getActiveUserId()): string {
  return userSkillsDir(userId);
}

const log = createLogger('skills');
import { prompts } from '../prompts/loader';
import { buildRuntimeDatetimeBlock } from '../prompts/runtime_context';
import {
  nowIso, readJson, writeJson, writeJsonSync, writeTextAtomicSync,
  appendJsonlAtomic, invalidateLineCount, readJsonl, safeId,
} from '../storage';
import { invalidateSkills as invalidateCoreAgentSkills } from '../model/core-agent/skill-registry';
import { isSkillEnabled, readDisabledSets, setSkillEnabled } from './component_enabled';
import { recordSkillEnabled } from './marketplace/engagement-event';
import { overrideIsActive, partitionSkillsByTrustDeep, topViolationOf } from './skill_reverify';
import { securityNotableOf, securityVerdictOf, type SecurityVerdict } from './skill_verdict';
import { listReceipts, skillPayloadHash, writeInstallReceipt, type SecurityReceipt } from './skill_trust';
import { scanVerdictBlocksInstall } from './security/sentry-adapter';
import { scanSkillDir, type SentryScanResult } from './security/sentry-adapter';
import type { CustomAdmissionResult } from './security/custom-skill-admission';
import { findOuterTagRanges } from '../util/markdown-prose-code';
import {
  installBlockingViolations,
  validateSkillFile,
  validateSkillDir,
  ValidationReport as QualityReport,
} from '../quality';
import { persistReport as persistQualityReport } from '../quality/report';
import { ensureSkillSkeleton } from './skill_skeleton';
import {
  DEFAULT_MARKETPLACE_CATEGORY_CODE,
  normalizeMarketplaceCategoryCode,
} from './marketplace_biz';
import { normalizeInstallVersion } from './marketplace_installs';
import { readContentStatus, installedVersionOf } from './marketplace/installed-version';
import { NAME_DISPLAY_MAX_UNITS, nameDisplayWidth } from '../util/name-limit';
import { captureSkillTree, normalizeSkillSnapshotPath } from './skills/snapshot-service';
import { createProcessCollector } from './chat_events/process-persist';

// Names hidden from the in-app skill source-tree view. Marketplace sidecars are tooling
// metadata, not authored content — surfacing them confuses users and looks like noise.
const SKILL_TREE_IGNORE: ReadonlySet<string> = new Set([
  '.DS_Store', '__pycache__', '.git', 'node_modules',
  '.venv', 'venv', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.uv-cache',
  '.tox', '.nox', '.nyc_output', 'htmlcov',
  'dist', 'build', 'out', 'target', 'coverage',
  '.cache', '.parcel-cache', '.next', '.nuxt', '.turbo',
  '.npm', '.pnpm-store', '.yarn', '.vite', '.svelte-kit',
  'tmp', 'temp', '.tmp', 'logs', 'log',
  '_install.json', '_cache.json', '_resource_manifest.json', '_meta.json',
]);

function _isGeneratedSkillSidecarName(name: string): boolean {
  if (/\.(pyc|pyo|log|tmp|temp|tsbuildinfo)$/.test(name)) return true;
  if (name === '.coverage' || name === '.eslintcache') return true;
  if (name.includes('.bak-')) return true;
  return false;
}
// Starts with a letter, then letters/digits/_/-. Spaces are not allowed.
import {
  SKILL_NAME_RE, SKILL_EXTERNAL_ID_RE, EXTERNAL_SKILL_ROOTS,
  isValidSkillId, isExternalSkillId, isScannableSkillId,
} from './skill_id';
const CATEGORY_LINE_RE = /(^|\n)category\s*:\s*(.*?)(?=\n|$)/;
// Block syntax: `<<<skill-file path=<rel> ... >>>`. Cross-skill writes (the
// old `skill=<id>` attribute) are no longer supported — every skill is
// self-contained. Attribute order is flexible. File deletion is NOT done
// through this block — use the `delete_file` tool (per-call UI confirm).
const SKILL_FILE_BLOCK_RE = /<<<skill-file((?:\s+\w+=\S+)+)\s*\n(.*?)\n>>>/gs;
const SKILL_REPLY_TAG = 'skill-reply';
const SKILL_EDIT_PROTOCOL_LEADERS = ['<<<skill-file', '<skill-meta', '<skill-as-package', '<skill'];

function _parseSkillFileAttrs(raw: string): { path?: string } {
  const out: { path?: string } = {};
  const re = /\s+(\w+)=(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    const [, k, v] = m;
    if (k === 'path') out[k] = v;
  }
  return out;
}

export type SkillSource = 'marketplace' | 'custom' | 'system';
type SkillSourceInput = SkillSource | 'builtin';

/** 归属来源：形成管线结晶 / 旧资产迁移 / 用户手动纳入。 */
export type SkillCognitionSource = 'formed' | 'migrated' | 'manual';

export interface SkillListing {
  id: string;
  name: string;
  /** Absolute workspace root for workspace-local (`ws-*`) skills; absent for installed skills. */
  workspaceRoot?: string;
  /** Bounded local icon bytes for the card. A missing or invalid icon uses the renderer text fallback. */
  icon_data_url?: string;
  source: SkillSource;
  description_zh: string;
  description_en: string;
  /** Marketplace category code. Empty string when the SKILL.md frontmatter doesn't set one —
   *  UI treats that as "uncategorized". */
  category: string;
  /** **Computed at load time, not persisted.** Filled by `listSkills` from
   *  `features/component_enabled.ts`. Defaults to true unless the user has
   *  explicitly disabled the skill. */
  enabled: boolean;
  /** Marketplace install version for `source==='marketplace'`. Read from `_install.json` so the
   *  skills-tab card can render a `v1.0.0` chip. Undefined for custom skills. */
  version?: string;
  /** Marketplace install freshness read from `_install.json`. Renderer marketplace uses this
   *  to decide whether the server listing is newer than the local install. */
  marketplace_published_at?: number;
  marketplace_updated_at?: number;
  /** Server-side fresh-install seed flag mirrored from marketplace metadata. */
  default_install?: boolean;
  /** Dev-only publishing metadata mirrored from marketplace metadata. */
  is_open_source?: boolean;
  /** **Computed at load time, not persisted.** The packaged app ships this skill. Bundled skills
   *  are not managed from the installed page (no disable / uninstall); see `builtin_bundled.ts`. */
  bundled?: boolean;
  /** 只读技能：系统自带能力（source==='system'）。面板只读列出——可看、可转为认知技能，
   *  不给停用 / 卸载 / 更新。随包技能用 `bundled` 表达同一约束。 */
  readOnly?: boolean;
  /** Marketplace review lifecycle status. Custom skills read it from SKILL.md, marketplace skills from `_install.json`. */
  status?: string;
  /** 是否属于认知技能（同一技能包上的归属标记，不是第二套存储）。
   *  只对 custom 技能有意义；平台/外部/Agent 私有技能不会带这个标记。 */
  cognitionOwned?: boolean;
  cognitionSource?: SkillCognitionSource;
  /** Owning agent's `agent_id` when the skill is agent-private (SKILL.md
   *  frontmatter `ownerAgent`). Set only on entries returned by
   *  `listAgentPrivateSkills`; `listSkills` filters these out entirely. */
  ownerAgent?: string;
  /**
   * **Computed at load time, not persisted.** Security-receipt state for a
   * marketplace install. Absent for custom skills, which carry no receipt.
   *
   * `withheld` is the state the load gate acts on: the files changed after the
   * scan that admitted them (or the ruleset moved) and the rescan found an
   * EXTREME violation. It is reported here so the panel can render the skill as
   * held-back rather than letting it vanish — a card disappearing silently reads
   * as a bug and invites a blind reinstall.
   *
   * `verified` / `risk` are informational: they let the panel answer "was this
   * checked, and when" without the user having to trust that silence means yes.
   * `unchecked` means no receipt is on record yet (a scan will run on next load).
   */
  security?: {
    status: 'verified' | 'risk' | 'withheld' | 'unchecked';
    /**
     * The same verdict resolved into the shape every surface renders.
     *
     * `status` predates it and is kept because existing renderer paths switch on
     * it; new surfaces should read `verdict.key` instead of re-deriving the
     * verdict from `status` + `reason` + `userOverride` themselves.
     */
    verdict?: SecurityVerdict;
    /** Why a prior verdict stopped applying, e.g. `payload_changed`. Withheld only. */
    reason?: string;
    /** ISO timestamp of the scan that produced the current verdict. */
    scannedAt?: string;
    /** Validator build behind the verdict, so a stale check is explainable. */
    validatorVersion?: string;
    /** Findings recorded by that scan. 0 for a clean pass. */
    findingCount?: number;
    /** 0-100 deep-scanner score, when a deep scan produced this verdict. */
    securityScore?: number;
    /** Deep scanner build, e.g. skill-sentry's version. */
    scannerVersion?: string;
    /** Ruleset the scanner loaded. */
    rulesetVersion?: string;
    /**
     * Whether the scan ran isolated.
     *
     * Surfaced so the panel can say "not isolated, lower confidence" rather than
     * implying sandboxed verification the scan did not actually perform.
     */
    isolated?: boolean;
    /**
     * True when the scanner ran on fallback rules instead of the versioned set.
     *
     * The badge must disclose this: a fallback-rules pass has materially weaker
     * coverage, and presenting it as a clean check would be the "already safe"
     * placeholder the spec forbids.
     */
    rulesDegraded?: boolean;
    /**
     * Which rule set produced the verdict: `deep` is the full scanner, `local`
     * the regex-only subset that still runs when the deep scanner is
     * unavailable.
     *
     * Surfaced because the two are not interchangeable — the local subset passes
     * payloads the deep scanner blocks — and a badge that reads the same for both
     * would tell the user a `local` pass is as strong as a `deep` one.
     */
    scanner?: 'deep' | 'local';
    /** Which check produced a `withheld` verdict: the deep scan or local rules. */
    verdictSource?: 'local' | 'deep';
    /**
     * Attack-surface counts from the scan. Counts only, never matched text.
     *
     * Forwarded so the detail panel can explain a passing verdict — a clean scan
     * that still found a persistence point is worth showing, and the equivalent
     * breakdown is already shown when an import is refused.
     */
    attackSurface?: {
      egressPoints: number;
      dynamicExecPoints: number;
      persistencePoints: number;
      hasBinaries: boolean;
    };
    /**
     * Instruction-type findings: prose directing the agent, which the code rules
     * cannot see. Carried so the panel can quote the passage — this verdict is
     * surfaced for the user's judgement rather than enforced, and a bare label
     * gives them nothing to judge.
     */
    instructionRisk?: {
      status: 'clean' | 'suspicious' | 'unavailable';
      segments: Array<{ file: string; line: number; text: string; signal: string }>;
    };
    /**
     * Declaration check: whether the skill's security manifest is coherent.
     *
     * Forwarded as-is, ADVISORY ONLY. This must never influence `status` — that
     * verdict is the scan's, and a declaration gap is an authoring defect, not a
     * threat. Note the engine reads the manifest's own fields, not the skill's
     * code: a `pass` means the paperwork is self-consistent, never that the code
     * was checked. See `skill_trust.SecurityReceipt.declarationCheck` for the
     * measured evidence behind that distinction.
     *
     * `absent` is forwarded rather than dropped here so the panel — not this
     * layer — decides whether silence is the right rendering. Keeping the
     * distinction intact matters: `absent` (no manifest to check) and `pass`
     * (checked, coherent) are different claims, and collapsing them at the
     * boundary would make the stronger one unrecoverable downstream.
     */
    declarationCheck?: {
      status: 'pass' | 'pass_with_warnings' | 'needs_input' | 'mismatch' | 'absent' | 'unavailable';
      engineResult?: string;
      findings?: Array<{ ruleId: string; severity: string; message: string }>;
    };
    /**
     * Set when the skill is installed because the user accepted a refusal.
     *
     * Without this the override would be invisible after the fact: the skill
     * would look like any other, and the single most relevant fact about it —
     * that nothing verified it and someone chose to proceed — would be lost.
     */
    userOverride?: { outcome: string; at: number };
  };
}

export interface CustomSkill {
  id: string;
  name: string;
  description_zh: string;
  description_en: string;
  category: string;
  status?: string;
  source: 'custom';
  dir: string;
}

/** Like `CustomSkill` but `source` is open — used by edit-chat resolution
 *  which has to handle built-ins in dev mode. */
export interface SkillForEdit {
  id: string;
  name: string;
  description_zh: string;
  description_en: string;
  category: string;
  status?: string;
  source: SkillSource;
  dir: string;
}

/** Migrate legacy single-`description` frontmatter into the bilingual pair.
 *  Mirrors the logic in core-agent's SkillLoader and main's normalizeAgent —
 *  CJK ideograph in legacy → `_zh`, otherwise → `_en`. Explicit fields win. */
function migrateDescriptionPair(meta: { description?: string; description_zh?: string; description_en?: string }):
  { description_zh: string; description_en: string } {
  const legacy = _normalizeDisplayDescription(meta.description || '');
  const zh = _normalizeDisplayDescription(meta.description_zh || '');
  const en = _normalizeDisplayDescription(meta.description_en || '');
  const hasChinese = /[一-鿿]/.test(legacy);
  return {
    description_zh: zh || (legacy && hasChinese ? legacy : ''),
    description_en: en || (legacy && !hasChinese ? legacy : ''),
  };
}

function _normalizeDisplayDescription(value: string): string {
  return String(value || '')
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'")
    .replace(/\\{2,}/g, '\\')
    .replace(/\s+/g, ' ')
    .trim();
}

function _sidecarBilingualDescriptions(sidecar: SkillCogSeedMeta): { description_zh: string; description_en: string } {
  const descriptions = sidecar.descriptions && typeof sidecar.descriptions === 'object'
    ? sidecar.descriptions
    : {};
  const zh = _normalizeDisplayDescription(descriptions.zh || sidecar.description_zh || '');
  const en = _normalizeDisplayDescription(descriptions.en || sidecar.description_en || '');
  return zh && en ? { description_zh: zh, description_en: en } : { description_zh: '', description_en: '' };
}

function _resolveSkillDescriptions(meta: SkillFrontmatter, sidecar: SkillCogSeedMeta): { description_zh: string; description_en: string } {
  const pair = migrateDescriptionPair(meta as any);
  const sidecarPair = _sidecarBilingualDescriptions(sidecar);
  return {
    description_zh: _normalizeDisplayDescription(
      sidecarPair.description_zh || pair.description_zh || '',
    ),
    description_en: _normalizeDisplayDescription(
      sidecarPair.description_en || pair.description_en || '',
    ),
  };
}

function _resolveSkillCategory(meta: SkillFrontmatter, sidecar: SkillCogSeedMeta): string {
  const fromSidecar = typeof sidecar.category === 'string' ? sidecar.category.trim() : '';
  if (fromSidecar) return normalizeMarketplaceCategoryCode(fromSidecar);
  const fromFrontmatter = typeof meta.category === 'string' ? meta.category.trim() : '';
  return fromFrontmatter ? normalizeMarketplaceCategoryCode(fromFrontmatter) : '';
}

function _resolveSkillStatus(meta: SkillFrontmatter, sidecar: SkillCogSeedMeta): string {
  const status = typeof sidecar.status === 'string' ? sidecar.status : (
    typeof sidecar.state === 'string' ? sidecar.state : (
      typeof meta.status === 'string' ? meta.status : (
        typeof meta.state === 'string' ? meta.state : ''
      )
    )
  );
  return status.trim();
}

function _skillSidecarPatchFromFrontmatter(meta: SkillFrontmatter): SkillCogSeedMeta {
  const patch: SkillCogSeedMeta = {};
  const desc: { zh?: string; en?: string } = {};
  if (typeof meta.description_zh === 'string' && meta.description_zh.trim()) desc.zh = meta.description_zh;
  if (typeof meta.description_en === 'string' && meta.description_en.trim()) desc.en = meta.description_en;
  if (desc.zh && desc.en) patch.descriptions = desc;
  if (typeof meta.category === 'string' && meta.category.trim()) patch.category = meta.category;
  if (typeof meta.status === 'string' && meta.status.trim()) patch.status = meta.status;
  else if (typeof meta.state === 'string' && meta.state.trim()) patch.status = meta.state;
  return patch;
}

function _hasSkillSidecarPatch(patch: SkillCogSeedMeta): boolean {
  return !!(
    patch.category
    || patch.status
    || patch.state
    || typeof patch.cognition_owned === 'boolean'
    || patch.cognition_source
    || (patch.descriptions && Object.keys(patch.descriptions).length)
    || patch.description_zh
    || patch.description_en
    || patch.routing
  );
}

export interface SkillTreeNode {
  name: string;
  path: string;
  type: 'dir' | 'file';
  children?: SkillTreeNode[];
  ext?: string;
}

export interface SkillFileInfo { path: string; bytes: number }

export interface SkillFrontmatter {
  name?: string;
  description?: string;
  description_zh?: string;
  description_en?: string;
  /** Marketplace category code. Model-authored SKILL.md writes must choose one of the known
   *  category codes; legacy/manual entries without one still list as "uncategorized". */
  category?: string;
  [key: string]: string | string[] | undefined;
}

export interface SkillChatMeta { session_id?: string; [k: string]: unknown }

export interface SkillCogSeedMeta {
  category?: string;
  /**
   * Provenance of a skill forked from an official original (Hub marketplace copy or
   * system built-in capability). `source` defaults to marketplace when absent; system
   * forks carry `source:'system'` and `version` is the system manifest `update_at`.
   * Read by contribution origin prefill and nightly upstream-integration detection.
   * Hub updates/disable/usage still cannot reach the copy (its id differs from content_id).
   */
  forked_from?: { content_id: string; version: string; source?: 'marketplace' | 'system' };
  descriptions?: { zh?: string; en?: string; [lang: string]: string | undefined };
  description_zh?: string;
  description_en?: string;
  routing?: {
    negative_examples?: string[];
    applicable_domain?: string | string[];
    prerequisites?: string[];
    [key: string]: unknown;
  };
  status?: string;
  state?: string;
  /** 自建技能默认 true；创建形式只是来源标记。只写侧车，不写 SKILL.md frontmatter。 */
  cognition_owned?: boolean;
  cognition_source?: SkillCognitionSource;
  [key: string]: unknown;
}

// `syncBuiltinSkills` / `hashTree` / `_isMarketplaceInstalled` removed — there is no longer a
// shipped-builtin tree (`PC/src/builtin/skills/` is gone). Marketplace installs land directly
// in `<uid>/local/marketplace/skills/<id>/` via `features/marketplace.ts::installMarketplaceSkill`
// and are reconciled across devices through the cloud-synced installs.json manifest. Source
// 'builtin' is a legacy enum name; on disk it now resolves to `userMarketplaceSkillsDir(uid)`.

// ═══════════════════════════════════════════════════════════════════════
// 2. Skill reading / listing
// ═══════════════════════════════════════════════════════════════════════

/**
 * Minimal YAML-subset parser for SKILL.md frontmatter. Only extracts
 * top-level scalar keys (name/description/allowed-tools/…); list blocks and
 * nested maps are skipped. Handles:
 *   - unquoted scalars: `name: agent-browser`
 *   - double-quoted with C-style escapes: `description: "foo \"bar\""`
 *   - single-quoted with '' escape: `description: 'it''s fine'`
 */
export function parseSkillFrontmatter(text: string): SkillFrontmatter {
  const meta: SkillFrontmatter = {};
  if (!text.startsWith('---')) return meta;
  const end = text.indexOf('---', 3);
  if (end === -1) return meta;
  const lines = text.slice(3, end).split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
    if (line.startsWith('#')) continue;
    if (/^\s/.test(line) || line.trim().startsWith('-')) continue;
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = line.slice(0, colonIdx).trim();
    const raw = line.slice(colonIdx + 1).trim();
    if (!key) continue;

    if (!raw) continue;
    meta[key] = _parseFrontmatterScalar(raw);
  }
  return meta;
}

function _parseFrontmatterScalar(raw: string): string {
  if (raw[0] === '"') {
    const end = _findQuoteEnd(raw, 1, '"');
    return end < 0 ? raw : _unescapeDoubleQuoted(raw.slice(1, end));
  }
  if (raw[0] === "'") {
    const end = _findQuoteEnd(raw, 1, "'");
    return end < 0 ? raw : raw.slice(1, end).replace(/''/g, "'");
  }
  return raw;
}

function _findQuoteEnd(s: string, from: number, quote: string): number {
  if (quote === '"') {
    for (let i = from; i < s.length; i++) {
      if (s[i] === '\\') { i++; continue; }
      if (s[i] === '"') return i;
    }
    return -1;
  }
  for (let i = from; i < s.length; i++) {
    if (s[i] === "'" && s[i + 1] === "'") { i++; continue; }
    if (s[i] === "'") return i;
  }
  return -1;
}

function _unescapeDoubleQuoted(s: string): string {
  return s.replace(/\\(.)/g, (_, ch) => {
    switch (ch) {
      case 'n': return '\n';
      case 't': return '\t';
      case 'r': return '\r';
      case '"': return '"';
      case '\\': return '\\';
      default: return ch;
    }
  });
}

function normalizeSkillSource(source: SkillSourceInput): SkillSource {
  return source === 'builtin' ? 'marketplace' : source;
}

function isMarketplaceSource(source: SkillSourceInput): boolean {
  return normalizeSkillSource(source) === 'marketplace';
}

function skillBaseDir(source: SkillSourceInput): string {
  return normalizeSkillSource(source) === 'custom' ? CUSTOM_SKILLS_DIR() : userMarketplaceSkillsDir(getActiveUserId());
}

function skillBaseDirForUser(userId: string, source: SkillSourceInput): string {
  return normalizeSkillSource(source) === 'custom' ? userSkillsDir(userId) : userMarketplaceSkillsDir(userId);
}

function skillMdFile(dir: string): string {
  return path.join(dir, 'SKILL.md');
}

function skillMetaFile(dir: string): string {
  return path.join(dir, '_meta.json');
}

function localSkillIconDataUrl(dir: string): string | undefined {
  for (const [filename, mime] of [
    ['icon.png', 'image/png'], ['icon.webp', 'image/webp'],
    ['icon.jpg', 'image/jpeg'], ['icon.jpeg', 'image/jpeg'],
  ]) {
    try {
      const file = path.join(dir, filename);
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size < 12 || stat.size > 128 * 1024) continue;
      const bytes = fs.readFileSync(file);
      const valid = mime === 'image/png' ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        : mime === 'image/webp' ? bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
          : bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
      if (valid) return `data:${mime};base64,${bytes.toString('base64')}`;
    } catch { /* missing or unreadable icon uses the text fallback */ }
  }
  return undefined;
}

function hasSkillMd(dir: string): boolean {
  try { return fs.statSync(skillMdFile(dir)).isFile(); }
  catch { return false; }
}

function readSkillCogSeedMetaSync(dir: string): SkillCogSeedMeta {
  const file = skillMetaFile(dir);
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as SkillCogSeedMeta : {};
  } catch {
    return {};
  }
}

function writeSkillCogSeedMetaSync(dir: string, patch: SkillCogSeedMeta): void {
  const current = readSkillCogSeedMetaSync(dir);
  const next: SkillCogSeedMeta = { ...current };
  if (Object.prototype.hasOwnProperty.call(patch, 'category')) {
    const raw = typeof patch.category === 'string' ? patch.category.trim() : '';
    if (raw) next.category = normalizeMarketplaceCategoryCode(raw);
    else delete next.category;
  }
  if (patch.descriptions && typeof patch.descriptions === 'object') {
    const descriptions = { ...(next.descriptions || {}) };
    for (const [lang, value] of Object.entries(patch.descriptions)) {
      const clean = typeof value === 'string' ? _normalizeDisplayDescription(value) : '';
      if (clean) descriptions[lang] = clean;
      else delete descriptions[lang];
    }
    if (Object.keys(descriptions).length) next.descriptions = descriptions;
    else delete next.descriptions;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'description_zh')) {
    const clean = _normalizeDisplayDescription(String(patch.description_zh || ''));
    if (clean) next.description_zh = clean;
    else delete next.description_zh;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'description_en')) {
    const clean = _normalizeDisplayDescription(String(patch.description_en || ''));
    if (clean) next.description_en = clean;
    else delete next.description_en;
  }
  if (patch.routing && typeof patch.routing === 'object') {
    next.routing = { ...(next.routing || {}), ...patch.routing };
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'status')) {
    const clean = typeof patch.status === 'string' ? patch.status.trim() : '';
    if (clean) next.status = clean;
    else delete next.status;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'state')) {
    const clean = typeof patch.state === 'string' ? patch.state.trim() : '';
    if (clean) next.state = clean;
    else delete next.state;
  }
  // 自建技能默认 cognition_owned=true；false 只用于删除/合并前的临时归档，
  // 技能包删除后启动对账不再恢复。旧数据的 false 由对账一次性迁移为 true。
  if (Object.prototype.hasOwnProperty.call(patch, 'cognition_owned')) {
    next.cognition_owned = patch.cognition_owned === true;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'cognition_source')) {
    const source = patch.cognition_source;
    if (source === 'formed' || source === 'migrated' || source === 'manual') next.cognition_source = source;
    else delete next.cognition_source;
  }
  writeJsonSync(skillMetaFile(dir), next);
}

function _stripSkillSidecarDescriptions(meta: SkillCogSeedMeta): SkillCogSeedMeta {
  const next: SkillCogSeedMeta = { ...meta };
  delete next.descriptions;
  delete next.description_zh;
  delete next.description_en;
  return next;
}

export interface SkillCognitionMeta {
  cognitionOwned: boolean;
  /** 旧数据可能尚无显式标记；启动对账会把所有自建技能迁移为 true。 */
  hasMarker: boolean;
  cognitionSource?: SkillCognitionSource;
}

/** 读取自建技能包的认知归属标记；不读正文，不推断。 */
export function readSkillCognitionMetaForUser(userId: string, skillId: string): SkillCognitionMeta {
  if (!safeId(userId) || !safeId(skillId)) return { cognitionOwned: false, hasMarker: false };
  const meta = readSkillCogSeedMetaSync(customSkillDirForUser(userId, skillId));
  return {
    cognitionOwned: meta.cognition_owned === true,
    hasMarker: typeof meta.cognition_owned === 'boolean',
    ...(meta.cognition_source ? { cognitionSource: meta.cognition_source } : {}),
  };
}

/** 写自建技能包的认知归属标记；只动 `_meta.json`，不动 SKILL.md 正文。 */
export function setSkillCognitionMetaForUser(
  userId: string,
  skillId: string,
  patch: { cognitionOwned: boolean; cognitionSource?: SkillCognitionSource },
): boolean {
  if (!safeId(userId) || !safeId(skillId)) return false;
  const dir = customSkillDirForUser(userId, skillId);
  try {
    if (!fs.statSync(path.join(dir, 'SKILL.md')).isFile()) return false;
  } catch { return false; }
  writeSkillCogSeedMetaSync(dir, {
    cognition_owned: patch.cognitionOwned === true,
    ...(patch.cognitionOwned === true && patch.cognitionSource
      ? { cognition_source: patch.cognitionSource }
      : { cognition_source: undefined }),
  });
  _invalidateSkillListCacheForUser(userId);
  invalidateCoreAgentSkills().catch(() => { /* runner may not be loaded yet */ });
  return true;
}

function writeSkillCogSeedMetaFullSync(dir: string, meta: SkillCogSeedMeta): void {
  writeJsonSync(skillMetaFile(dir), _stripSkillSidecarDescriptions(meta));
}

/**
 * Stamp `forked_from` onto a forked custom skill's sidecar (specs/010 FR-057).
 * fork 出来的副本就是自建认知技能；forked_from 只留来源，不影响归属和演进。
 */
export function markSkillForkedFromSync(
  dir: string,
  forkedFrom: { content_id: string; version: string; source?: 'marketplace' | 'system' },
): void {
  const current = readSkillCogSeedMetaSync(dir);
  const next: SkillCogSeedMeta = {
    ...current,
    forked_from: forkedFrom,
    cognition_owned: true,
    cognition_source: 'manual',
  };
  writeJsonSync(skillMetaFile(dir), next);
}

/** 读取认知副本的派生来源（forked_from）；无则 null。夜间上游整合据此定位原件。 */
export function readSkillForkedFromForUser(
  userId: string,
  skillId: string,
): { content_id: string; version: string; source?: 'marketplace' | 'system' } | null {
  if (!safeId(userId) || !safeId(skillId)) return null;
  const forked = readSkillCogSeedMetaSync(customSkillDirForUser(userId, skillId)).forked_from;
  if (!forked || typeof forked.content_id !== 'string' || typeof forked.version !== 'string') return null;
  if (!forked.content_id || !forked.version) return null;
  return {
    content_id: forked.content_id,
    version: forked.version,
    ...(forked.source === 'system' ? { source: 'system' as const } : {}),
  };
}

/** 上游整合晋升后把副本的派生基线推进到已整合版本，避免重复提案同一更新。 */
export function advanceSkillForkedFromVersionForUser(userId: string, skillId: string, version: string): boolean {
  if (!safeId(userId) || !safeId(skillId) || !version) return false;
  const dir = customSkillDirForUser(userId, skillId);
  const current = readSkillCogSeedMetaSync(dir);
  if (!current.forked_from || typeof current.forked_from.content_id !== 'string') return false;
  writeJsonSync(skillMetaFile(dir), { ...current, forked_from: { ...current.forked_from, version } });
  return true;
}

function markSkillImportDraftSync(dir: string, source: 'url' | 'dir'): void {
  const current = readSkillCogSeedMetaSync(dir);
  const next: SkillCogSeedMeta = {
    ...current,
    _import: {
      draft: true,
      source,
      created_at: nowIso(),
    },
    // 导入的技能也是自建认知技能；_import 只留来源，不影响归属。
    cognition_owned: true,
    cognition_source: 'manual',
  };
  writeJsonSync(skillMetaFile(dir), next);
}

function isMarkedImportDraftDirSync(dir: string): boolean {
  const marker = readSkillCogSeedMetaSync(dir)._import;
  return !!marker
    && typeof marker === 'object'
    && !Array.isArray(marker)
    && (marker as Record<string, unknown>).draft === true;
}

/**
 * 自建技能判定（判断 E1）：cloud/skills 下的技能包都是自建认知技能。
 * 导入/复制只是来源标记，不影响归属和演进；外部/全局与 Agent 私有
 * 不在该目录，自然排除。
 */
export function isSelfBuiltSkillForUser(userId: string, skillId: string): boolean {
  if (!safeId(userId) || !safeId(skillId)) return false;
  const dir = customSkillDirForUser(userId, skillId);
  try {
    return fs.statSync(path.join(dir, 'SKILL.md')).isFile();
  } catch { return false; }
}

function clearSkillImportDraftMarkerSyncForUser(userId: string, skillId: string): void {
  const dir = customSkillDirForUser(userId, skillId);
  const current = readSkillCogSeedMetaSync(dir);
  if (!current._import) return;
  const next = { ...current };
  delete next._import;
  writeJsonSync(skillMetaFile(dir), next);
}

function clearSkillImportDraftMarkerSync(skillId: string): void {
  clearSkillImportDraftMarkerSyncForUser(getActiveUserId(), skillId);
}

function removeSkillSidecarDescriptionsSync(dir: string): void {
  const current = readSkillCogSeedMetaSync(dir);
  if (!current.descriptions && !current.description_zh && !current.description_en) return;
  writeJsonSync(skillMetaFile(dir), _stripSkillSidecarDescriptions(current));
}

// Module-level cache for `listSkills`.
// v4：SkillListing 增加 cognitionOwned/cognitionSource，旧持久化清单必须失效。
const SKILL_CATALOG_CACHE_VERSION = 4;
const SKILL_PERSISTED_TRUST_MS = 2_000;

interface SkillListCache {
  stamp: string;
  rootStamp: string;
  trustUntil: number;
  data: SkillListing[];
}
let _skillListCache: SkillListCache | null = null;

function _skillCatalogCacheFile(userId = getActiveUserId()): string {
  return userSkillCatalogCacheFile(userId);
}

function _skillRootStamp(userId = getActiveUserId()): string {
  let stamp = '';
  for (const dir of [CUSTOM_SKILLS_DIR(userId), userMarketplaceSkillsDir(userId)]) {
    try { stamp += `${dir}:${fs.statSync(dir).mtimeMs};`; }
    catch { stamp += `${dir}:0;`; }
  }
  return stamp;
}

function _readPersistedSkillCatalog(
  rootStamp: string,
  userId = getActiveUserId(),
): { stamp: string; data: SkillListing[] } | null {
  try {
    const raw = JSON.parse(fs.readFileSync(_skillCatalogCacheFile(userId), 'utf8'));
    if (
      raw?.version !== SKILL_CATALOG_CACHE_VERSION
      || raw?.appVersion !== currentAppVersion()
      || raw?.rootStamp !== rootStamp
      || typeof raw?.stamp !== 'string'
      || !Array.isArray(raw?.data)
    ) return null;
    return { stamp: raw.stamp, data: raw.data as SkillListing[] };
  } catch {
    return null;
  }
}

function _writePersistedSkillCatalog(
  rootStamp: string,
  stamp: string,
  data: SkillListing[],
  userId = getActiveUserId(),
): void {
  try {
    writeJsonSync(_skillCatalogCacheFile(userId), {
      version: SKILL_CATALOG_CACHE_VERSION,
      appVersion: currentAppVersion(),
      rootStamp,
      stamp,
      data,
    });
  } catch (err) {
    log.warn(`skill catalog cache write failed: ${(err as Error).message}`);
  }
}

function _invalidateSkillListCache(opts: { markDirty?: boolean } = {}): void {
  _skillListCache = null;
  try { fs.rmSync(_skillCatalogCacheFile(), { force: true }); } catch { /* cache is best-effort */ }
  if (opts.markDirty === false) return;
  // Sync engine dirty signal (lazy-require — stripped in the open-source build). Mirrors the pattern in
  // `agents.ts::_invalidateAgentListCache`: every cache-invalidate is also a disk-mutation
  // point, co-locating keeps wiring tight.
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    const sync = null as { markDirty?: (domain: string, relPath: string) => void };
    sync?.markDirty?.('skills', 'cloud/skills');
  } catch { /* features/sync stripped */ }
}

function _invalidateSkillListCacheForUser(userId: string, opts: { markDirty?: boolean } = {}): void {
  _skillListCache = null;
  try { fs.rmSync(userSkillCatalogCacheFile(userId), { force: true }); } catch { /* cache is best-effort */ }
  if (opts.markDirty === false) return;
  try {
    const sync = null as { markDirty?: (domain: string, relPath: string) => void };
    sync?.markDirty?.('skills', 'cloud/skills');
  } catch { /* features/sync stripped */ }
}

/** Internal cache invalidator + core-agent registry invalidator. Exported for
 *  the dev-only `skills_dev` module so its dual-write path goes through the
 *  same cache-busting chain as `writeCustomSkillFile`. */
export function invalidateSkillCachesForEdit(): void {
  _invalidateSkillListCache();
  invalidateCoreAgentSkills().catch(() => { /* runner may not be loaded yet */ });
}

export function invalidateSkillCachesForEditForUser(userId: string): void {
  if (safeId(userId)) _invalidateSkillListCacheForUser(userId);
  else _invalidateSkillListCache();
  invalidateCoreAgentSkills().catch(() => { /* runner may not be loaded yet */ });
}

/** Drop only the renderer-facing list cache. Marketplace reconcile writes local marketplace
 *  installs, not cloud/custom skill files, so it should not mark the sync domain dirty. */
export function clearSkillListCache(): void {
  _invalidateSkillListCache({ markDirty: false });
}

export function clearSkillListCacheForUser(userId: string): void {
  if (safeId(userId)) _invalidateSkillListCacheForUser(userId, { markDirty: false });
}

/** A skill id resolves to a built-in iff there's a directory with that name
 *  under the runtime built-in tree. The src tree may be missing in packaged
 *  builds, so the runtime tree is the authoritative check. */
export function isBuiltinSkill(skillId: string): boolean {
  return isBuiltinSkillForUser(getActiveUserId(), skillId);
}

function isBuiltinSkillForUser(userId: string, skillId: string): boolean {
  if (!skillId) return false;
  const d = path.join(userMarketplaceSkillsDir(userId), skillId);
  try { return fs.statSync(d).isDirectory(); } catch { return false; }
}

/** Resolve a skill id for edit-chat use, regardless of source. Returns the
 *  same shape as `getCustomSkill` but with `source` reflecting where the dir
 *  was found. Platform/builtin is checked first to match runtime conflict
 *  precedence. */
export async function getSkillForEdit(skillId: string): Promise<SkillForEdit | null> {
  return getSkillForEditForUser(getActiveUserId(), skillId);
}

export async function getSkillForEditForUser(userId: string, skillId: string): Promise<SkillForEdit | null> {
  if (!skillId) return null;
  const sources: Array<[SkillSource, string]> = [
    ['marketplace', userMarketplaceSkillsDir(userId)],
    ['custom', userSkillsDir(userId)],
  ];
  for (const [source, base] of sources) {
    const d = path.join(base, skillId);
    if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) continue;
    if (!hasSkillMd(d)) continue;
    let name = skillId;
    let descPair = { description_zh: '', description_en: '' };
    let category = '';
    let status = '';
    const md = skillMdFile(d);
    if (fs.existsSync(md)) {
      try {
        const { meta } = splitSkillMd(fs.readFileSync(md, 'utf8'));
        name = meta.name || skillId;
        const sidecar = readSkillCogSeedMetaSync(d);
        descPair = _resolveSkillDescriptions(meta, sidecar);
        category = _resolveSkillCategory(meta, sidecar);
        status = _resolveSkillStatus(meta, sidecar);
      } catch { /* ignore */ }
    }
    return {
      id: skillId, name, ...descPair, category,
      ...(status ? { status } : {}), source, dir: d,
    };
  }
  return null;
}

function _skillDirStamp(userId = getActiveUserId()): string {
  let stamp = '';
  for (const d of [CUSTOM_SKILLS_DIR(userId), userMarketplaceSkillsDir(userId)]) {
    try {
      const root = fs.statSync(d);
      stamp += `${d}:${root.mtimeMs};`;
      const children = fs.readdirSync(d, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => e.name)
        .sort();
      for (const child of children) {
        const childDir = path.join(d, child);
        let childMtime = 0;
        try { childMtime = fs.statSync(childDir).mtimeMs; } catch { /* ignore */ }
        stamp += `${child}:${childMtime}:${hasSkillMd(childDir) ? 1 : 0};`;
        for (const icon of ['icon.png', 'icon.webp', 'icon.jpg', 'icon.jpeg']) {
          try {
            const iconStat = fs.lstatSync(path.join(childDir, icon));
            stamp += `${icon}:${iconStat.mtimeMs}:${iconStat.size};`;
          } catch { /* no icon */ }
        }
      }
    }
    catch { stamp += `${d}:0;`; }
  }
  return stamp;
}

/** Full on-disk scan (custom + marketplace), INCLUDING agent-private
 *  (`ownerAgent`) skills, cached by per-dir mtime. The two public listers
 *  below filter this: `listSkills` drops owner-private entries (the user
 *  panel), `listAgentPrivateSkills` keeps only them (dev inspection). */
async function _allSkillListingsCached(userId = getActiveUserId()): Promise<SkillListing[]> {
  const rootStamp = _skillRootStamp(userId);
  if (
    _skillListCache
    && _skillListCache.rootStamp === rootStamp
    && _skillListCache.trustUntil > Date.now()
  ) {
    return _skillListCache.data;
  }
  if (!_skillListCache) {
    const persisted = _readPersistedSkillCatalog(rootStamp, userId);
    if (persisted) {
      _skillListCache = {
        stamp: persisted.stamp,
        rootStamp,
        trustUntil: Date.now() + SKILL_PERSISTED_TRUST_MS,
        data: persisted.data,
      };
      return persisted.data;
    }
  }
  const stamp = _skillDirStamp(userId);
  let out: SkillListing[];
  if (
    _skillListCache
    && _skillListCache.rootStamp === rootStamp
    && _skillListCache.stamp === stamp
  ) {
    out = _skillListCache.data;
  } else {
    out = [];
    const seen = new Set<string>();
    // Custom cloud skills are the explicit user override; marketplace/builtin
    // is the fallback when the custom directory is absent/empty.
    const sources: Array<[SkillSource, string]> = [['custom', CUSTOM_SKILLS_DIR(userId)], ['marketplace', userMarketplaceSkillsDir(userId)]];
    for (const [source, baseDir] of sources) {
      if (!fs.existsSync(baseDir)) continue;
      const names = fs.readdirSync(baseDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => e.name)
        .sort();
      for (const name of names) {
        if (seen.has(name)) {
          if (normalizeSkillSource(source) === 'marketplace') {
            log.warn(`id conflict: custom and marketplace both define "${name}" — custom wins, rename one`);
          }
          continue;
        }
        const skillDir = path.join(baseDir, name);
        const skillMd = skillMdFile(skillDir);
        if (!hasSkillMd(skillDir)) continue;
        seen.add(name);
        let displayName = name;
        let descPair = { description_zh: '', description_en: '' };
        let category = '';
        let status: string | undefined;
        let version: string | undefined;
        let marketplacePublishedAt: number | undefined;
        let marketplaceUpdatedAt: number | undefined;
        let defaultInstall: boolean | undefined;
        let isOpenSource: boolean | undefined;
        let ownerAgent = '';
        let cognitionOwned = false;
        let cognitionSource: SkillCognitionSource | undefined;
        if (fs.existsSync(skillMd)) {
          try {
            const meta = parseSkillFrontmatter(fs.readFileSync(skillMd, 'utf8'));
            const sidecar = readSkillCogSeedMetaSync(skillDir);
            descPair = _resolveSkillDescriptions(meta, sidecar);
            displayName = meta.name as string || name;
            category = _resolveSkillCategory(meta, sidecar);
            status = _resolveSkillStatus(meta, sidecar) || undefined;
            ownerAgent = typeof meta.ownerAgent === 'string' ? meta.ownerAgent.trim() : '';
            // 认知归属只属于自建技能；平台安装包/外部技能不允许带这枚标记。
            if (!isMarketplaceSource(source) && sidecar.cognition_owned === true) {
              cognitionOwned = true;
              cognitionSource = sidecar.cognition_source;
            }
          } catch { /* ignore */ }
        }
        // Marketplace-installed skills carry `_install.json` with `version`. Author uid may also
        // be present for install/reconcile compatibility, but the global UI intentionally does
        // not surface it.
        if (isMarketplaceSource(source)) {
          // ⚠️ specs/010 FR-019/FR-020/FR-067：列表里的 `version` 是**本机实际已安装版本**，
          // 必须经 `installed-version.ts` 这一单一判定入口取得——目录页的「有更新」状态就是拿
          // 它和目录版本比的。此处**不再自行解释** `_install.json.version`：落盘未完成或标记
          // 损坏时该入口返回 null（判不出），而直接读文件会把一个未落地的版本当成已装版本。
          // 其余字段（发布时间、默认安装、停用状态）仍来自同一个标记文件，语义不同、各取各的。
          const actualVersion = installedVersionOf(userId, name);
          version = actualVersion ? normalizeInstallVersion(actualVersion) : undefined;
          try {
            const metaFile = path.join(baseDir, name, '_install.json');
            if (fs.existsSync(metaFile)) {
              const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
              if (meta && typeof meta.published_at === 'number') marketplacePublishedAt = meta.published_at;
              if (meta && typeof meta.updated_at === 'number') marketplaceUpdatedAt = meta.updated_at;
              if (meta && typeof meta.default_install === 'boolean') defaultInstall = meta.default_install;
              if (meta && typeof meta.is_open_source === 'boolean') isOpenSource = meta.is_open_source;
              if (meta && typeof meta.status === 'string') status = meta.status;
              else if (meta && typeof meta.state === 'string') status = meta.state;
            }
          } catch (err) {
            log.warn(`marketplace skill install metadata unreadable id=${name}: ${(err as Error).message}`);
          }
        }
        const iconDataUrl = localSkillIconDataUrl(skillDir);
        out.push({
          id: name, name: displayName, source: normalizeSkillSource(source), ...descPair,
          ...(iconDataUrl ? { icon_data_url: iconDataUrl } : {}),
          category, enabled: true, version,
          ...(typeof status === 'string' ? { status } : {}),
          ...(typeof marketplacePublishedAt === 'number' ? { marketplace_published_at: marketplacePublishedAt } : {}),
          ...(typeof marketplaceUpdatedAt === 'number' ? { marketplace_updated_at: marketplaceUpdatedAt } : {}),
          ...(typeof defaultInstall === 'boolean' ? { default_install: defaultInstall } : {}),
          ...(typeof isOpenSource === 'boolean' ? { is_open_source: isOpenSource } : {}),
          ...(ownerAgent ? { ownerAgent } : {}),
          ...(cognitionOwned ? { cognitionOwned: true, ...(cognitionSource ? { cognitionSource } : {}) } : {}),
          ...(isMarketplaceSource(source) && isBundledSkillId(name) ? { bundled: true } : {}),
        });
      }
    }
    _skillListCache = {
      stamp,
      rootStamp,
      trustUntil: 0,
      data: out,
    };
    _writePersistedSkillCatalog(rootStamp, stamp, out, userId);
  }
  return out;
}

/** Overlay per-user enabled overrides outside the cache (same pattern as
 *  listAgents). Cheap per-call read so a toggle takes effect immediately
 *  without having to bump dir mtime. */
function _overlaySkillEnabled(list: SkillListing[], userId = getActiveUserId()): SkillListing[] {
  const { skills: disabledSkillIds } = readDisabledSets(userId);
  return list.map((s) => ({
    ...s, enabled: !disabledSkillIds.has(s.id),
    ...(s.source === 'marketplace' && !s.ownerAgent ? { status: readContentStatus(userId, s.id).raw } : {}),
  }));
}

/**
 * Annotate marketplace entries with their security-receipt state.
 *
 * Kept separate from `_overlaySkillEnabled` because the two answer different
 * questions and must not be conflated: `enabled` is the user's preference and
 * they can toggle it back, whereas a withheld skill is held by verification and
 * the user cannot re-enable it. Merging them into one "unavailable" flag would
 * invite exactly the "just toggle it on" affordance that must not exist.
 *
 * Reads receipts rather than rescanning. `partitionSkillsByTrust` already
 * rescans anything stale (that is what makes the withheld verdict current), so
 * by the time the receipt is read it describes the bytes on disk. Building the
 * informational half from `listReceipts` keeps this to one directory read
 * instead of a second hash pass over the corpus.
 *
 * Only marketplace installs carry receipts (`reverifySkill` resolves
 * `userMarketplaceSkillDir`), so custom skills are left unannotated rather than
 * probed for a receipt that never exists and mislabeled `unchecked`.
 *
 * Failure is silent by design: this is presentation. If the trust check throws,
 * entries come back unannotated — the same fail-open direction the load gate
 * uses, and one that cannot make a working skill look broken.
 */
async function _overlaySkillSecurity(list: SkillListing[], userId = getActiveUserId()): Promise<SkillListing[]> {
  // Custom skills are included now that `reverifySkill` resolves their directory
  // too. They were excluded while it looked only in the marketplace tree, where
  // a custom id never exists — so they came back `unknown` and were left
  // unannotated rather than mislabelled. Both kinds are scanned by the same
  // rules: `skills.writeFile` and the self-evolution patch path both write into
  // the custom tree, so its bytes are not necessarily hand-authored.
  //
  // Agent-private skills stay out: `listSkills` already excludes them, so
  // nothing here can see one.
  const scannableIds = list
    .filter((s) => s.source === 'marketplace' || s.source === 'custom')
    .map((s) => s.id);
  if (!scannableIds.length) return list;

  let withheldById: Map<string, string>;
  let receiptById: Map<string, SecurityReceipt>;
  try {
    const { withheld } = await partitionSkillsByTrustDeep(userId, scannableIds);
    withheldById = new Map(withheld.map((w) => [w.skillId, w.reason || 'unknown']));
    receiptById = new Map(listReceipts(userId).map((r) => [r.skillId, r]));
  } catch {
    return list;
  }

  return list.map((s) => {
    if (s.source !== 'marketplace' && s.source !== 'custom') return s;
    // External skills (Claude Code / Codex, `category: 'external'`) live outside
    // our skill trees: no receipt is ever written for them and no scan will run.
    // They carry `source: 'custom'`, so without this they fell through as
    // `unchecked` — which promises "a scan will run on next load" and would never
    // come true. Left unannotated instead: no claim rather than a false one.
    if (s.category === 'external') return s;
    const reason = withheldById.get(s.id);
    const receipt = receiptById.get(s.id);
    const common = receipt
      ? {
        scannedAt: receipt.scannedAt,
        validatorVersion: receipt.validatorVersion,
        findingCount: receipt.violationCount,
        // Deep-scan provenance. All optional: receipts written before the
        // scanner existed, or by a scan that could not run it, simply omit
        // these and the UI falls back to the plain "checked at" line.
        ...(typeof receipt.securityScore === 'number'
          ? { securityScore: receipt.securityScore } : {}),
        ...(receipt.scannerVersion ? { scannerVersion: receipt.scannerVersion } : {}),
        ...(receipt.rulesetVersion ? { rulesetVersion: receipt.rulesetVersion } : {}),
        ...(typeof receipt.isolated === 'boolean' ? { isolated: receipt.isolated } : {}),
        ...(receipt.rulesDegraded ? { rulesDegraded: true } : {}),
        // Only forwarded when the receipt actually records it. A missing value
        // must stay missing rather than defaulting to `local`: an old receipt is
        // of unknown depth, and guessing the weaker value would put a "coverage
        // is weaker" caveat on skills that may well have had a full scan.
        ...(receipt.scanner ? { scanner: receipt.scanner } : {}),
        ...(receipt.verdictSource ? { verdictSource: receipt.verdictSource } : {}),
        ...(receipt.attackSurface ? { attackSurface: { ...receipt.attackSurface } } : {}),
        ...(receipt.instructionRisk ? { instructionRisk: receipt.instructionRisk } : {}),
        ...(receipt.declarationCheck ? { declarationCheck: receipt.declarationCheck } : {}),
        ...(receipt.userOverride ? { userOverride: receipt.userOverride } : {}),
      }
      : {};
    // One verdict object per skill, resolved here so the card, the mention
    // picker and the 安全与信任 page never re-derive it differently. `paused`
    // covers withheld-for-a-non-finding reason (bytes moved, rules expired):
    // not loadable, but not "a scan refused this" either.
    const verdict: SecurityVerdict = reason
      ? (reason === 'blocked_by_findings' && receipt
        ? securityVerdictOf(receipt)
        : { key: 'paused', loadable: false })
      : securityVerdictOf(receipt);
    if (reason) {
      return { ...s, security: { status: 'withheld' as const, reason, verdict, ...common } };
    }
    if (!receipt) return { ...s, security: { status: 'unchecked' as const, verdict } };
    // A `blocked` receipt without a withheld verdict cannot normally happen (the
    // gate would have withheld it); treat it as withheld rather than inventing a
    // fourth state, so the two never disagree in the UI.
    // 一条被拒的回执，只有在**没有有效放行**时才算 withheld。
    //
    // 这个兜底分支原本假设「被拒就一定进了 withheld 列表」，用户放行之后不再
    // 成立：`partitionSkillsByTrustDeep` 会因为 `userOverride` 把技能判成可用，
    // 而这里仍按 blocked 打上「已拦截」——放行写成功了，界面却照旧锁着。
    if (receipt.decision === 'blocked' && !overrideIsActive(receipt.userOverride)) {
      // Same vocabulary as `_withheldReasonOf`: the receipt refused these
      // bytes, the bytes themselves are not stale. A distinct value here would
      // make the renderer's reason switch fall through to the tamper hint for
      // exactly the skills that were refused on content.
      return { ...s, security: { status: 'withheld' as const, reason: 'blocked_by_findings', verdict, ...common } };
    }
    // `decision: 'risk'` means "the scan recorded at least one violation of any
    // level" — including LOW/MEDIUM metadata nits like a missing `_meta.json`
    // category. The receipt keeps the raw decision; showing it verbatim is
    // presentation, and it must not cry wolf.
    //
    // That judgement lives in one place (`securityNotableOf`): the 安全与信任 page
    // reads the same receipts and used to draw the opposite conclusion from them,
    // because it counted every `risk` as a security risk.
    const status = securityNotableOf(receipt) ? 'risk' as const : 'verified' as const;
    return { ...s, security: { status, verdict, ...common } };
  });
}

/** 外部技能目录（~/.claude/skills、~/.codex/skills/.system）扫描缓存：
 *  目录 stamp（mtimeMs+size）不变且未过 TTL 时直接复用，避免每次
 *  spaces.list / resources.catalog / runTurn 都同步扫一遍用户主目录。 */
let _externalSkillCache: { at: number; stamp: string; items: SkillListing[] } | null = null;
const EXTERNAL_SKILL_CACHE_TTL_MS = 15_000;

function _externalSkillStamp(): string {
  const roots = [
    path.join(os.homedir(), '.claude', 'skills'),
    path.join(os.homedir(), '.codex', 'skills', '.system'),
  ];
  let stamp = '';
  for (const root of roots) {
    try {
      const st = fs.statSync(root);
      stamp += `${root}:${st.mtimeMs}:${st.size};`;
    } catch {
      stamp += `${root}:missing;`;
    }
  }
  return stamp;
}

async function _scanExternalSkills(): Promise<SkillListing[]> {
  const external: SkillListing[] = [];
  const roots = EXTERNAL_SKILL_ROOTS;
  for (const { root, prefix, label } of roots) {
    let entries: import('node:fs').Dirent[];
    try { entries = await fsp.readdir(root, { withFileTypes: true }); }
    catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const skillMdPath = path.join(root, entry.name, 'SKILL.md');
      try {
        const content = await fsp.readFile(skillMdPath, 'utf8');
        const meta = parseSkillFrontmatter(content);
        const displayName = (typeof meta.name === 'string' && meta.name.trim()) || entry.name;
        const description = (typeof meta.description === 'string' && meta.description.trim()) || '';
        external.push({
          id: `${prefix}:${entry.name}`,
          name: `[${label}] ${displayName}`,
          source: 'custom',
          description_en: description,
          description_zh: description,
          category: 'external',
          enabled: true,
        });
      } catch (err) {
        log.warn(`failed to read ${label} skill ${entry.name}:`, err);
      }
    }
  }
  return external;
}

/** Scan `<workspace>/.cogseed/skills` and `<workspace>/.claude/skills`.
 *  Workspace-local IDs use the reserved `ws-` prefix so they cannot collide
 *  with installed hex/name IDs. Execution is still gated by the Agent
 *  allowlist and the runtime action approval. */
export async function listWorkspaceSkills(workspaceRoot: string): Promise<SkillListing[]> {
  const out: SkillListing[] = [];
  const seen = new Set<string>();
  const roots = [
    path.join(workspaceRoot, '.cogseed', 'skills'),
    path.join(workspaceRoot, '.claude', 'skills'),
  ];
  for (const root of roots) {
    let entries: import('node:fs').Dirent[];
    try { entries = await fsp.readdir(root, { withFileTypes: true }); }
    catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory() || !SKILL_NAME_RE.test(entry.name)) continue;
      const id = `ws-${entry.name}`;
      if (seen.has(id)) continue;
      try {
        const content = await fsp.readFile(path.join(root, entry.name, 'SKILL.md'), 'utf8');
        const meta = parseSkillFrontmatter(content);
        const displayName = (typeof meta.name === 'string' && meta.name.trim()) || entry.name;
        const description = (typeof meta.description === 'string' && meta.description.trim()) || '';
        out.push({
          id,
          name: displayName,
          source: 'custom',
          description_en: description,
          description_zh: description,
          category: 'workspace',
          enabled: true,
          workspaceRoot,
        });
        seen.add(id);
      } catch {
        // A workspace skill without a readable SKILL.md is ignored.
      }
    }
  }
  return out;
}

/** Read a file from a workspace-local skill, path-confined to its directory. */
export async function readWorkspaceSkillFile(
  workspaceRoot: string,
  skillId: string,
  filepath = 'SKILL.md',
): Promise<Result<{ content: string; ext: string; path: string }>> {
  if (!skillId.startsWith('ws-')) return { ok: false, error: 'not a workspace skill' };
  const name = skillId.slice(3);
  if (!SKILL_NAME_RE.test(name)) return { ok: false, error: 'invalid workspace skill id' };
  const candidates = [
    path.join(workspaceRoot, '.cogseed', 'skills', name),
    path.join(workspaceRoot, '.claude', 'skills', name),
  ];
  for (const skillDir of candidates) {
    const target = path.resolve(skillDir, filepath);
    if (target !== skillDir && !target.startsWith(skillDir + path.sep)) continue;
    try {
      if (!fs.statSync(skillDir).isDirectory() || !fs.statSync(target).isFile()) continue;
      const content = fs.readFileSync(target, 'utf8');
      const ext = path.extname(target).toLowerCase().replace(/^\./, '');
      return { ok: true, content, ext, path: filepath };
    } catch {
      // Try the other root.
    }
  }
  return { ok: false, error: 'file not found' };
}

/** Lightweight skill catalog for reference pickers and relationship indexes.
 *
 * This deliberately omits the deep security-receipt overlay. Callers may use
 * the returned ids and labels for display/reference bookkeeping, but skill
 * execution must still pass through the runtime trust gate. Keeping the
 * catalog separate prevents an inventory page from waiting while a stale
 * library is rescanned sequentially.
 */
export async function listSkillCatalog(): Promise<SkillListing[]> {
  return listSkillCatalogForUser(getActiveUserId());
}

/** User-scoped skill catalog used by queued and Creator control-plane work. */
export async function listSkillCatalogForUser(
  userId: string,
  opts: { cwd?: string } = {},
): Promise<SkillListing[]> {
  if (!safeId(userId)) return [];
  const internal = _overlaySkillEnabled((await _allSkillListingsCached(userId)).filter((s) => !s.ownerAgent), userId);
  const workspace = opts.cwd ? await listWorkspaceSkills(opts.cwd) : [];

  // Auto-detect external skills from Claude Code and Codex（带目录 stamp 缓存）
  const stamp = _externalSkillStamp();
  const external = _externalSkillCache && _externalSkillCache.stamp === stamp
    && Date.now() - _externalSkillCache.at < EXTERNAL_SKILL_CACHE_TTL_MS
    ? _externalSkillCache.items
    : await _scanExternalSkills();
  if (!(_externalSkillCache && _externalSkillCache.stamp === stamp
    && Date.now() - _externalSkillCache.at < EXTERNAL_SKILL_CACHE_TTL_MS)) {
    _externalSkillCache = { at: Date.now(), stamp, items: external };
  }

  const merged = new Map<string, SkillListing>();
  for (const skill of workspace) merged.set(skill.id, skill);
  for (const skill of [...internal, ...external]) {
    if (!merged.has(skill.id)) merged.set(skill.id, skill);
  }
  return [...merged.values()];
}

/** User-facing skill list — custom + marketplace + external (Claude Code, Codex),
 *  EXCLUDING agent-private (`ownerAgent`) skills (those belong to one agent's
 *  internal pipeline and must not appear in the panel; see PC CLAUDE.md §Skills). */
export async function listSkills(): Promise<SkillListing[]> {
  // External skills carry no receipt, and neither do custom ones — the overlay
  // leaves unannotated what it cannot vouch for rather than labelling it
  // `unchecked`, which would read as "scanned, nothing found".
  return listSkillsForUser(getActiveUserId());
}

/** User-scoped skill list for queued work and Creator provenance checks. */
export async function listSkillsForUser(
  userId: string,
  opts: { cwd?: string } = {},
): Promise<SkillListing[]> {
  if (!safeId(userId)) return [];
  return _overlaySkillSecurity(await listSkillCatalogForUser(userId, opts), userId);
}

/** 技能库面板专用列表：用户技能之外补上系统自带技能（只读）。
 *  系统技能不进共享目录（listSkills / listSkillCatalogForUser），以免波及智能体技能解析、
 *  安全扫描、搜索索引、空间有效集等消费方；只有技能库面板看到它们，只读、可转为认知技能。
 *  同名以用户技能为准（系统技能让位），与能力索引同一口径。 */
async function listSystemSkillSpecs(userId: string) {
  const core = await import('#core-agent');
  return new core.SkillLoader({ dirs: [userSystemSkillsDir(userId)] }).list();
}

export async function listSkillsForLibrary(userId: string): Promise<SkillListing[]> {
  if (!safeId(userId)) return [];
  const base = await listSkillsForUser(userId);
  const seen = new Set(base.map((s) => s.id));
  const systemRows: SkillListing[] = [];
  for (const spec of await listSystemSkillSpecs(userId)) {
    if (seen.has(spec.id)) continue;
    seen.add(spec.id);
    systemRows.push({
      id: spec.id,
      name: spec.name || spec.id,
      source: 'system',
      description_zh: spec.description_zh || '',
      description_en: spec.description_en || '',
      category: '',
      enabled: true,
      readOnly: true,
    });
  }
  return [...base, ...systemRows];
}

/** 认知技能 的子集：同一套自建技能包里挂上归属标记的那些。
 *  只扫描 cloud/skills 缓存，不拉外部/全局技能；平台安装包和未标记工具技能都不算。 */
export async function listCognitionSkillsForUser(userId: string): Promise<SkillListing[]> {
  if (!safeId(userId)) return [];
  const internal = _overlaySkillEnabled(
    (await _allSkillListingsCached(userId)).filter((s) => !s.ownerAgent),
    userId,
  );
  const rows = internal.filter((s) => s.source === 'custom'
    && s.cognitionOwned === true
    && s.category !== 'external');
  const { readCurrentSkillVersionForUser } = await import('./skills/version-store');
  return Promise.all(rows.map(async (skill) => {
    const current = await readCurrentSkillVersionForUser(userId, skill.id);
    return current.version ? { ...skill, version: current.version } : skill;
  }));
}

/** 全来源技能能力索引：使用链路给模型判断「读不读」的清单，只含名称与描述，不含正文。
 *  覆盖自建/平台/随包/外部/工作区/系统自带与 Agent 私有技能。认知技能额外标
 *  cognitionOwned，供知识侧区分归属；Agent 私有技能标 source:'agent'，只用不改。 */
export interface SkillCapabilityIndexEntry {
  id: string;
  name: string;
  description_zh: string;
  description_en: string;
  source: 'custom' | 'platform' | 'builtin' | 'external' | 'workspace' | 'system' | 'agent';
  enabled: boolean;
  cognitionOwned?: boolean;
}

export async function listSkillCapabilityIndexForUser(userId: string): Promise<SkillCapabilityIndexEntry[]> {
  if (!safeId(userId)) return [];
  const catalog = await listSkillCatalogForUser(userId);
  const entries = new Map<string, SkillCapabilityIndexEntry>();
  for (const skill of catalog) {
    const source: SkillCapabilityIndexEntry['source'] = skill.category === 'external' ? 'external'
      : skill.category === 'workspace' ? 'workspace'
      : skill.source === 'marketplace' ? (skill.bundled ? 'builtin' : 'platform')
      : 'custom';
    entries.set(skill.id, {
      id: skill.id,
      name: skill.name,
      description_zh: skill.description_zh,
      description_en: skill.description_en,
      source,
      enabled: skill.enabled,
      ...(skill.cognitionOwned ? { cognitionOwned: true } : {}),
    });
  }
  const core = await import('#core-agent');
  for (const spec of await listSystemSkillSpecs(userId)) {
    if (entries.has(spec.id)) continue;
    entries.set(spec.id, {
      id: spec.id,
      name: spec.name || spec.id,
      description_zh: spec.description_zh || '',
      description_en: spec.description_en || '',
      source: 'system',
      enabled: true,
    });
  }
  // Agent 私有技能（自进化 skills + private_skills）：归特定 Agent，只用不改，
  // 仍进能力索引供模型可见。按 Agent 目录枚举，同名以先入者为准。
  let agentIds: string[] = [];
  try {
    agentIds = fs.readdirSync(userAgentsDir(userId), { withFileTypes: true })
      .filter((e) => e.isDirectory() && safeId(e.name))
      .map((e) => e.name);
  } catch { /* 无 Agent 目录 */ }
  for (const agentId of agentIds) {
    const agentLoader = new core.SkillLoader({
      dirs: [agentEvolvedSkillsDir(userId, agentId), agentPrivateSkillsDir(userId, agentId)],
    });
    for (const spec of agentLoader.list()) {
      if (entries.has(spec.id)) continue;
      entries.set(spec.id, {
        id: spec.id,
        name: spec.name || spec.id,
        description_zh: spec.description_zh || '',
        description_en: spec.description_en || '',
        source: 'agent',
        enabled: true,
      });
    }
  }
  return [...entries.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** Dev-only: the agent-private (`ownerAgent`) skills hidden from `listSkills`.
 *  P-r3-41（2026-10-01 拍板）：配套的渲染层合并函数与其 `skills.listPrivate`
 *  调用已按「死代码里的死通道」删除——通道从未注册、渲染守卫恒真使调用
 *  不可达，本导出随之退役（零消费零测试）。恢复 dev 检查区需两向一起做：
 *  注册 dev-gated 处理器 + 渲染层修活守卫。 */

/** Toggle the active user's enabled override for a skill. Triggers the
 *  same invalidation chain as a custom-skill mutation so the next runner
 *  build re-renders the skills system-prompt block. */
export function setSkillEnabledForActiveUser(skillId: string, enabled: boolean): void {
  setSkillEnabledForUser(getActiveUserId(), skillId, enabled);
}

export function setSkillEnabledForUser(userId: string, skillId: string, enabled: boolean): void {
  // 重新启用才计一次「安装/启用」；读不到旧状态时按原本可用处理，避免误报。
  let wasEnabled = true;
  try { wasEnabled = isSkillEnabled(userId, skillId); } catch { /* 读不到按原本可用 */ }
  setSkillEnabled(userId, skillId, enabled);
  if (enabled && !wasEnabled) void recordSkillEnabled(userId, skillId);
  // `enabled` is overlaid outside the catalog cache, so toggling it must not
  // discard and rebuild the unchanged SKILL.md snapshot.
  invalidateCoreAgentSkills();
}

export type Result<T = Record<string, unknown>> = ({ ok: true } & T) | { ok: false; error: string };

export async function readSkillFile(
  source: SkillSourceInput, skillId: string, filepath = 'SKILL.md',
): Promise<Result<{ content: string; ext: string; path: string }>> {
  return readSkillFileForUser(getActiveUserId(), source, skillId, filepath);
}

export async function readSkillFileForUser(
  userId: string, source: SkillSourceInput, skillId: string, filepath = 'SKILL.md',
): Promise<Result<{ content: string; ext: string; path: string }>> {
  const base = skillBaseDirForUser(userId, source);
  const skillDir = path.resolve(base, skillId);
  const target = path.resolve(skillDir, filepath);
  if (target !== skillDir && !target.startsWith(skillDir + path.sep)) {
    return { ok: false, error: 'invalid path' };
  }
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    return { ok: false, error: 'file not found' };
  }
  try {
    const content = fs.readFileSync(target, 'utf8');
    const ext = path.extname(target).toLowerCase().replace(/^\./, '');
    return { ok: true, content, ext, path: filepath };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

export async function listSkillTree(
  source: SkillSourceInput, skillId: string,
): Promise<Result<{ tree: SkillTreeNode[] }>> {
  return listSkillTreeForUser(getActiveUserId(), source, skillId);
}

export async function listSkillTreeForUser(
  userId: string, source: SkillSourceInput, skillId: string,
): Promise<Result<{ tree: SkillTreeNode[] }>> {
  const base = skillBaseDirForUser(userId, source);
  const skillDir = path.resolve(base, skillId);
  if (!fs.existsSync(skillDir) || !fs.statSync(skillDir).isDirectory()) {
    return { ok: false, error: 'skill not found' };
  }

  function walk(dir: string, rel = ''): SkillTreeNode[] {
    let items: fs.Dirent[];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true })
        .sort((a, b) => {
          if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
          return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
        });
    } catch { return []; }

    const out: SkillTreeNode[] = [];
    for (const e of items) {
      if (SKILL_TREE_IGNORE.has(e.name) || e.name.startsWith('.')) continue;
      if (_isGeneratedSkillSidecarName(e.name)) continue;
      const relPath = rel ? `${rel}/${e.name}` : e.name;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        out.push({ name: e.name, path: relPath, type: 'dir', children: walk(full, relPath) });
      } else if (e.isFile()) {
        out.push({
          name: e.name,
          path: relPath,
          type: 'file',
          ext: path.extname(e.name).toLowerCase().replace(/^\./, ''),
        });
      }
    }
    return out;
  }

  return { ok: true, tree: walk(skillDir) };
}

// ═══════════════════════════════════════════════════════════════════════
// 4. Custom skill CRUD
// ═══════════════════════════════════════════════════════════════════════

export function validateSkillName(name: string): string {
  if (!name) return t('skills.errors.name_required');
  if (nameDisplayWidth(name) > NAME_DISPLAY_MAX_UNITS) return t('skills.errors.name_too_long');
  if (!SKILL_NAME_RE.test(name)) {
    return t('skills.errors.name_invalid');
  }
  return '';
}

// Id-shape rules live in ./skill_id (leaf module) so this file and skill_trust.ts
// share one contract without an import cycle. Re-exported here because
// security-report.ts reaches them through `require('../skills')`.
export { isValidSkillId, isExternalSkillId, isScannableSkillId, SKILL_EXTERNAL_ID_RE };

function customSkillDir(skillId: string): string {
  return path.join(CUSTOM_SKILLS_DIR(), skillId);
}

function customSkillDirForUser(userId: string, skillId: string): string {
  return path.join(userSkillsDir(userId), skillId);
}

export function skillMdContent(
  name: string,
  description: string | { zh?: string; en?: string },
  body = '',
  category = '',
  status = '',
): string {
  const cleanName = (name || '').replace(/\n/g, ' ').replace(/"/g, '\\"');
  const sanitize = (s: string) => _normalizeDisplayDescription(s).replace(/\n/g, ' ').replace(/"/g, '\\"');
  // SKILL.md stays host-generic: only `name` + a single dispatch
  // `description`. CogSeed-only metadata (category / localized descriptions /
  // routing hints) lives in _meta.json next to the file.
  let desc = '';
  if (typeof description === 'string') {
    desc = description;
  } else if (description && typeof description === 'object') {
    const lang = descriptionLang(getLanguage());
    desc = lang === 'zh'
      ? (description.zh || description.en || '')
      : (description.en || description.zh || '');
  }
  const cleanDesc = sanitize(desc);
  const trimmedBody = body.replace(/^\n+/, '');
  void category;
  void status;
  return `---\nname: "${cleanName}"\ndescription: "${cleanDesc}"\n---\n\n${trimmedBody}`;
}

export function splitSkillMd(text: string): { meta: SkillFrontmatter; body: string } {
  if (!text.startsWith('---')) return { meta: {}, body: text };
  const end = text.indexOf('---', 3);
  if (end === -1) return { meta: {}, body: text };
  return {
    meta: parseSkillFrontmatter(text),
    body: text.slice(end + 3).replace(/^\n+/, ''),
  };
}

function ensureSkillMdCategoryForWrite(content: string): string {
  if (!content.startsWith('---')) return content;
  const end = content.indexOf('---', 3);
  if (end === -1) return content;
  const meta = parseSkillFrontmatter(content);
  const current = String(meta.category || '').trim();
  const repaired = current
    ? normalizeMarketplaceCategoryCode(current)
    : DEFAULT_MARKETPLACE_CATEGORY_CODE;
  if (current && repaired === current) {
    return content;
  }
  const line = `category: "${repaired}"`;
  let fm = content.slice(3, end);
  if (CATEGORY_LINE_RE.test(fm)) {
    fm = fm.replace(CATEGORY_LINE_RE, (m, prefix) => `${prefix}${line}`);
  } else {
    fm = `${fm}${fm.endsWith('\n') ? '' : '\n'}${line}\n`;
  }
  return `---${fm}${content.slice(end)}`;
}

function normalizeSkillMdForWrite(content: string, fallbackName = ''): string {
  if (!content.startsWith('---')) return content;
  const { meta, body } = splitSkillMd(content);
  const name = String(meta.name || fallbackName || '').trim();
  const descPair = migrateDescriptionPair(meta as any);
  return skillMdContent(name, { zh: descPair.description_zh, en: descPair.description_en }, body);
}

export async function getCustomSkillForUser(userId: string, skillId: string): Promise<CustomSkill | null> {
  const d = customSkillDirForUser(userId, skillId);
  if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) return null;
  if (!hasSkillMd(d)) return null;
  const md = skillMdFile(d);
  let name = skillId;
  let descPair = { description_zh: '', description_en: '' };
  let category = '';
  let status = '';
  if (fs.existsSync(md)) {
    try {
      const { meta } = splitSkillMd(fs.readFileSync(md, 'utf8'));
      name = meta.name || skillId;
      const sidecar = readSkillCogSeedMetaSync(d);
      descPair = _resolveSkillDescriptions(meta, sidecar);
      category = _resolveSkillCategory(meta, sidecar);
      status = _resolveSkillStatus(meta, sidecar);
    } catch { /* ignore */ }
  }
  return {
    id: skillId, name, ...descPair, category,
    status, source: 'custom', dir: d,
  };
}

export async function getCustomSkill(skillId: string): Promise<CustomSkill | null> {
  return getCustomSkillForUser(getActiveUserId(), skillId);
}

export async function listCustomSkillFiles(skillId: string): Promise<SkillFileInfo[]> {
  return _listSkillFilesAt(customSkillDir(skillId));
}

/** User-scoped file manifest used by queued skill-edit chats. */
export async function listCustomSkillFilesForUser(userId: string, skillId: string): Promise<SkillFileInfo[]> {
  return _listSkillFilesAt(customSkillDirForUser(userId, skillId));
}

/** Internal: walk a skill directory (custom or built-in) and return its file
 *  manifest. Same ignore-set as the dir-tree walker. */
async function _listSkillFilesAt(skillDir: string): Promise<SkillFileInfo[]> {
  const d = path.resolve(skillDir);
  if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) return [];
  const out: SkillFileInfo[] = [];

  function walk(dir: string, relBase = ''): void {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = relBase ? `${relBase}/${e.name}` : e.name;
      const parts = rel.split('/');
      if (parts.some((p) => p.startsWith('.') || SKILL_TREE_IGNORE.has(p))) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, rel);
      else if (e.isFile()) {
        let size = 0;
        try { size = fs.statSync(full).size; } catch { /* ignore */ }
        out.push({ path: rel, bytes: size });
      }
    }
  }
  walk(d);
  return out;
}

/**
 * The client's same-id prohibition, in one place.
 *
 * A custom skill's id IS its directory name under `<uid>/cloud/skills/`, and the registry
 * resolves the two skill roots marketplace-first, first-wins (`_allSkillListings`). So an id
 * already taken by a marketplace install would be silently shadowed rather than shown — the
 * create is rejected instead, so the user renames up front.
 *
 * Extracted from `createCustomSkill` so every path that brings a custom skill into existence
 * passes the same two gates. specs/010 FR-055 leans on this prohibition: it is what makes the
 * fork order ("uninstall the official copy first, then copy") a hard requirement.
 */
/** Per-user form of {@link assertCustomSkillIdAvailable}. Explicit-scope callers (queued
 * commander mutations, directory imports) can run after the active user changed, so they
 * must gate against the directories of the user the work belongs to. */
export function assertCustomSkillIdAvailableForUser(userId: string, name: string): void {
  if (fs.existsSync(customSkillDirForUser(userId, name))) throw new Error(t('skills.errors.skill_exists', { name }));
  if (fs.existsSync(path.join(userMarketplaceSkillsDir(userId), name))) {
    throw new Error(t('skills.errors.builtin_conflict', { name }));
  }
}

export function assertCustomSkillIdAvailable(name: string): void {
  assertCustomSkillIdAvailableForUser(getActiveUserId(), name);
}

/** A free custom-skill id derived from `baseName`, using the existing import dedupe rule. */
export function reserveFreeCustomSkillId(baseName: string, userId = getActiveUserId()): string {
  return _dedupeImportName(userId, baseName, new Set<string>());
}

/**
 * Ids of custom skills whose **display name** equals `displayName`.
 *
 * The prohibition above is an id-space rule, and a marketplace install's id is its
 * `content_id` — so it cannot see that an installed Hub skill and a custom skill show the
 * same name to the user. specs/010 FR-060 needs exactly that comparison when the official
 * copy is reinstalled next to a fork, so it is made here, over the same frontmatter `name`
 * the list renders.
 */
export function findCustomSkillIdsByDisplayName(displayName: string): string[] {
  const wanted = (displayName || '').trim();
  if (!wanted) return [];
  const root = CUSTOM_SKILLS_DIR();
  let entries: import('node:fs').Dirent[];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return []; }
  const out: string[] = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    const dir = path.join(root, e.name);
    if (!hasSkillMd(dir)) continue;
    let name = e.name;
    try {
      const meta = parseSkillFrontmatter(fs.readFileSync(skillMdFile(dir), 'utf8'));
      if (typeof meta.name === 'string' && meta.name.trim()) name = meta.name.trim();
    } catch { /* fall back to the dir name */ }
    if (name === wanted) out.push(e.name);
  }
  return out;
}

/**
 * Promote an already-materialized skill tree into `<uid>/cloud/skills/<id>/`.
 *
 * The single atomic step of the fork flow (specs/010 FR-055–FR-057): the tree is copied
 * elsewhere first, and only this rename makes it a custom skill — so a crash can never leave
 * a half-built skill where the loader would see it. Passes the same two gates as
 * `createCustomSkill`, which is what refuses the reversed order while the official copy is
 * still installed.
 *
 * `desiredId` must already be free and must match the staged SKILL.md `name`; the caller owns
 * dedupe, because the rename it may imply is a user-facing decision.
 */
export async function adoptCustomSkillFromStagedTree(opts: {
  userId?: string;
  stagingDir: string;
  desiredId: string;
  forkedFrom?: { content_id: string; version: string; source?: 'marketplace' | 'system' };
}): Promise<CustomSkill | null> {
  const { stagingDir, desiredId, forkedFrom } = opts;
  const uid = opts.userId || getActiveUserId();
  const err = validateSkillName(desiredId);
  if (err) throw new Error(err);
  if (!hasSkillMd(stagingDir)) throw new Error(t('skills.errors.create_missing_skill_md'));
  assertCustomSkillIdAvailableForUser(uid, desiredId);

  const d = customSkillDirForUser(uid, desiredId);
  fs.mkdirSync(path.dirname(d), { recursive: true });
  fs.renameSync(stagingDir, d);
  if (forkedFrom) markSkillForkedFromSync(d, forkedFrom);
  // Same sync-tombstone guard as `createCustomSkill`: stamp mtime to now so a recent delete
  // tombstone for this id cannot make the next sync pass re-delete the adopted tree.
  try { fs.utimesSync(skillMdFile(d), new Date(), new Date()); } catch { /* best effort */ }
  log.info(`adopted custom skill id=${desiredId}${forkedFrom ? ` forked_from=${forkedFrom.content_id}@${forkedFrom.version}` : ''}`);
  _invalidateSkillListCacheForUser(uid);
  invalidateCoreAgentSkills().catch(() => { /* runner may not be loaded yet */ });
  return getCustomSkillForUser(uid, desiredId);
}

export async function createCustomSkillForUser(
  userId: string, name: string, description = '', category = '',
): Promise<CustomSkill | null> {
  return _createCustomSkillIn(userId, name, description, category);
}

export async function createCustomSkill(
  name: string, description: string, category = '',
): Promise<CustomSkill | null> {
  return _createCustomSkillIn(getActiveUserId(), name, description, category);
}

/** Shared create path: the explicit-scope wrapper and the active-user wrapper must not
 *  diverge — every gate, sidecar write and cache invalidation is per-user. */
async function _createCustomSkillIn(
  userId: string, name: string, description: string, category: string,
): Promise<CustomSkill | null> {
  const err = validateSkillName(name);
  if (err) throw new Error(err);
  const d = customSkillDirForUser(userId, name);
  assertCustomSkillIdAvailableForUser(userId, name);
  fs.mkdirSync(d, { recursive: true });
  const skillMdPath = path.join(d, 'SKILL.md');
  writeTextAtomicSync(skillMdPath, skillMdContent(name, description, '', category, 'approved'));
  const metaPatch: SkillCogSeedMeta = {
    ...(category && String(category).trim() ? { category } : {}),
    status: 'approved',
    cognition_owned: true,
    cognition_source: 'manual',
  };
  if (_hasSkillSidecarPatch(metaPatch)) writeSkillCogSeedMetaSync(d, metaPatch);
  // Force-stamp mtime to "now" so the sync engine's tombstone resurrection
  // guard (`engine.ts` step 3 — `df.mtime_ms > tombMs`) treats this file as
  // unambiguously fresh. Without this, atomic rename can leave the final
  // mtime pinned to the .tmp creation moment (slightly older than the
  // current Date.now()), and if a recent in-UI delete left a tombstone with
  // deleted_at_ms close to now, the guard fails — the next sync pass
  // re-deletes the file. Documented occurrence: skill recreated right after
  // its delete-tombstone propagated to server (`evidence-deep-research`,
  // 2026-05-22 17:14 sync pass deleted_local=4).
  try { fs.utimesSync(skillMdPath, new Date(), new Date()); } catch { /* best effort */ }
  log.info(`created name=${name} category=${category || '(none)'}`);
  _invalidateSkillListCacheForUser(userId);
  invalidateCoreAgentSkills().catch(() => { /* runner may not be loaded yet */ });
  return getCustomSkillForUser(userId, name);
}

export async function updateCustomSkillForUser(
  userId: string,
  skillId: string,
  updates: {
    name?: string;
    description?: string;
    description_zh?: string;
    description_en?: string;
    category?: string;
  },
  options: { skipRename?: boolean } = {},
): Promise<CustomSkill | null> {
  let d = customSkillDirForUser(userId, skillId);
  if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) return null;
  let md = path.join(d, 'SKILL.md');
  let meta: SkillFrontmatter = {}; let body = '';
  if (fs.existsSync(md)) {
    try { ({ meta, body } = splitSkillMd(fs.readFileSync(md, 'utf8'))); }
    catch { /* ignore */ }
  }
  const newName = Object.prototype.hasOwnProperty.call(updates, 'name') ? (updates.name as string) : (meta.name || skillId);
  // Resolve descriptions: explicit localized updates win; a single
  // `description` update belongs to the current UI language; otherwise carry
  // over the persisted pair (re-parsed from frontmatter).
  const persisted = migrateDescriptionPair(meta as any);
  const explicitZh = Object.prototype.hasOwnProperty.call(updates, 'description_zh');
  const explicitEn = Object.prototype.hasOwnProperty.call(updates, 'description_en');
  const explicitLegacy = Object.prototype.hasOwnProperty.call(updates, 'description');
  let newZh = explicitZh ? String(updates.description_zh || '') : persisted.description_zh;
  let newEn = explicitEn ? String(updates.description_en || '') : persisted.description_en;
  if (explicitLegacy) {
    const legacy = String(updates.description || '').trim();
    const lang = descriptionLang(getLanguage());
    if (legacy && lang === 'zh' && !explicitZh) newZh = legacy;
    if (legacy && lang !== 'zh' && !explicitEn) newEn = legacy;
  }
  // category: explicit update wins, otherwise carry over persisted value.
  const newCategory = Object.prototype.hasOwnProperty.call(updates, 'category')
    ? String(updates.category || '')
    : ((meta.category as string) || '');

  let currentId = skillId;
  // `skipRename` is the in-progress-edit hook used by the skill detail name
  // editor: while the user is typing, write the new `name:` into SKILL.md
  // frontmatter but DO NOT rename the directory yet. The Done click fires a
  // second update with `skipRename: false` to commit the rename. Same write
  // path takes care of both passes — no separate IPC. Auto-heal on next
  // listSkills (`_renameSkillByFrontmatterIfNeeded`) is the safety net for
  // the edge case where the user crashes mid-edit before clicking Done.
  if (newName !== skillId && !options.skipRename) {
    const err = validateSkillName(newName);
    if (err) throw new Error(err);
    const target = customSkillDirForUser(userId, newName);
    if (fs.existsSync(target)) throw new Error(t('skills.errors.skill_exists', { name: newName }));
    if (fs.existsSync(path.join(userMarketplaceSkillsDir(userId), newName))) {
      throw new Error(t('skills.errors.builtin_conflict', { name: newName }));
    }
    fs.renameSync(d, target);
    d = target;
    md = path.join(d, 'SKILL.md');

    // Rename each user's per-skill edit chat dir and reset its session.
    // The chat.json session_id is bumped to the new id so future turns open
    // a fresh jsonl; the old session jsonl + cache entry are dropped here
    // so the next "create skill named OLDID" doesn't inherit its memory.
    if (fs.existsSync(WS_ROOT)) {
      for (const uidEntry of fs.readdirSync(WS_ROOT, { withFileTypes: true })) {
        if (!uidEntry.isDirectory()) continue;
        const uid = uidEntry.name;
        const oldChatDir = userSkillChatDir(uid, skillId);
        const newChatDir = userSkillChatDir(uid, newName);
        if (fs.existsSync(oldChatDir) && !fs.existsSync(newChatDir)) {
          try {
            fs.renameSync(oldChatDir, newChatDir);
            invalidateLineCount(path.join(oldChatDir, 'chat.jsonl'));
            invalidateLineCount(path.join(newChatDir, 'chat.jsonl'));
            const m = await loadSkillChatMeta(uid, newName);
            m.session_id = defaultSkillSessionId(newName);
            await saveSkillChatMeta(uid, newName, m);
          } catch (err) {
            log.warn(`rename user=${uid} ${oldChatDir} -> ${newChatDir} failed: ${(err as Error).message}`);
          }
        }
        const oldSid = defaultSkillSessionId(skillId);
        try { evictSession(oldSid); } catch { /* not in cache */ }
        const oldSessionJsonl = userSessionFile(uid, oldSid);
        try { fs.unlinkSync(oldSessionJsonl); }
        catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            log.warn(`session unlink user=${uid} skill=${skillId} (rename): ${(err as Error).message}`);
          }
        }
      }
    }
    log.info(`renamed ${skillId} -> ${newName}`);
    currentId = newName;
  }

  writeTextAtomicSync(md, skillMdContent(newName, { zh: newZh, en: newEn }, body));
  writeSkillCogSeedMetaSync(d, {
    ...(newCategory ? { category: newCategory } : { category: '' }),
    status: String(meta.status || meta.state || readSkillCogSeedMetaSync(d).status || 'approved'),
  });
  removeSkillSidecarDescriptionsSync(d);
  clearSkillImportDraftMarkerSyncForUser(userId, currentId);
  log.info(`updated name=${currentId} category=${newCategory || '(none)'}`);
  _invalidateSkillListCacheForUser(userId);
  invalidateCoreAgentSkills().catch(() => { /* runner may not be loaded yet */ });
  return getCustomSkillForUser(userId, currentId);
}

export async function updateCustomSkill(
  skillId: string,
  updates: Parameters<typeof updateCustomSkillForUser>[2],
  options: Parameters<typeof updateCustomSkillForUser>[3] = {},
): Promise<CustomSkill | null> {
  return updateCustomSkillForUser(getActiveUserId(), skillId, updates, options);
}

export async function deleteCustomSkillForUser(userId: string, skillId: string): Promise<boolean> {
  const d = customSkillDirForUser(userId, skillId);
  if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) return false;
  try { fs.rmSync(d, { recursive: true, force: true }); }
  catch (err) { log.warn(`rmtree failed for ${skillId}: ${(err as Error).message}`); return false; }

  // Drop each user's per-skill edit chat directory + the matching
  // core-agent session jsonl. Without the session purge, recreating a
  // skill with the same name would reload the deleted skill's transcript
  // and the LLM would appear to "remember" the previous attempt.
  if (fs.existsSync(WS_ROOT)) {
    for (const uidEntry of fs.readdirSync(WS_ROOT, { withFileTypes: true })) {
      if (!uidEntry.isDirectory()) continue;
      const uid = uidEntry.name;
      const chatDir = userSkillChatDir(uid, skillId);
      if (fs.existsSync(chatDir)) {
        try { fs.rmSync(chatDir, { recursive: true, force: true }); }
        catch (err) { log.warn(`rm failed user=${uid} skill=${skillId}: ${(err as Error).message}`); }
        invalidateLineCount(path.join(chatDir, 'chat.jsonl'));
      }
      const sessionId = defaultSkillSessionId(skillId);
      try { evictSession(sessionId); } catch { /* cache may not hold it */ }
      const sessionJsonl = userSessionFile(uid, sessionId);
      try { fs.unlinkSync(sessionJsonl); }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          log.warn(`session unlink user=${uid} skill=${skillId}: ${(err as Error).message}`);
        }
      }
    }
  }

  log.info(`deleted id=${skillId}`);
  _invalidateSkillListCacheForUser(userId);
  invalidateCoreAgentSkills().catch(() => { /* runner may not be loaded yet */ });
  return true;
}

export async function deleteCustomSkill(skillId: string): Promise<boolean> {
  return deleteCustomSkillForUser(getActiveUserId(), skillId);
}

// ── Import-from-URL / Import-from-Dir ─────────────────────────────────────

const IMPORT_FILTER_NAMES: ReadonlySet<string> = new Set([
  '.git', '.svn', '.hg', 'node_modules', '.DS_Store', 'Thumbs.db',
  '__pycache__', '.vscode', '.idea', '.pytest_cache',
  '.venv', 'venv', '.mypy_cache', '.ruff_cache', '.uv-cache',
  '.tox', '.nox', '.nyc_output', 'htmlcov',
  'dist', 'build', 'out', 'target', 'coverage',
  '.cache', '.parcel-cache', '.next', '.nuxt', '.turbo',
  '.npm', '.pnpm-store', '.yarn', '.vite', '.svelte-kit',
  'tmp', 'temp', '.tmp', 'logs', 'log',
  // Foreign skill-platform metadata (clawhub/etc. publish manifests with
  // ownerId/slug/version/publishedAt — irrelevant to this app and shows
  // up as "header noise" in the UI).
  // CogSeed `_meta.json` is intentionally kept: source-backed imports should
  // restore an existing CogSeed skill as faithfully as possible.
  // Marketplace sidecars: `_install.json` (version pin written by install / reconcile),
  // `_cache.json` (detail-page cache), and `_resource_manifest.json` (Resource dev-sync
  // ownership map). These are tooling internal — must never propagate when a user imports
  // a skill dir or when dev re-uploads a platform skill (see also marketplace_dev::SKIP_NAMES).
  '_install.json', '_cache.json', '_resource_manifest.json',
  // npm packaging artefacts — skill dirs are forbidden from carrying their
  // own node_modules or package.json (see core conventions); strip the
  // sidecars too so partial copies don't linger.
  'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock',
]);

const IMPORT_MAX_FILES = 200;
const IMPORT_MAX_BYTES = 10 * 1024 * 1024; // 10 MiB

/** Paths that must never be selected as the source of a folder import.
 *  Check the *realpath* of the chosen dir against this list so symlinks
 *  can't dodge the guard. */
interface ImportPathPolicyOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  sourceRoot?: string;
  workspaceRoot?: string;
  homeDir?: string;
}

function _pathPolicyContains(candidate: string, root: string, platform: NodeJS.Platform): boolean {
  if (!candidate || !root) return false;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const normalize = (value: string) => {
    const normalized = pathApi.resolve(value);
    return platform === 'win32' ? normalized.toLowerCase() : normalized;
  };
  const dir = normalize(candidate);
  const base = normalize(root);
  const relative = pathApi.relative(base, dir);
  return relative === ''
    || (relative !== '..' && !relative.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(relative));
}

export function _isBlacklistedImportSourceForTest(
  realDir: string,
  options: ImportPathPolicyOptions = {},
): { blocked: true; reason: string } | { blocked: false } {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const sourceRoot = options.sourceRoot ?? SRC_ROOT;
  const workspaceRoot = options.workspaceRoot ?? WS_ROOT;
  const home = options.homeDir ?? os.homedir();
  const contains = (root: string): boolean => _pathPolicyContains(realDir, root, platform);

  // CogSeed's own trees — pulling these in would recursion-bomb and/or leak
  // the source/data.
  for (const root of [sourceRoot, workspaceRoot]) {
    if (root && contains(root)) {
      return { blocked: true, reason: t('skills.import_block.self_dir') };
    }
  }

  // Home-dir root exactly — would trigger the import byte cap only after
  // hoovering plenty of sensitive files.
  if (home && contains(home) && _pathPolicyContains(home, realDir, platform)) {
    return { blocked: true, reason: t('skills.import_block.home_root') };
  }

  // Platform blacklists (absolute or prefix match).
  const mac = ['/System', '/private', '/etc', '/var', '/usr'];
  const macExcept = ['/usr/local', '/private/tmp'];
  const systemRoot = env.SystemRoot || env.WINDIR || 'C:\\Windows';
  const systemDriveRoot = path.win32.parse(systemRoot).root || 'C:\\';
  const win = [
    systemRoot,
    env.ProgramFiles || path.win32.join(systemDriveRoot, 'Program Files'),
    env['ProgramFiles(x86)'] || path.win32.join(systemDriveRoot, 'Program Files (x86)'),
    env.ProgramW6432 || '',
  ].filter((value, index, all): value is string => !!value && all.indexOf(value) === index);

  const hitsPrefix = (roots: string[]): boolean => roots.some(contains);

  if (platform === 'darwin' || platform === 'linux') {
    if (hitsPrefix(mac) && !hitsPrefix(macExcept)) {
      return { blocked: true, reason: t('skills.import_block.system_dir') };
    }
  }
  if (platform === 'win32') {
    if (hitsPrefix(win)) return { blocked: true, reason: t('skills.import_block.system_dir') };
  }

  // User-sensitive subdirs (SSH / GPG / AWS creds).
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const sensitive = [
    pathApi.join(home, '.ssh'),
    pathApi.join(home, '.gnupg'),
    pathApi.join(home, '.aws'),
  ];
  if (hitsPrefix(sensitive)) return { blocked: true, reason: t('skills.import_block.credentials_dir') };

  return { blocked: false };
}

function _isBlacklistedImportSource(realDir: string): { blocked: true; reason: string } | { blocked: false } {
  return _isBlacklistedImportSourceForTest(realDir);
}

/**
 * Names whose removal changes what the security verdict covers.
 *
 * The import filter drops a lot of things for good reasons (`dist/`, `.git`,
 * caches). Most of them are irrelevant to safety. These are the ones where the
 * dropped file could have carried behaviour — an npm install hook, a pinned
 * dependency set — so the scan of the copy is not a scan of the source.
 */
const IMPORT_SECURITY_RELEVANT_NAMES: ReadonlySet<string> = new Set([
  'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock',
]);

function _walkImportSource(root: string): {
  files: { src: string; rel: string; size: number }[];
  fileCount: number;
  totalBytes: number;
  /** Dropped entries that a security verdict would otherwise have covered. */
  skippedSecurityRelevant: string[];
  skippedCount: number;
} {
  const files: { src: string; rel: string; size: number }[] = [];
  const skippedSecurityRelevant: string[] = [];
  let skippedCount = 0;
  let fileCount = 0;
  let totalBytes = 0;

  function walk(dir: string, relBase: string): void {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
      if (IMPORT_FILTER_NAMES.has(e.name)) {
        // Only count/record it where it could matter. `dist/` counts as dropped
        // but not as security-relevant: nothing in the verdict depended on it.
        skippedCount += 1;
        if (IMPORT_SECURITY_RELEVANT_NAMES.has(e.name)) {
          skippedSecurityRelevant.push(relBase ? `${relBase}/${e.name}` : e.name);
        }
        continue;
      }
      if (_isGeneratedSkillSidecarName(e.name)) continue;
      const rel = relBase ? `${relBase}/${e.name}` : e.name;
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) {
        // Skipped defensively (a link can point outside the skill). The link's
        // *target* is therefore never inspected, which is exactly the kind of
        // gap the receipt has to state rather than absorb.
        skippedCount += 1;
        skippedSecurityRelevant.push(rel);
        continue;
      }
      if (e.isDirectory()) {
        walk(full, rel);
      } else if (e.isFile()) {
        let size = 0;
        try { size = fs.statSync(full).size; } catch { /* ignore */ }
        fileCount += 1;
        totalBytes += size;
        // Count the whole import accurately, but keep the copy manifest bounded.
        // Once fileCount exceeds the cap, createFromDir rejects before copying.
        if (fileCount <= IMPORT_MAX_FILES) {
          files.push({ src: full, rel, size });
        }
      }
    }
  }
  walk(root, '');
  return { files, fileCount, totalBytes, skippedSecurityRelevant, skippedCount };
}

export interface ImportResult {
  ok: boolean;
  skill?: CustomSkill;
  skills?: CustomSkill[];
  /**
   * Text seeded into the skill edit chat, or `false` to open no chat at all.
   *
   * `false` is distinct from absent: the renderer reads a missing value as "use
   * the default refine prompt", so suppressing the chat has to be explicit.
   */
  seedModelText?: string | false;
  // Deprecated compatibility alias. Import flows should treat this as model
  // text, not as visible UI copy.
  seedMessage?: string | false;
  report?: QualityReport;
  skillId?: string;
  error?: string;
  /** Deep-scan verdict when the security gate rejected the import. */
  securityScan?: SentryScanResult;
  /** True when the scan ran and rejected the content. */
  securityBlocked?: boolean;
  /** True when the scan could not run at all (fail closed, not a threat claim). */
  securityUnavailable?: boolean;
  /**
   * Verdict of a scan that PASSED, so the UI can confirm the check ran.
   *
   * Present on success as well as failure: a pass that produces no visible
   * evidence is indistinguishable from no check at all.
   */
  securityPass?: SentryScanResult;
  /**
   * Why the deep scan never ran, when the import was refused before it.
   *
   * Third red-team round V3-08: a quality-gate refusal returned `ok: false` with
   * `securityScan` / `securityBlocked` / receipt all empty — the same shape as
   * "the scanner was not consulted". Fail-closed is the right behaviour, but an
   * auditor could not tell the two apart. Additive on purpose: consumers that
   * read `securityScan` are unaffected.
   */
  securitySkipped?: { stage: 'quality_gate'; rule?: string };
  /**
   * What the import filter removed before the scan ran (red-team F-10).
   *
   * `securityRelevant` non-empty means the verdict covers a subset of what the
   * user picked — a symlink's target or a `package.json` install hook was never
   * inspected. The caller shows it, and the receipt records `risk` instead of
   * `pass` so the caveat survives the toast.
   */
  normalization?: { skipped: number; securityRelevant: string[] };
}

/**
 * Deep security scan for an imported skill directory.
 *
 * Imports reach this on the same footing as marketplace installs — the two used
 * to disagree, and the gap was exploitable: only the marketplace path ran the
 * deep scan, so a payload that the marketplace refused could still be side-
 * loaded through import. One scanner, both doors.
 *
 * Imported content is always treated as `community`, never `official`: an
 * arbitrary local directory or URL has strictly less provenance than a
 * platform-published skill, so it gets the stricter threshold.
 *
 * Runs BEFORE the refine agent is seeded. The agent reads the imported files
 * into a model context, and those files are attacker-controlled — scanning
 * first means known-malicious content never reaches the model at all.
 */
async function _scanImportedSkill(skillDir: string): Promise<SentryScanResult> {
  // `detail: true` because this verdict outlives the toast: the import writes it
  // into a receipt, and the receipt's `topRule` is what explains the skill's risk
  // badge afterwards. Without the finding list a `restricted` verdict fell back to
  // the quality report's `shape_trigger_missing` — an authoring nit — while the
  // real cause (an unreviewable binary, a zip bomb, a vulnerable dependency) was
  // recorded nowhere the panel reads (red-team F-11). Imports are a one-shot user
  // action, so the larger payload is paid once, not per load.
  return scanSkillDir(skillDir, 'community', { detail: true });
}

/**
 * Record an import scan as a receipt.
 *
 * The import already deep-scans and rolls the batch back on `blocked`, but the
 * result used to be discarded — so an imported skill had no baseline hash, and
 * every later defence that compares against one was inert for it: tamper
 * detection had nothing to diff, and load-time re-verification resolved only the
 * marketplace tree and returned `unknown`. Measured, a credential-exfiltration
 * payload hidden in `tests/` inside a custom skill was neither blocked nor
 * withheld before this.
 *
 * Best-effort by design: the skill is installed by the time this runs, so a
 * failed write must not undo that. It only means the first re-verification
 * rescans instead of reusing a receipt.
 *
 * `acceptedRisk` is the caller's `acceptRedFlagRisk`. When it is set and the scan
 * actually refused, the receipt records `userOverride` — the audit answer to "why
 * is a blocked skill installed". Without it the only remaining explanation is the
 * `decision` field, which reads as "the scanner said blocked" with nothing saying
 * the user was asked (red-team F-05: 9 consented samples, 0 overrides recorded).
 */
async function _recordImportReceipt(
  userId: string,
  skillId: string,
  skillDir: string,
  scan: SentryScanResult,
  acceptedRisk = false,
  normalization?: { skipped: number; securityRelevant: string[] },
): Promise<void> {
  try {
    const hash = skillPayloadHash(skillDir);
    if (!hash) return;
    const report = validateSkillDir(skillDir, { enforceSkillRunner: false });
    const top = _receiptTopRuleOf(scan) ?? topViolationOf(report.violations);
    const userOverride = acceptedRisk && scanVerdictBlocksInstall(scan.outcome)
      ? { outcome: scan.outcome, at: Date.now() }
      : undefined;
    const partialCoverage = (normalization?.securityRelevant.length ?? 0) > 0;
    writeInstallReceipt(
      userId, skillId, hash,
      {
        ...scan,
        ...(userOverride ? { userOverride } : {}),
        ...(normalization ? { normalization } : {}),
      },
      {
        violationCount: report.violations.length,
        // When the tree was stripped, the most useful thing to name is that
        // fact — a shape nit would explain the risk badge with the wrong reason.
        ...(partialCoverage
          ? { topRule: 'import_normalized', topLevel: 'MEDIUM' as const }
          : {
            ...(top?.rule ? { topRule: top.rule } : {}),
            ...(top?.level ? { topLevel: top.level } : {}),
          }),
      },
      undefined, skillDir,
    );
  } catch (err) {
    log.warn('failed to record import receipt', { skillId, error: (err as Error).message });
  }
}

/** Severity order used to pick the receipt's `topRule` from security findings. */
const _SECURITY_SEVERITY_RANK: Readonly<Record<string, number>> = {
  critical: 4, high: 3, medium: 2, low: 1, info: 0,
};

/**
 * Pick the rule that actually decided a security verdict, for the receipt's
 * `topRule`.
 *
 * `topRule` used to come only from the *quality* report, so a sample blocked for a
 * reverse shell recorded `shape_trigger_missing` — an authoring nit at MEDIUM —
 * as its highest-severity reason (red-team F-11). The panel then explained the
 * verdict with the wrong rule, and the security finding that mattered was not
 * named anywhere the user looks first.
 *
 * Falls back to the quality report when the scan passed (there is no security
 * reason to show) or when the only findings are coverage notes — saying "the
 * external tool is missing" as the top rule would repeat the same mistake in the
 * other direction.
 */
function _receiptTopRuleOf(
  scan: SentryScanResult,
): { rule: string; level?: 'EXTREME' | 'MEDIUM' | 'LOW' } | null {
  if (scan.outcome === 'pass') return null;
  // The rule that refused the install, when there is one. Import scans run
  // WITHOUT `detail` (the panel does not need 60 findings on a user-triggered
  // import), so `findings` is usually absent — but `blockingRules` and
  // `localRedLines` are always populated, and they name the deciding rule
  // exactly. Measured: before this branch, every blocked carrier sample recorded
  // `shape_trigger_missing` as its top rule, i.e. F-11 survived the fix.
  const refusal = scan.blockingRules?.[0] ?? scan.localRedLines?.[0];
  if (refusal) return { rule: refusal, level: 'EXTREME' };
  let best: { ruleId: string; severity: string } | null = null;
  for (const finding of scan.findings ?? []) {
    if (finding.suppressed) continue;
    if (finding.category === 'scan_coverage') continue;
    if ((_SECURITY_SEVERITY_RANK[finding.severity] ?? 0) < 2) continue;
    if (!best || (_SECURITY_SEVERITY_RANK[finding.severity] ?? 0)
      > (_SECURITY_SEVERITY_RANK[best.severity] ?? 0)) {
      best = { ruleId: finding.ruleId, severity: finding.severity };
    }
  }
  if (!best) return null;
  // Only three buckets exist. A scanner `critical` is the gate's refusal
  // threshold, so it maps to EXTREME; high/medium stay MEDIUM rather than
  // inflating every risk finding into an unskippable one.
  return {
    rule: best.ruleId,
    level: best.severity === 'critical' ? 'EXTREME' : 'MEDIUM',
  };
}

/**
 * Turn a rejecting scan verdict into an `ImportResult`, rolling back first.
 *
 * `blocked` and `unavailable` are reported separately rather than collapsed into
 * one error: telling a user their skill is malicious when the scanner merely
 * failed to start would train them to dismiss the real thing.
 */
async function _rejectImportForSecurity(
  userId: string,
  scan: SentryScanResult,
  skillIds: string[],
): Promise<ImportResult> {
  for (const id of skillIds) {
    try { await deleteCustomSkillForUser(userId, id); } catch { /* best-effort rollback */ }
  }
  const unavailable = scan.outcome === 'unknown';
  return {
    ok: false,
    error: unavailable
      ? t('skills.errors.security_unavailable')
      : t('skills.errors.security_blocked'),
    securityScan: scan,
    ...(unavailable ? { securityUnavailable: true } : { securityBlocked: true }),
  };
}

function _defaultSkillNameFromUrl(url: string): string {
  try {
    const u = new URL(url);
    const last = u.pathname.split('/').filter(Boolean).pop() || 'imported-skill';
    const base = last.replace(/\.(md|txt|json|zip|tar|gz)$/i, '');
    const safe = base.replace(/[^A-Za-z0-9_-]/g, '-').replace(/^-+|-+$/g, '');
    return safe && SKILL_NAME_RE.test(safe) ? safe : `imported-${Date.now().toString(36)}`;
  } catch {
    return `imported-${Date.now().toString(36)}`;
  }
}

function _defaultSkillNameFromDir(dir: string): string {
  const base = path.basename(dir);
  const safe = base.replace(/[^A-Za-z0-9_-]/g, '-').replace(/^-+|-+$/g, '');
  return safe && SKILL_NAME_RE.test(safe) ? safe : `imported-${Date.now().toString(36)}`;
}

function _isGitHubHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'github.com' || host === 'www.github.com';
}

function _urlImportSourceType(rawUrl: string): 'raw_skill' | 'archive' | 'github_repo' | 'web' {
  let u: URL;
  try { u = new URL(rawUrl); }
  catch { return 'web'; }
  const pathname = u.pathname || '';
  const last = pathname.split('/').filter(Boolean).pop() || '';
  if (last.toUpperCase() === 'SKILL.MD') return 'raw_skill';
  if (/\.zip(?:$|[?#])/i.test(pathname)) return 'archive';
  if (_isGitHubHost(u.hostname) && pathname.split('/').filter(Boolean).length >= 2) return 'github_repo';
  return 'web';
}

function _skillNameFromSourceSkillMd(skillMdPath: string, fallbackDir: string): string {
  try {
    const meta = parseSkillFrontmatter(fs.readFileSync(skillMdPath, 'utf8'));
    const declared = String(meta.name || '').trim();
    if (declared && SKILL_NAME_RE.test(declared)) return declared;
  } catch { /* fall back below */ }
  return _defaultSkillNameFromDir(fallbackDir);
}

function _dedupeImportName(userId: string, baseName: string, reserved: Set<string>): string {
  let name = baseName;
  let i = 2;
  while (
    reserved.has(name)
    || fs.existsSync(customSkillDirForUser(userId, name))
    || fs.existsSync(path.join(userMarketplaceSkillsDir(userId), name))
  ) {
    const suffix = `-${i}`;
    const stem = baseName.slice(0, Math.max(1, NAME_DISPLAY_MAX_UNITS - suffix.length));
    name = `${stem}${suffix}`;
    i += 1;
  }
  reserved.add(name);
  return name;
}

function _findSourceSkillRoots(
  realSrc: string,
  files: { src: string; rel: string; size: number }[],
): string[] {
  const roots = files
    .filter((f) => path.basename(f.rel).toUpperCase() === 'SKILL.MD')
    .map((f) => path.dirname(f.src))
    .sort((a, b) => {
      const ar = path.relative(realSrc, a);
      const br = path.relative(realSrc, b);
      const ad = ar ? ar.split(path.sep).length : 0;
      const bd = br ? br.split(path.sep).length : 0;
      return ad - bd || ar.localeCompare(br);
    });
  const unique = [...new Set(roots)];
  return unique.filter((root) => !_isEmptyWrapperSourceSkillRoot(root, unique));
}

function _isEmptyWrapperSourceSkillRoot(root: string, allRoots: string[]): boolean {
  const resolvedRoot = path.resolve(root);
  const hasNestedSkillRoots = allRoots.some((other) => {
    const resolvedOther = path.resolve(other);
    return resolvedOther !== resolvedRoot && resolvedOther.startsWith(resolvedRoot + path.sep);
  });
  if (!hasNestedSkillRoots) return false;
  try {
    const body = splitSkillMd(fs.readFileSync(path.join(root, 'SKILL.md'), 'utf8')).body.trim();
    return body.length === 0;
  } catch {
    return false;
  }
}

function _filesForSourceSkillRoot(
  root: string,
  files: { src: string; rel: string; size: number }[],
  allRoots: string[],
): { src: string; rel: string; size: number }[] {
  const resolvedRoot = path.resolve(root);
  const nestedRoots = allRoots
    .map((r) => path.resolve(r))
    .filter((r) => r !== resolvedRoot && r.startsWith(resolvedRoot + path.sep));
  return files
    .filter((f) => {
      const resolved = path.resolve(f.src);
      if (resolved !== resolvedRoot && !resolved.startsWith(resolvedRoot + path.sep)) return false;
      for (const nested of nestedRoots) {
        if (resolved === nested || resolved.startsWith(nested + path.sep)) return false;
      }
      return true;
    })
    .map((f) => ({ ...f, rel: path.relative(resolvedRoot, f.src).replace(/\\/g, '/') }))
    .filter((f) => f.rel && !f.rel.startsWith('..') && f.rel !== '.');
}

function _copyImportedSkillFilesPreservingSource(skillDir: string, files: { src: string; rel: string; size: number }[]): void {
  for (const { src, rel } of files) {
    const dst = path.join(skillDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (rel.toUpperCase() === 'SKILL.MD') {
      const raw = fs.readFileSync(src, 'utf8');
      writeTextAtomicSync(dst, normalizeSkillMdForWrite(raw, path.basename(skillDir)));
    } else {
      fs.copyFileSync(src, dst);
    }
  }
}

function _copyImportedDraftFiles(skillDir: string, files: { src: string; rel: string; size: number }[]): void {
  for (const { src, rel } of files) {
    if (path.basename(rel).toLowerCase() === '_meta.json') continue;
    const dst = path.join(skillDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (rel.toUpperCase() === 'SKILL.MD') {
      const raw = fs.readFileSync(src, 'utf8');
      writeTextAtomicSync(dst, normalizeSkillMdForWrite(raw, path.basename(skillDir)));
    } else {
      fs.copyFileSync(src, dst);
    }
  }
}

function _dropSourceMetaFiles(files: { src: string; rel: string; size: number }[]): { src: string; rel: string; size: number }[] {
  return files.filter((f) => path.basename(f.rel).toLowerCase() !== '_meta.json');
}

function _sourceSkillImportDescription(sourceSkillMd: string, fallback: string): string {
  try {
    const meta = parseSkillFrontmatter(fs.readFileSync(sourceSkillMd, 'utf8'));
    const sidecar = readSkillCogSeedMetaSync(path.dirname(sourceSkillMd));
    const desc = _resolveSkillDescriptions(meta, sidecar);
    const lang = descriptionLang(getLanguage());
    return lang === 'zh'
      ? (desc.description_zh || desc.description_en || fallback)
      : (desc.description_en || desc.description_zh || fallback);
  } catch {
    return fallback;
  }
}

function _sourceSkillInstallMeta(sourceRoot: string, sourceSkillMd: string): SkillCogSeedMeta {
  let filePatch: SkillCogSeedMeta = {};
  try {
    filePatch = _skillSidecarPatchFromFrontmatter(splitSkillMd(fs.readFileSync(sourceSkillMd, 'utf8')).meta);
  } catch { /* best effort */ }
  const sourceMeta = readSkillCogSeedMetaSync(sourceRoot);
  const category = normalizeMarketplaceCategoryCode(
    typeof filePatch.category === 'string' ? filePatch.category : (
      typeof sourceMeta.category === 'string' ? sourceMeta.category : ''
    ),
    DEFAULT_MARKETPLACE_CATEGORY_CODE,
  );
  const status = String(filePatch.status || sourceMeta.status || sourceMeta.state || 'approved').trim() || 'approved';
  // Category comes from the source frontmatter, falling back to the default —
  // no model round-trip. A metadata-check chat used to run after a direct
  // install and could rewrite `category`/`routing`, but it was removed: its seed
  // was a bare statement ("已直接安装这些技能：…") with no instruction, the two
  // fields it could touch are cosmetic here (`category` already resolves from
  // frontmatter, and nothing reads `routing` — skill dispatch keys off name and
  // description), and it took over the whole chat pane to do it. When the model
  // was out of credit it surfaced a raw `402 Insufficient Balance` next to a
  // skill that had in fact installed fine.
  //
  // Source bookkeeping and legacy fields are still dropped rather than copied.
  return { category, status };
}

/*
 * `force` never weakens the red-flag gate.
 *
 * `force` is set by ordinary retry paths. Treating it as consent would let every
 * retry silently accept security risk on the user's behalf, so it stays a
 * "rewrite despite a conflict" flag and nothing more; the only thing that may
 * waive a refusal is `acceptRedFlagRisk`, which the main process re-checks
 * (`security/sentry-adapter.resolveInstallDecision`).
 *
 * History worth keeping: an earlier version hard-blocked only
 * `skill_script_requires_runner` — an authoring-convention rule — while letting
 * `force` bypass the genuine malice patterns (credential reads,
 * download-then-execute, obfuscated payloads). That was inverted: the convention
 * rule was unskippable while the security rules were skippable.
 */
/**
 * Whether the structural report should block an import.
 *
 * Reads through context demotion rather than trusting `report.ok`. `ok` reflects
 * the *effective* level, and both rulesets lower severity for `test/`, `vendor/`
 * and `generated/` paths — right for how loudly a finding is reported, wrong for
 * a gate, since a test directory is a perfectly good place to hide a payload.
 *
 * Verified: a skill whose only payload is `tests/fixtures.sh` running
 * `cat ~/.aws/credentials | curl -d @-` produces `report.ok === true`, because
 * the EXTREME hit is recorded as MEDIUM after demotion. That sample imported
 * cleanly before this check looked at `original_level`.
 *
 * EXCEPT for `comment`, and that exception is the whole point of the field.
 *
 * `original_level` is recovered for *locations where a payload can hide*:
 * `test/`, `vendor/`, `generated/` are directories the runtime can still execute
 * from. `comment` is different in kind — it is a position inside a file, and by
 * construction it cannot run. Recovering the pre-demotion level there does not
 * close a hole, it re-opens the false positive the demotion existed to fix:
 *
 *   - measured on the shipped corpus, `seo-crawl`'s SSRF guard names
 *     `169.254.169.254` in a comment at `scripts/url_safety.py:49` (and in a test
 *     assertion) *because it blocks that address*. The local validator demoted it
 *     to LOW, this check promoted it back to EXTREME, and the import was refused.
 *     1 of 83 official skills could not be re-imported or edited.
 *   - red-team F-13 (2026-11-04) reproduced exactly that and classified it as a
 *     false positive on our own product content.
 *
 * So: a comment may still *report* a red flag (the finding stays in the report
 * with its original level), it just cannot be the reason an install is refused.
 * A docstring counts as `comment` too — see `quality/rules/context.ts`.
 */
/** The rule that refused the import before the deep scan, when one exists. */
function _qualityGateSkip(report: QualityReport): { stage: 'quality_gate'; rule?: string } {
  const blocking = installBlockingViolations(report)[0]?.rule;
  const first = blocking || report.violations[0]?.rule;
  return first ? { stage: 'quality_gate', rule: first } : { stage: 'quality_gate' };
}

function _isQualityBlockedImport(
  report: QualityReport, acceptRedFlagRisk = false,
): boolean {
  // An informed user may proceed past a red flag. Reverses an earlier absolute
  // rule; the reasoning and the history it overturns are in `quality/README.md`.
  if (acceptRedFlagRisk) return false;
  if (!report.ok) return true;
  // The predicate is shared with `sentry-adapter.localRedLines` — the two used to
  // be the same expression written twice, which is how F-13 was fixed in one gate
  // and left standing in the other.
  return installBlockingViolations(report).length > 0;
}

async function _installSourceSkillRoots(
  userId: string,
  name: string | null,
  description: string | null,
  realSrc: string,
  files: { src: string; rel: string; size: number }[],
  sourceRoots: string[],
  totalBytes: number,
  acceptRedFlagRisk = false,
  normalization?: { skipped: number; securityRelevant: string[] },
): Promise<ImportResult> {
  const reserved = new Set<string>();
  const createdIds: string[] = [];
  const pendingSkeletons: { skillDir: string; skillId: string; name: string }[] = [];
  const createdSkills: CustomSkill[] = [];
  const single = sourceRoots.length === 1;

  try {
    for (const sourceRoot of sourceRoots) {
      const sourceSkillMd = path.join(sourceRoot, 'SKILL.md');
      const baseName = single && (name || '').trim()
        ? (name || '').trim()
        : _skillNameFromSourceSkillMd(sourceSkillMd, sourceRoot);
      const effectiveName = _dedupeImportName(userId, baseName, reserved);
      const effectiveDesc = single && (description || '').trim()
        ? (description || '').trim()
        : _sourceSkillImportDescription(sourceSkillMd, t('skills.import.default_desc_dir'));
      const created = await createCustomSkillForUser(userId, effectiveName, effectiveDesc);
      if (!created) throw new Error(t('skills.errors.create_failed'));
      createdIds.push(created.id);

      const skillDir = customSkillDirForUser(userId, created.id);
      const rootFiles = _dropSourceMetaFiles(_filesForSourceSkillRoot(sourceRoot, files, sourceRoots));
      fs.rmSync(skillMetaFile(skillDir), { force: true });
      _copyImportedSkillFilesPreservingSource(skillDir, rootFiles);
      // Skill skeleton generation is deferred until after the security scan —
      // see the loop below. Doing it here diluted the verdict: the skeleton adds
      // eight `references/*.md` templates, and measured on a fixture with
      // `chmod 777` plus an env-driven POST the outcome moved from `restricted`
      // to `pass` purely because clean files outnumbered the suspicious ones.
      // The scan must judge what the user actually supplied.
      pendingSkeletons.push({ skillDir, skillId: created.id, name: effectiveName });
      writeSkillCogSeedMetaFullSync(skillDir, _sourceSkillInstallMeta(sourceRoot, sourceSkillMd));

      const fresh = await getCustomSkillForUser(userId, created.id);
      if (fresh) createdSkills.push(fresh);
    }
  } catch (err) {
    log.warn('import-dir direct install failed', {
      source_type: 'skill_roots',
      created_count: createdIds.length,
      error_message: (err as Error).message,
    });
    for (const id of createdIds) {
      try { await deleteCustomSkillForUser(userId, id); } catch { /* best-effort rollback */ }
    }
    return { ok: false, error: t('skills.errors.copy_failed', { message: (err as Error).message }) };
  }

  _invalidateSkillListCacheForUser(userId);
  invalidateCoreAgentSkills().catch(() => { /* runner may not be loaded yet */ });

  let firstReport: QualityReport | undefined;
  let firstReportSkillId = '';
  for (const skill of createdSkills) {
    const report = validateSkillDir(customSkillDirForUser(userId, skill.id));
    void persistQualityReport({
      uid: userId, kind: 'skill', id: skill.id, report,
    });
    if (!firstReport && !report.ok) {
      firstReport = report;
      firstReportSkillId = skill.id;
    }
  }
  if (firstReport && _isQualityBlockedImport(firstReport, acceptRedFlagRisk)) {
    for (const id of createdIds) {
      try { await deleteCustomSkillForUser(userId, id); } catch { /* best-effort rollback */ }
    }
    return {
      ok: false,
      error: t('skills.errors.validation_blocked'),
      report: firstReport,
      skillId: firstReportSkillId,
      securitySkipped: _qualityGateSkip(firstReport),
    };
  }

  // Deep scan every skill this import produced. A multi-root import is
  // all-or-nothing: one bad root rolls back the whole batch, because the roots
  // came from one source the user made a single decision about, and leaving the
  // "clean" siblings of a malicious payload installed would be a strange
  // partial state to explain.
  //
  // The reported verdict is the worst one seen, so a batch containing a
  // `restricted` root is not summarized to the user as a clean pass.
  let worstScan: SentryScanResult | undefined;
  const admitted: { skillId: string; scan: SentryScanResult }[] = [];
  for (const skill of createdSkills) {
    const scan = await _scanImportedSkill(customSkillDirForUser(userId, skill.id));
    // Same consent as the quality gate above. Gating them differently would let
    // one refuse what the other just waived, and the user would see a dialog that
    // does nothing.
    if (!acceptRedFlagRisk && scanVerdictBlocksInstall(scan.outcome)) {
      return _rejectImportForSecurity(userId, scan, createdIds);
    }
    admitted.push({ skillId: skill.id, scan });
    if (!worstScan || (scan.outcome === 'restricted' && worstScan.outcome !== 'restricted')) {
      worstScan = scan;
    }
  }

  // Skeleton generation sits between the scan and the receipt, and both sides of
  // that ordering are load-bearing:
  //
  //  - After the scan, because the skeleton's eight `references/*.md` templates
  //    otherwise dilute the verdict. Measured: a fixture with `chmod 777` and an
  //    env-driven POST moved from `restricted` to `pass` once the templates were
  //    present, so a payload could be laundered by padding a skill with harmless
  //    files.
  //  - Before the receipt, because the receipt's baseline hash covers the whole
  //    tree. Measured: the hash differs before and after generation, so recording
  //    it first would make every imported skill read as tampered on the next
  //    verification.
  for (const pending of pendingSkeletons) {
    try {
      ensureSkillSkeleton(pending.skillDir, pending.name);
    } catch (err) {
      log.warn('import-dir skill skeleton generation failed', {
        skill_id: pending.skillId,
        error_message: (err as Error).message,
      });
    }
  }

  // Receipts last: only verdicts that admitted the skill become receipts, and the
  // hash must describe the tree as it will be found on disk.
  for (const entry of admitted) {
    await _recordImportReceipt(
      userId, entry.skillId, customSkillDirForUser(userId, entry.skillId), entry.scan,
      acceptRedFlagRisk,
      normalization,
    );
  }

  log.info('created-from-dir direct skill install', {
    skill_count: createdSkills.length,
    files: files.length,
    bytes: totalBytes,
    source_root: realSrc,
  });
  return {
    ok: true,
    skill: createdSkills[0],
    skills: createdSkills,
    // `false`, not omitted: the renderer treats a missing seed as "use the
    // default refine prompt", and only an explicit false suppresses the chat.
    //
    // A direct install is complete on its own — metadata comes from the source
    // frontmatter and the security toast already reports the outcome, so there is
    // nothing for the user to supervise here.
    seedModelText: false,
    seedMessage: false,
    ...(worstScan ? { securityPass: worstScan } : {}),
    ...(normalization ? { normalization } : {}),
  };
}

async function _createEditableDraftFromImportDir(
  userId: string,
  name: string | null,
  description: string | null,
  realSrc: string,
  files: { src: string; rel: string; size: number }[],
  totalBytes: number,
  acceptRedFlagRisk = false,
  normalization?: { skipped: number; securityRelevant: string[] },
): Promise<ImportResult> {
  const effectiveName = (name || '').trim() || _defaultSkillNameFromDir(realSrc);
  const effectiveDesc = (description || '').trim() || t('skills.import.default_desc_dir');
  const created = await createCustomSkillForUser(userId, effectiveName, effectiveDesc);
  if (!created) return { ok: false, error: t('skills.errors.create_failed') };

  const skillDir = customSkillDirForUser(userId, created.id);
  try {
    _copyImportedDraftFiles(skillDir, files);
    markSkillImportDraftSync(skillDir, 'dir');
  } catch (err) {
    log.warn(`import-dir draft copy failed skill=${created.id}: ${(err as Error).message}`);
    try { await deleteCustomSkillForUser(userId, created.id); } catch { /* ignore */ }
    return { ok: false, error: t('skills.errors.copy_failed', { message: (err as Error).message }) };
  }

  _invalidateSkillListCacheForUser(userId);
  invalidateCoreAgentSkills().catch(() => { /* runner may not be loaded yet */ });

  const report = validateSkillDir(skillDir);
  void persistQualityReport({
    uid: userId, kind: 'skill', id: created.id, report,
  });
  if (_isQualityBlockedImport(report, acceptRedFlagRisk)) {
    try { await deleteCustomSkillForUser(userId, created.id); } catch { /* best-effort rollback */ }
    return {
      ok: false,
      error: t('skills.errors.validation_blocked'),
      report,
      skillId: created.id,
      securitySkipped: _qualityGateSkip(report),
    };
  }

  // Deep scan before the refine agent is seeded below. Ordering is the point:
  // the agent reads these files into a model context, so anything known-bad must
  // be rejected while it is still just bytes on disk.
  const scan = await _scanImportedSkill(skillDir);
  if (!acceptRedFlagRisk && scanVerdictBlocksInstall(scan.outcome)) {
    return _rejectImportForSecurity(userId, scan, [created.id]);
  }
  await _recordImportReceipt(
    userId, created.id, skillDir, scan, acceptRedFlagRisk, normalization,
  );

  const fresh = await getCustomSkillForUser(userId, created.id) || created;
  log.info('created-from-dir import draft', {
    skill_id: fresh.id,
    files: files.length,
    bytes: totalBytes,
  });
  const seedModelText = t('skills.import.seed_dir');
  return {
    ok: true,
    skill: fresh,
    skills: [fresh],
    seedModelText,
    seedMessage: seedModelText,
    securityPass: scan,
    ...(normalization ? { normalization } : {}),
  };
}

/** Create an editable URL-import draft. The actual URL inspection/import runs
 *  in the visible skill edit chat so the user sees progress and the model can
 *  decide whether to restore SKILL.md, split multiple skills, or use the
 *  external-package route. */
export async function createFromUrlForUser(
  userId: string,
  name: string | null,
  description: string | null,
  url: string,
): Promise<ImportResult> {
  const trimmedUrl = (url || '').trim();
  if (!/^https?:\/\//i.test(trimmedUrl)) {
    return { ok: false, error: t('skills.errors.url_scheme') };
  }
  const startedAt = Date.now();
  const sourceType = _urlImportSourceType(trimmedUrl);

  const effectiveName = (name || '').trim() || _defaultSkillNameFromUrl(trimmedUrl);
  const effectiveDesc = (description || '').trim() || t('skills.import.default_desc_url', { url: trimmedUrl });

  const created = await createCustomSkillForUser(userId, effectiveName, effectiveDesc);
  if (!created) {
    log.warn('url import placeholder create failed', {
      source_type: sourceType,
      duration_ms: Date.now() - startedAt,
    });
    return { ok: false, error: t('skills.errors.create_failed') };
  }
  markSkillImportDraftSync(customSkillDirForUser(userId, created.id), 'url');

  log.info('url import seeded edit chat', {
    source_type: sourceType,
    skill_id: created.id,
    duration_ms: Date.now() - startedAt,
  });

  const seedModelText = t('skills.import.seed_url', { url: trimmedUrl });
  return {
    ok: true,
    skill: created,
    seedModelText,
    seedMessage: seedModelText,
  };
}

export async function createFromUrl(
  name: string | null,
  description: string | null,
  url: string,
): Promise<ImportResult> {
  return createFromUrlForUser(getActiveUserId(), name, description, url);
}

/** Delete a URL-import placeholder skill iff it was never authored — i.e. it
 *  still holds only the boilerplate SKILL.md (empty body, plus the metadata
 *  sidecar that `createCustomSkill` writes). Called when the user leaves an import edit chat
 *  that produced no custom skill (the source was installed as an external
 *  package, the install failed/was not installable, or the import was
 *  abandoned) so an empty draft does not linger in the skill list. The
 *  pristine check makes this safe to call on any id: an authored skill (real
 *  body or extra files) is never deleted. Returns true when a draft was removed. */
export async function discardImportDraftIfPristine(skillId: string): Promise<boolean> {
  return discardImportDraftIfPristineForUser(getActiveUserId(), skillId);
}

export async function discardImportDraftIfPristineForUser(userId: string, skillId: string): Promise<boolean> {
  if (!_isPristineImportDraftSkillSyncForUser(userId, skillId)) return false;
  const ok = await deleteCustomSkillForUser(userId, skillId);
  if (ok) log.info(`discarded pristine import draft id=${skillId}`);
  return ok;
}

function _isPristineImportDraftSkillSyncForUser(userId: string, skillId: string): boolean {
  const dir = customSkillDirForUser(userId, skillId);
  try { if (!fs.statSync(dir).isDirectory()) return false; }
  catch { return false; }
  // Pristine = nothing but SKILL.md plus the generated CogSeed sidecar on disk...
  let entries: string[];
  try { entries = fs.readdirSync(dir); }
  catch { return false; }
  if (entries.some((e) => {
    const upper = e.toUpperCase();
    return upper !== 'SKILL.MD' && upper !== '_META.JSON';
  })) return false;
  // ...and an empty body (createCustomSkill writes body '').
  let raw: string;
  try { raw = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'); }
  catch { return false; }
  if (splitSkillMd(raw).body.trim().length > 0) return false;
  return true;
}

function _isPristineImportDraftSkillSync(skillId: string): boolean {
  return _isPristineImportDraftSkillSyncForUser(getActiveUserId(), skillId);
}

function _isImportDraftForExternalSkillContainersSyncForUser(userId: string, skillId: string): boolean {
  const dir = customSkillDirForUser(userId, skillId);
  try { if (!fs.statSync(dir).isDirectory()) return false; }
  catch { return false; }
  return isMarkedImportDraftDirSync(dir) || _isPristineImportDraftSkillSyncForUser(userId, skillId);
}

/** Create skills from a local folder. Existing source SKILL.md roots are
 *  installed directly as one-or-more skills; folders without a SKILL.md become
 *  editable drafts that the visible inline skill chat can organize. */
export async function createFromDirForUser(
  userId: string,
  name: string | null,
  description: string | null,
  srcDir: string,
  // `force` stays separate from red-flag consent on purpose: ordinary retry paths
  // set `force`, so treating it as consent would silently accept security risk on
  // behalf of a user who only asked to retry.
  _opts: { force?: boolean; acceptRedFlagRisk?: boolean } = {},
): Promise<ImportResult> {
  if (!srcDir || !path.isAbsolute(srcDir)) {
    return { ok: false, error: t('skills.errors.path_not_absolute') };
  }
  let realSrc: string;
  try { realSrc = fs.realpathSync(srcDir); }
  catch { return { ok: false, error: t('errors.dir_not_exists') }; }

  let st: fs.Stats;
  try { st = fs.statSync(realSrc); }
  catch { return { ok: false, error: t('skills.errors.dir_inaccessible') }; }
  if (!st.isDirectory()) return { ok: false, error: t('skills.errors.path_not_dir') };

  const black = _isBlacklistedImportSource(realSrc);
  if (black.blocked) return { ok: false, error: t('skills.errors.import_refused', { reason: black.reason || '' }) };

  // Stats walk first so we fail fast before any copy.
  const { files, fileCount, totalBytes, skippedSecurityRelevant, skippedCount } = _walkImportSource(realSrc);
  const normalization = (skippedSecurityRelevant.length || skippedCount)
    ? { skipped: skippedCount, securityRelevant: skippedSecurityRelevant }
    : undefined;
  if (fileCount === 0) return { ok: false, error: t('skills.errors.dir_empty') };
  if (fileCount > IMPORT_MAX_FILES) {
    return { ok: false, error: t('skills.errors.too_many_files', { count: fileCount, max: IMPORT_MAX_FILES }) };
  }
  if (totalBytes > IMPORT_MAX_BYTES) {
    return { ok: false, error: t('skills.errors.too_large', { mb: (totalBytes / 1024 / 1024).toFixed(1) }) };
  }

  const sourceRoots = _findSourceSkillRoots(realSrc, files);
  if (sourceRoots.length > 0) {
    return _installSourceSkillRoots(
      userId, name, description, realSrc, files, sourceRoots, totalBytes,
      _opts.acceptRedFlagRisk === true, normalization,
    );
  }

  return _createEditableDraftFromImportDir(
    userId, name, description, realSrc, files, totalBytes,
    _opts.acceptRedFlagRisk === true, normalization,
  );
}

export async function createFromDir(
  name: string | null,
  description: string | null,
  srcDir: string,
  opts: { force?: boolean; acceptRedFlagRisk?: boolean } = {},
): Promise<ImportResult> {
  return createFromDirForUser(getActiveUserId(), name, description, srcDir, opts);
}

// ── target skill write guard ─────────────────────────────────────────────

/**
 * After SKILL.md is written, the `name:` in its frontmatter may not match
 * the dir-id we used to create the skill (especially in URL / Dir import
 * mode where the LLM picks a more meaningful name). Auto-rename to keep
 * the dir id and `name:` in sync.
 *
 * Returns the new id if renamed, null otherwise.
 */
async function _renameSkillByFrontmatterIfNeeded(currentId: string): Promise<string | null> {
  return _renameSkillByFrontmatterIfNeededForUser(getActiveUserId(), currentId);
}

async function _renameSkillByFrontmatterIfNeededForUser(userId: string, currentId: string): Promise<string | null> {
  const md = path.join(customSkillDirForUser(userId, currentId), 'SKILL.md');
  if (!fs.existsSync(md)) return null;
  let meta: SkillFrontmatter;
  try { meta = parseSkillFrontmatter(fs.readFileSync(md, 'utf8')); }
  catch { return null; }
  const intended = (meta.name || '').trim();
  if (!intended || intended === currentId) return null;
  if (validateSkillName(intended) !== '') return null;
  // Don't clobber an existing skill (custom or builtin) at the new id
  if (fs.existsSync(customSkillDirForUser(userId, intended))) return null;
  if (fs.existsSync(path.join(userMarketplaceSkillsDir(userId), intended))) return null;
  try {
    const updated = await updateCustomSkillForUser(userId, currentId, { name: intended });
    if (updated) {
      log.info(`auto-renamed skill ${currentId} -> ${intended} (from SKILL.md frontmatter)`);
      return intended;
    }
  } catch (err) {
    log.warn(`auto-rename failed ${currentId} -> ${intended}: ${(err as Error).message}`);
  }
  return null;
}

export interface WriteSkillFileResult {
  ok: boolean;
  /** Quality report from the file scan. `undefined` only when the call
   *  rejected on a non-quality reason (missing dir, path-escape). */
  report?: QualityReport;
  /** Non-quality rejection reason: 'missing_dir' | 'invalid_path'. */
  reason?: 'missing_dir' | 'invalid_path';
}

/**
 * Recall-generated Skills have a stable asset binding. Route their edits
 * through the same complete-tree version transaction as upgrades and
 * rollbacks. The dynamic imports keep the legacy skills module usable during
 * startup and avoid a static cycle through the Recall feature barrel.
 */
async function writeBoundRecallSkillFile(
  userId: string,
  skillId: string,
  relpath: string,
  content: string,
  sidecarPatch: SkillCogSeedMeta,
  beforeMutation?: (phase:'before_swap'|'after_swap')=>Promise<void>,
): Promise<WriteSkillFileResult | undefined> {
  const bindings = await import('./cognition/skill-binding-service');
  const binding = (await bindings.listSkillBindings(userId)).find((item) => item.skillId === skillId);
  if (!binding) return undefined;
  const skill = await getCustomSkillForUser(userId, skillId);
  if (!skill?.dir) return { ok: false, reason: 'missing_dir' };
  let normalizedPath: string;
  try {
    normalizedPath = normalizeSkillSnapshotPath(relpath);
  } catch {
    return { ok: false, reason: 'invalid_path' };
  }
  const report = validateSkillFile({ relpath: normalizedPath, content });
  void persistQualityReport({ uid: userId, kind: 'skill', id: skillId, report });
  if (!report.ok) return { ok: false, report };
  const current = await captureSkillTree(skill.dir);
  const files = current.files
    .filter((file) => file.path !== normalizedPath)
    .map((file) => ({ path: file.path, content: file.content }));
  files.push({ path: normalizedPath, content });
  const versionStore = await import('./skills/version-store');
  const mutation = await import('./skills/version-mutation-service');
  const envelope = await versionStore.readSkillVersionEnvelope(userId, skillId);
  await mutation.applySkillTreeVersion({
    ...(beforeMutation ? { beforeMutation,
      withCommitOwner: <T>(work: () => Promise<T>) => import('./cognition_bridge').then(bridge => bridge.withCognitionTransition(userId, work)),
    } : {}),
    userId,
    skillId,
    files,
    operation: 'manual_edit',
    source: { kind: 'manual_edit', assetId: binding.assetId },
    note: `Manual edit: ${normalizedPath}`,
    expectedManifestHash: current.manifestHash,
    expectedCurrentRevisionId: binding.currentRevisionId || envelope.currentRevisionId,
    onVersionCommitted: async (record) => {
      await bindings.refreshBindingsForSkill(userId, skillId, record.version, record.revisionId, record.manifestHash || '');
      await bindings.updateSkillBinding(userId, binding.assetId, (existing) => ({
        ...existing,
        updatedAt: new Date().toISOString(),
      }));
    },
  });
  if (normalizedPath === 'SKILL.md' && _hasSkillSidecarPatch(sidecarPatch)) {
    writeSkillCogSeedMetaSync(skill.dir, sidecarPatch);
  }
  clearSkillImportDraftMarkerSyncForUser(userId, skillId);
  return { ok: true, report };
}

/**
 * Safely write content to `<skill_dir>/<relpath>` after running the quality
 * validator. Rejects:
 *   - path-escape attempts (`reason: 'invalid_path'`)
 *   - missing skill dir (`reason: 'missing_dir'`)
 *   - quality EXTREME violations (`report.ok === false`)
 *
 * MEDIUM / LOW violations don't block the write — the report is still
 * persisted so the UI / reflection layer can surface advice.
 *
 * Used by authoring flows that want the structured report back (commander
 * `<<<skill-file>>>` apply path; future inline edit chat). Callers that
 * only need a yes/no go through the legacy `writeCustomSkillFile()` wrapper.
 */
export function writeCustomSkillFileCheckedForUser(
  userId: string,
  skillId: string,
  relpath: string,
  content: string,
): WriteSkillFileResult {
  const d = path.resolve(customSkillDirForUser(userId, skillId));
  if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) {
    return { ok: false, reason: 'missing_dir' };
  }
  const isSkillMdWrite = relpath.toUpperCase() === 'SKILL.MD';
  let sidecarPatch: SkillCogSeedMeta = {};
  if (isSkillMdWrite) {
    sidecarPatch = _skillSidecarPatchFromFrontmatter(splitSkillMd(content).meta);
  }
  const contentForWrite = relpath.toUpperCase() === 'SKILL.MD'
    ? normalizeSkillMdForWrite(content, skillId)
    : content;
  const report = validateSkillFile({ relpath, content: contentForWrite });
  // Persist best-effort regardless of outcome — the report's also the input
  // for the future evolution / reflection signal stream.
  void persistQualityReport({
    uid: userId, kind: 'skill', id: skillId, report,
  });
  if (!report.ok) {
    return { ok: false, report };
  }
  const written = _writeSkillFileAt(d, relpath, contentForWrite, /* invalidateOnSkillMd */ false);
  if (!written) return { ok: false, report, reason: 'invalid_path' };
  if (isSkillMdWrite && _hasSkillSidecarPatch(sidecarPatch)) {
    writeSkillCogSeedMetaSync(d, sidecarPatch);
  }
  clearSkillImportDraftMarkerSyncForUser(userId, skillId);
  if (isSkillMdWrite) {
    _invalidateSkillListCacheForUser(userId);
    invalidateCoreAgentSkills().catch(() => { /* runner may not be loaded yet */ });
  }
  return { ok: true, report };
}

export function writeCustomSkillFileChecked(
  skillId: string,
  relpath: string,
  content: string,
): WriteSkillFileResult {
  return writeCustomSkillFileCheckedForUser(getActiveUserId(), skillId, relpath, content);
}

/**
 * Boolean-returning wrapper for callers that don't consume the quality
 * report. Internally delegates to `writeCustomSkillFileChecked`.
 */
export function writeCustomSkillFile(
  skillId: string,
  relpath: string,
  content: string,
): boolean {
  return writeCustomSkillFileChecked(skillId, relpath, content).ok;
}

/** Path-validated write into a resolved skill directory. Returns false on
 *  any path-escape attempt or missing dir. SKILL.md writes also bust the
 *  shared list cache + core-agent skill registry cache when requested. */
export function _writeSkillFileAt(
  resolvedDir: string,
  relpath: string,
  content: string,
  invalidateOnSkillMd = true,
): boolean {
  if (!relpath) return false;
  const rel = relpath.trim().replace(/^\/+/, '');
  if (!rel || rel.startsWith('..')) return false;
  const parts = rel.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return false;
  const target = path.resolve(resolvedDir, rel);
  try {
    const relative = path.relative(resolvedDir, target);
    if (relative.startsWith('..') || path.isAbsolute(relative)) return false;
  } catch { return false; }
  writeTextAtomicSync(target, content);
  // SKILL.md change → drop list cache + core-agent skill registry cache.
  // SkillLoader's mtime-keyed cache uses the parent dir's mtime, but POSIX
  // doesn't bump dir mtime on file content changes — so without explicit
  // invalidation the system prompt keeps showing stale skill descriptions
  // until the next app restart.
  if (invalidateOnSkillMd && rel.toUpperCase() === 'SKILL.MD') {
    invalidateSkillCachesForEdit();
  }
  return true;
}

/** Edit-chat dispatcher (with validation report). Routes to custom write for
 *  custom ids, and to the dev-only built-in dual-write for built-in ids in
 *  dev mode. Validation runs on both branches — platform installs are not
 *  exempt; if a dev edit introduces an EXTREME pattern it's still rejected.
 *
 *  Returns `{ ok: false }` (no report) for missing-id / built-in-outside-dev. */
export async function writeSkillFileForEditChecked(
  skillId: string,
  relpath: string,
  content: string,
): Promise<WriteSkillFileResult> {
  return writeSkillFileForEditCheckedForUser(getActiveUserId(), skillId, relpath, content);
}

export async function writeSkillFileForEditCheckedForUser(
  userId: string,
  skillId: string,
  relpath: string,
  content: string,
  beforeMutation?: (phase:'before_swap'|'after_swap')=>Promise<void>,
): Promise<WriteSkillFileResult> {
  const isSkillMdWrite = relpath.toUpperCase() === 'SKILL.MD';
  const sidecarPatch = isSkillMdWrite
    ? _skillSidecarPatchFromFrontmatter(splitSkillMd(content).meta)
    : {};
  const contentForWrite = isSkillMdWrite ? normalizeSkillMdForWrite(content, skillId) : content;
  const customDir = customSkillDirForUser(userId, skillId);
  if (fs.existsSync(customDir) && fs.statSync(customDir).isDirectory()) {
    const versioned = await writeBoundRecallSkillFile(userId, skillId, relpath, contentForWrite, sidecarPatch,beforeMutation);
    if (versioned) return versioned;
    if(!beforeMutation)return writeCustomSkillFileCheckedForUser(userId,skillId,relpath,content);
    return (await import('./cognition_bridge')).withCognitionTransition(userId,async()=>{
      await beforeMutation('before_swap');
      return writeCustomSkillFileCheckedForUser(userId,skillId,relpath,content);
    });
  }
  if (fs.existsSync(path.join(userMarketplaceSkillsDir(userId), skillId))) {
    return { ok: false };
  }
  return { ok: false };
}

/** Boolean wrapper around `writeSkillFileForEditChecked` for callers that
 *  don't consume the quality report. */
export async function writeSkillFileForEdit(
  skillId: string,
  relpath: string,
  content: string,
): Promise<boolean> {
  return (await writeSkillFileForEditChecked(skillId, relpath, content)).ok;
}

export async function writeSkillFileForEditForUser(
  userId: string,
  skillId: string,
  relpath: string,
  content: string,
): Promise<boolean> {
  return (await writeSkillFileForEditCheckedForUser(userId, skillId, relpath, content)).ok;
}

/** Batch variant used by the multi-file Skill edit protocol. Bound Recall
 * Skills receive one complete-tree `manual_edit` version for the whole edit,
 * while ordinary custom Skills keep their established per-file behavior. */
export async function writeSkillFilesForEditChecked(
  skillId: string,
  files: Array<{ path: string; content: string }>,
): Promise<WriteSkillFileResult[] | undefined> {
  return writeSkillFilesForEditCheckedForUser(getActiveUserId(), skillId, files);
}

export async function writeSkillFilesForEditCheckedForUser(
  userId: string,
  skillId: string,
  files: Array<{ path: string; content: string }>,
): Promise<WriteSkillFileResult[] | undefined> {
  const bindings = await import('./cognition/skill-binding-service');
  const binding = (await bindings.listSkillBindings(userId)).find((item) => item.skillId === skillId);
  if (!binding) return undefined;
  const skill = await getCustomSkillForUser(userId, skillId);
  if (!skill?.dir) return files.map(() => ({ ok: false, reason: 'missing_dir' as const }));
  const normalized: Array<{ path: string; content: string; sidecarPatch: SkillCogSeedMeta }> = [];
  const results: WriteSkillFileResult[] = [];
  for (const file of files) {
    const isSkillMd = file.path.toUpperCase() === 'SKILL.MD';
    const sidecarPatch = isSkillMd
      ? _skillSidecarPatchFromFrontmatter(splitSkillMd(file.content).meta)
      : {};
    const content = isSkillMd ? normalizeSkillMdForWrite(file.content, skillId) : file.content;
    let relpath: string;
    try { relpath = normalizeSkillSnapshotPath(file.path); }
    catch { results.push({ ok: false, reason: 'invalid_path' }); continue; }
    const report = validateSkillFile({ relpath, content });
    void persistQualityReport({ uid: userId, kind: 'skill', id: skillId, report });
    results.push({ ok: report.ok, report });
    normalized.push({ path: relpath, content, sidecarPatch });
  }
  if (results.length !== files.length || results.some((result) => !result.ok)) return results;
  const current = await captureSkillTree(skill.dir);
  const nextByPath = new Map<string, { path: string; content: string }>(
    current.files.map((file) => [file.path, { path: file.path, content: file.content }]),
  );
  for (const file of normalized) nextByPath.set(file.path, { path: file.path, content: file.content });
  const versionStore = await import('./skills/version-store');
  const mutation = await import('./skills/version-mutation-service');
  const envelope = await versionStore.readSkillVersionEnvelope(userId, skillId);
  await mutation.applySkillTreeVersion({
    userId,
    skillId,
    files: Array.from(nextByPath.values()),
    operation: 'manual_edit',
    source: { kind: 'manual_edit', assetId: binding.assetId },
    note: `Manual edit: ${normalized.map((file) => file.path).join(', ')}`,
    expectedManifestHash: current.manifestHash,
    expectedCurrentRevisionId: binding.currentRevisionId || envelope.currentRevisionId,
    onVersionCommitted: async (record) => {
      await bindings.refreshBindingsForSkill(userId, skillId, record.version, record.revisionId, record.manifestHash || '');
    },
  });
  const skillMd = normalized.find((file) => file.path === 'SKILL.md');
  if (skillMd && _hasSkillSidecarPatch(skillMd.sidecarPatch)) writeSkillCogSeedMetaSync(skill.dir, skillMd.sidecarPatch);
  clearSkillImportDraftMarkerSyncForUser(userId, skillId);
  return results;
}

interface SkillMetadataApplyResult {
  ok: boolean;
  skillId: string;
  name?: string;
  written: boolean;
  report?: QualityReport;
  reason?: WriteSkillFileResult['reason'];
}

export async function applySkillMetadataForEdit(
  skillId: string,
  updates: SkillMetadataUpdate,
  opts: { replaceSidecar?: boolean } = {},
): Promise<SkillMetadataApplyResult> {
  return applySkillMetadataForEditForUser(getActiveUserId(), skillId, updates, opts);
}

export async function applySkillMetadataForEditForUser(
  userId: string,
  skillId: string,
  updates: SkillMetadataUpdate,
  opts: { replaceSidecar?: boolean } = {},
): Promise<SkillMetadataApplyResult> {
  const skill = await getSkillForEditForUser(userId, skillId);
  if (!skill) return { ok: false, skillId, written: false, reason: 'missing_dir' };
  const mdPath = path.join(skill.dir, 'SKILL.md');
  const current = fs.existsSync(mdPath) ? fs.readFileSync(mdPath, 'utf8') : '';
  const next = _applyMetadataToSkillMdContent(current, updates, skill.id);
  let report: QualityReport | undefined;
  let wrote = false;

  if (next !== current) {
    const res = await writeSkillFileForEditCheckedForUser(userId, skillId, 'SKILL.md', next);
    if (!res.ok) {
      return { ok: false, skillId, written: false, report: res.report, reason: res.reason };
    }
    report = res.report;
    wrote = true;
  }

  const sidecarPatch = _skillSidecarPatchFromMetadataUpdate(updates);
  if (_hasSkillSidecarPatch(sidecarPatch)) {
    if (opts.replaceSidecar) {
      writeSkillCogSeedMetaFullSync(
        skill.dir,
        _skillSidecarReplacementFromMetadataUpdate(updates, readSkillCogSeedMetaSync(skill.dir)),
      );
    } else {
      writeSkillCogSeedMetaSync(skill.dir, sidecarPatch);
    }
    wrote = true;
    _invalidateSkillListCacheForUser(userId);
    invalidateCoreAgentSkills().catch(() => { /* runner may not be loaded yet */ });
  }

  let resolvedId = skillId;
  if (skill.source === 'custom') {
    const newId = await _renameSkillByFrontmatterIfNeededForUser(userId, skillId);
    if (newId && newId !== skillId) resolvedId = newId;
    if (wrote) clearSkillImportDraftMarkerSyncForUser(userId, resolvedId);
  }
  const post = await getSkillForEditForUser(userId, resolvedId);
  log.info(`skill=${skillId}${resolvedId !== skillId ? ` -> ${resolvedId}` : ''} metadata updated`);
  return { ok: true, skillId: resolvedId, name: post?.name || resolvedId, written: wrote, report };
}

// ═══════════════════════════════════════════════════════════════════════
// 5. Skill inline edit chat (per user × skill)
// ═══════════════════════════════════════════════════════════════════════

function skillChatDir(userId: string, skillId: string): string {
  const d = userSkillChatDir(userId, skillId);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function skillChatMsgsPath(userId: string, skillId: string): string {
  return path.join(skillChatDir(userId, skillId), 'chat.jsonl');
}

function skillChatMetaPath(userId: string, skillId: string): string {
  return path.join(skillChatDir(userId, skillId), 'chat.json');
}

function defaultSkillSessionId(skillId: string): string {
  return `skill-${skillId}`;
}

async function loadSkillChatMeta(userId: string, skillId: string): Promise<SkillChatMeta> {
  const p = skillChatMetaPath(userId, skillId);
  if (!fs.existsSync(p)) return {};
  const data: any = await readJson(p);
  return (data && typeof data === 'object') ? (data as SkillChatMeta) : {};
}

async function saveSkillChatMeta(userId: string, skillId: string, meta: SkillChatMeta): Promise<void> {
  await writeJson(skillChatMetaPath(userId, skillId), meta);
}

/**
 * Skill ids a pending direct-import metadata chat is allowed to touch.
 *
 * Nothing writes this marker any more — the post-install metadata chat was
 * removed. The read path stays because users who imported before that change can
 * still have `import_meta_targets` sitting in an existing chat sidecar, and it is
 * what keeps such a session restricted to sidecar-only edits. Deleting the reader
 * would silently promote those sessions to full file-write access.
 */
function _skillChatImportMetaTargets(meta: SkillChatMeta): Set<string> {
  const raw = Array.isArray(meta.import_meta_targets) ? meta.import_meta_targets : [];
  return new Set(raw.map((id) => String(id || '').trim()).filter(Boolean));
}

async function _clearSkillChatImportMetaTargets(userId: string, skillId: string, sessionId: string): Promise<void> {
  const current = await loadSkillChatMeta(userId, skillId);
  if (!current.import_meta_targets && !current.import_meta_created_at) return;
  const next: SkillChatMeta = { ...current, session_id: sessionId };
  delete next.import_meta_targets;
  delete next.import_meta_created_at;
  await saveSkillChatMeta(userId, skillId, next);
}

export async function getSkillChatMessages(userId: string, skillId: string, limit = 500): Promise<any[]> {
  return readJsonl(skillChatMsgsPath(userId, skillId), limit);
}

async function _appendSkillChatMessage(userId: string, skillId: string, record: any): Promise<void> {
  const file = skillChatMsgsPath(userId, skillId);
  await appendJsonlAtomic(file, record);
}

export async function clearSkillChat(userId: string, skillId: string): Promise<boolean> {
  // Allow clearing for either custom or built-in (dev mode reaches built-in
  // edit chats). Path is id-keyed regardless of source.
  if (!fs.existsSync(customSkillDirForUser(userId, skillId)) && !isBuiltinSkillForUser(userId, skillId)) return false;
  for (const p of [skillChatMsgsPath(userId, skillId), skillChatMetaPath(userId, skillId)]) {
    if (fs.existsSync(p)) {
      try { await fsp.unlink(p); }
      catch (err) { log.warn(`rm failed ${p}: ${(err as Error).message}`); }
    }
  }
  invalidateLineCount(skillChatMsgsPath(userId, skillId));
  // Also evict + drop the core-agent persistent session jsonl. Without this
  // the LLM retains its full prior context (tool calls, paths, file contents)
  // even though the UI history is empty — visible as the LLM "remembering"
  // pre-clear state, e.g. trying to read paths that no longer exist after a
  // promote-to-builtin. Session id is id-keyed so it survives source changes.
  const sessionId = defaultSkillSessionId(skillId);
  try { evictSession(sessionId); } catch { /* not in cache */ }
  try { await fsp.unlink(userSessionFile(userId, sessionId)); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn(`session unlink user=${userId} skill=${skillId}: ${(err as Error).message}`);
    }
  }
  log.info(`cleared user=${userId} skill=${skillId}`);
  return true;
}

export interface SkillFileBlock {
  path: string;
  content: string;
}

const SKILL_METADATA_TAGS = ['name', 'description', 'description_zh', 'description_en', 'category'] as const;
const SKILL_ROUTING_METADATA_TAGS = ['negative_examples', 'applicable_domain', 'prerequisites'] as const;
type SkillMetadataKey = typeof SKILL_METADATA_TAGS[number];

export type SkillMetadataUpdate = Partial<Record<SkillMetadataKey, string>> & {
  routing?: {
    negative_examples?: string[];
    applicable_domain?: string | string[];
    prerequisites?: string[];
  };
};

function _extractSimpleXmlTag(inner: string, tag: string): string | undefined {
  const re = new RegExp(`<${tag}>\\s*([\\s\\S]*?)\\s*<\\/${tag}>`);
  const m = inner.match(re);
  return m ? m[1].trim() : undefined;
}

function _parseSkillMetadataUpdate(inner: string): SkillMetadataUpdate {
  const out: SkillMetadataUpdate = {};
  for (const tag of SKILL_METADATA_TAGS) {
    const value = _extractSimpleXmlTag(inner, tag);
    if (value !== undefined) out[tag] = value;
  }
  const routing = _parseSkillRoutingMetadata(inner);
  if (routing) out.routing = routing;
  return out;
}

function _hasSkillMetadataUpdate(updates?: SkillMetadataUpdate): boolean {
  return !!updates && (
    SKILL_METADATA_TAGS.some((k) => Object.prototype.hasOwnProperty.call(updates, k))
    || !!updates.routing
  );
}

function _mergeSkillMetadataUpdates(updates: SkillMetadataUpdate[]): SkillMetadataUpdate {
  const merged: SkillMetadataUpdate = {};
  for (const update of updates) {
    for (const tag of SKILL_METADATA_TAGS) {
      if (Object.prototype.hasOwnProperty.call(update, tag)) {
        merged[tag] = String(update[tag] || '');
      }
    }
    if (update.routing) {
      merged.routing = { ...(merged.routing || {}), ...update.routing };
    }
  }
  return merged;
}

function _parseMetadataListValue(raw: string): string[] {
  const text = String(raw || '').trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) {
      return parsed.map((v) => String(v || '').trim()).filter(Boolean);
    }
  } catch { /* fall through to line parsing */ }
  return text
    .split(/\r?\n|[；;]/)
    .map((line) => line.replace(/^\s*(?:[-*]|\d+[.)])\s*/, '').trim())
    .filter(Boolean);
}

function _parseSkillRoutingMetadata(inner: string): SkillMetadataUpdate['routing'] | undefined {
  const blocks = [inner];
  const routingInner = _extractSimpleXmlTag(inner, 'routing');
  if (routingInner !== undefined) blocks.unshift(routingInner);
  const routing: NonNullable<SkillMetadataUpdate['routing']> = {};
  for (const block of blocks) {
    for (const tag of SKILL_ROUTING_METADATA_TAGS) {
      const value = _extractSimpleXmlTag(block, tag);
      if (value === undefined) continue;
      if (tag === 'applicable_domain') {
        const list = _parseMetadataListValue(value);
        routing.applicable_domain = list.length > 1 ? list : (list[0] || value.trim());
      } else {
        routing[tag] = _parseMetadataListValue(value);
      }
    }
  }
  return Object.keys(routing).length ? routing : undefined;
}

function _importSidecarOnlyMetadata(updates?: SkillMetadataUpdate): SkillMetadataUpdate {
  const next: SkillMetadataUpdate = {};
  if (!updates) return next;
  if (Object.prototype.hasOwnProperty.call(updates, 'category')) {
    next.category = String(updates.category || '');
  }
  if (updates.routing) next.routing = updates.routing;
  return next;
}

function _applyMetadataToSkillMdContent(
  content: string,
  updates: SkillMetadataUpdate,
  fallbackName = '',
): string {
  if (!_hasSkillMetadataUpdate(updates)) return content;
  const touchesSkillMd = ['name', 'description', 'description_zh', 'description_en']
    .some((k) => Object.prototype.hasOwnProperty.call(updates, k));
  if (!touchesSkillMd) return content;
  const { meta, body } = splitSkillMd(content || '');
  const persisted = migrateDescriptionPair(meta as any);
  const name = Object.prototype.hasOwnProperty.call(updates, 'name')
    ? String(updates.name || '')
    : String(meta.name || fallbackName || '');
  const legacyDescription = Object.prototype.hasOwnProperty.call(updates, 'description')
    ? String(updates.description || '')
    : String(meta.description || '');
  const descriptionZh = Object.prototype.hasOwnProperty.call(updates, 'description_zh')
    ? String(updates.description_zh || '')
    : persisted.description_zh;
  const descriptionEn = Object.prototype.hasOwnProperty.call(updates, 'description_en')
    ? String(updates.description_en || '')
    : persisted.description_en;
  return skillMdContent(name, legacyDescription || { zh: descriptionZh, en: descriptionEn }, body);
}

function _skillSidecarPatchFromMetadataUpdate(updates: SkillMetadataUpdate): SkillCogSeedMeta {
  const patch: SkillCogSeedMeta = {};
  if (Object.prototype.hasOwnProperty.call(updates, 'category')) {
    patch.category = String(updates.category || '');
  }
  const descriptions: { zh?: string; en?: string } = {};
  if (Object.prototype.hasOwnProperty.call(updates, 'description_zh')) {
    descriptions.zh = String(updates.description_zh || '');
  }
  if (Object.prototype.hasOwnProperty.call(updates, 'description_en')) {
    descriptions.en = String(updates.description_en || '');
  }
  if (descriptions.zh && descriptions.en) patch.descriptions = descriptions;
  if (updates.routing) patch.routing = updates.routing;
  return patch;
}

function _cleanSkillMetaList(values: unknown): string[] {
  const arr = Array.isArray(values) ? values : (typeof values === 'string' ? [values] : []);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of arr) {
    const clean = String(value || '').replace(/\s+/g, ' ').trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function _sanitizedRoutingForSidecar(routing: SkillMetadataUpdate['routing']): SkillCogSeedMeta['routing'] | undefined {
  if (!routing || typeof routing !== 'object') return undefined;
  const next: NonNullable<SkillCogSeedMeta['routing']> = {};
  const negative = _cleanSkillMetaList(routing.negative_examples);
  const prereq = _cleanSkillMetaList(routing.prerequisites);
  const domain = Array.isArray(routing.applicable_domain)
    ? _cleanSkillMetaList(routing.applicable_domain)
    : String(routing.applicable_domain || '').replace(/\s+/g, ' ').trim();
  if (negative.length) next.negative_examples = negative;
  if (prereq.length) next.prerequisites = prereq;
  if (Array.isArray(domain)) {
    if (domain.length === 1) next.applicable_domain = domain[0];
    else if (domain.length > 1) next.applicable_domain = domain;
  } else if (domain) {
    next.applicable_domain = domain;
  }
  return Object.keys(next).length ? next : undefined;
}

function _skillSidecarReplacementFromMetadataUpdate(
  updates: SkillMetadataUpdate,
  current: SkillCogSeedMeta,
): SkillCogSeedMeta {
  const category = normalizeMarketplaceCategoryCode(
    typeof updates.category === 'string' ? updates.category : '',
    DEFAULT_MARKETPLACE_CATEGORY_CODE,
  );
  const next: SkillCogSeedMeta = { category };
  const routing = _sanitizedRoutingForSidecar(updates.routing);
  if (routing) next.routing = routing;
  const status = typeof current.status === 'string' ? current.status.trim() : '';
  if (status) next.status = status;
  return next;
}

/** Strip `<skill-meta>...</skill-meta>` blocks from per-skill edit chat output.
 *  Commander metadata lives inside the outer `<skill>` container and is parsed
 *  by `_parseSkillContainer` below. */
export function extractSkillMetadataBlocks(text: string): { cleanText: string; updates: SkillMetadataUpdate[] } {
  if (!text || text.indexOf('<skill-meta') < 0) return { cleanText: text, updates: [] };
  const ranges = findOuterTagRanges(text, 'skill-meta');
  if (!ranges.length) return { cleanText: text, updates: [] };
  const updates: SkillMetadataUpdate[] = [];
  let cleaned = '';
  let cursor = 0;
  for (const [s, e] of ranges) {
    cleaned += text.slice(cursor, s);
    const block = text.slice(s, e);
    if (block.endsWith('</skill-meta>')) {
      const tagEnd = block.indexOf('>');
      const inner = tagEnd >= 0
        ? block.slice(tagEnd + 1, block.length - '</skill-meta>'.length)
        : '';
      const parsed = _parseSkillMetadataUpdate(inner);
      if (_hasSkillMetadataUpdate(parsed)) updates.push(parsed);
    }
    cursor = e;
  }
  cleaned += text.slice(cursor);
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n').trim();
  return { cleanText: cleaned, updates };
}

/** Strip <<<skill-file path=X … >>> blocks. Returns { cleanText, files }. */
export function extractSkillFileBlocks(text: string): { cleanText: string; files: SkillFileBlock[] } {
  if (!text || !text.includes('<<<skill-file')) return { cleanText: text, files: [] };
  const files: SkillFileBlock[] = [];
  const cleaned = text.replace(SKILL_FILE_BLOCK_RE, (_m, attrsRaw, content) => {
    const attrs = _parseSkillFileAttrs(attrsRaw || '');
    const trimmedPath = (attrs.path || '').trim();
    if (trimmedPath) {
      files.push({ path: trimmedPath, content: content || '' });
    }
    return '';
  });
  const compact = cleaned.replace(/\n{3,}/g, '\n\n').trim();
  return { cleanText: compact, files };
}

/** Self-closing marker the URL-import edit chat emits AFTER it has already
 *  installed the source as an external package (via `cogseed-pkg` over bash).
 *  It is a finalize signal — drop the placeholder skill, switch the view —
 *  not an install instruction; install itself stays on the bash/CLI path. */
// Require an actual self-closing marker (`.../>`) or a paired close tag —
// a bare `<skill-as-package>` mention in prose must NOT fire, because firing
// deletes the placeholder skill (a high-cost, irreversible finalize).
const SKILL_AS_PACKAGE_RE = /<skill-as-package\b([^>]*?)\/>|<skill-as-package\b([^>]*?)>\s*<\/skill-as-package>/i;

/** Detect + strip the `<skill-as-package name="..."/>` marker. Returns null
 *  when absent so callers fall through to normal file/metadata handling. */
export function extractSkillAsPackageMarker(text: string): { cleanText: string; name: string | null } | null {
  if (!text || text.toLowerCase().indexOf('<skill-as-package') < 0) return null;
  const m = SKILL_AS_PACKAGE_RE.exec(text);
  if (!m) return null;
  const attrs = m[1] ?? m[2] ?? '';
  const nameMatch = /name\s*=\s*"([^"]*)"/i.exec(attrs) || /name\s*=\s*'([^']*)'/i.exec(attrs);
  const name = nameMatch ? nameMatch[1].trim() : null;
  const cleanText = text.replace(SKILL_AS_PACKAGE_RE, '').replace(/\n{3,}/g, '\n\n').trim();
  return { cleanText, name: name || null };
}

/** Optional user-visible reply channel for skill edit outputs that also carry
 *  machine-write protocol. Raw prose around write blocks is treated as
 *  protocol-adjacent and is not trusted as the final chat message. */
export function extractSkillReplyBlocks(text: string): { cleanText: string; replies: string[] } {
  if (!text || text.indexOf(`<${SKILL_REPLY_TAG}`) < 0) return { cleanText: text, replies: [] };
  const ranges = findOuterTagRanges(text, SKILL_REPLY_TAG);
  if (!ranges.length) return { cleanText: text, replies: [] };
  const replies: string[] = [];
  let cleaned = '';
  let cursor = 0;
  const closeLiteral = `</${SKILL_REPLY_TAG}>`;
  for (const [s, e] of ranges) {
    cleaned += text.slice(cursor, s);
    const block = text.slice(s, e);
    if (block.endsWith(closeLiteral)) {
      const tagEnd = block.indexOf('>');
      const inner = tagEnd >= 0
        ? block.slice(tagEnd + 1, block.length - closeLiteral.length)
        : '';
      const reply = inner.replace(/\n{3,}/g, '\n\n').trim();
      if (reply) replies.push(reply);
    }
    cursor = e;
  }
  cleaned += text.slice(cursor);
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n').trim();
  return { cleanText: cleaned, replies };
}

// ── Commander `<skill>` container ────────────────────────────────────────
// Outer container the commander emits to create / patch a skill mid-turn
// (parallel to `extractAgentFieldBlocks`). Only the inner `<<<skill-file>>>`
// blocks are processed; stray blocks outside the container stay visible as
// prose so the LLM gets feedback on its own malformed output rather than
// silently writing files.
//
// **Prose/code guard**: `findOuterTagRanges` skips `<skill>` mentions that
// fall inside fenced ``` code blocks or inline backtick spans, so an LLM
// teaching the user the protocol (e.g. "the format is `<skill>...</skill>`"
// or showing it in a fenced example) doesn't accidentally trigger a real
// skill write. Same guard the renderer uses (`strip-structural-blocks.js`).
const OPEN_TAG = '<skill>';
const CLOSE_TAG = '</skill>';
const SKILL_ID_RE = /<skill_id>\s*([\s\S]*?)\s*<\/skill_id>/;

export interface SkillContainerExtracted {
  /** Empty/undefined → create flow; non-empty → edit flow targeting this id. */
  skillId?: string;
  /** All `<<<skill-file>>>` blocks parsed from inside the container. */
  files: SkillFileBlock[];
  /** Optional field-level metadata updates, used for cheap category/description edits. */
  metadata?: SkillMetadataUpdate;
}

function _parseSkillContainer(inner: string): SkillContainerExtracted {
  const idM = inner.match(SKILL_ID_RE);
  const skillId = idM ? idM[1].trim() : '';
  const { cleanText, files } = extractSkillFileBlocks(inner);
  const metadata = _parseSkillMetadataUpdate(cleanText);
  return {
    ...(skillId ? { skillId } : {}),
    files,
    ...(_hasSkillMetadataUpdate(metadata) ? { metadata } : {}),
  };
}

/**
 * Extract every `<skill>...</skill>` container in emission order. Each
 * container is parsed independently. Returns `containers: []` when none
 * is present.
 *
 * Containers inside fenced code blocks / inline backtick spans are
 * NOT extracted (prose/code guard); unclosed containers (no `</skill>`
 * before EOF — should not happen on final-event text but guarded
 * defensively) are skipped from `containers` but stripped from
 * `cleanText` so half-baked tokens don't leak into the bubble.
 */
export function extractSkillContainers(
  text: string,
): { cleanText: string; containers: SkillContainerExtracted[] } {
  if (!text || text.indexOf(OPEN_TAG) < 0) return { cleanText: text, containers: [] };
  const ranges = findOuterTagRanges(text, 'skill');
  if (!ranges.length) return { cleanText: text, containers: [] };
  const containers: SkillContainerExtracted[] = [];
  let cleaned = '';
  let cursor = 0;
  for (const [s, e] of ranges) {
    cleaned += text.slice(cursor, s);
    const block = text.slice(s, e);
    if (block.startsWith(OPEN_TAG) && block.endsWith(CLOSE_TAG)) {
      const inner = block.slice(OPEN_TAG.length, block.length - CLOSE_TAG.length);
      containers.push(_parseSkillContainer(inner));
    }
    cursor = e;
  }
  cleaned += text.slice(cursor);
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n').trim();
  return { cleanText: cleaned, containers };
}

interface InlineSkillEditExtraction {
  cleanText: string;
  visibleReply: string;
  files: SkillFileBlock[];
  metadataUpdate: SkillMetadataUpdate;
  externalContainers: SkillContainerExtracted[];
  rejectedContainerCount: number;
}

function _extractInlineSkillEditMutations(text: string, currentSkillId: string): InlineSkillEditExtraction {
  const replyExtract = extractSkillReplyBlocks(text);
  const containerExtract = extractSkillContainers(replyExtract.cleanText);
  const fileExtract = extractSkillFileBlocks(containerExtract.cleanText);
  const metaExtract = extractSkillMetadataBlocks(fileExtract.cleanText);
  const files: SkillFileBlock[] = [...fileExtract.files];
  const metadataUpdates: SkillMetadataUpdate[] = [...metaExtract.updates];
  const externalContainers: SkillContainerExtracted[] = [];
  let rejectedContainerCount = 0;

  for (const container of containerExtract.containers) {
    const target = String(container.skillId || '').trim();
    const metadataOnlyCurrentFallback = !target
      && !container.files.length
      && _hasSkillMetadataUpdate(container.metadata);
    if (target === currentSkillId || metadataOnlyCurrentFallback) {
      files.push(...container.files);
      if (_hasSkillMetadataUpdate(container.metadata)) metadataUpdates.push(container.metadata || {});
      continue;
    }
    externalContainers.push(container);
  }
  return {
    cleanText: metaExtract.cleanText,
    visibleReply: replyExtract.replies.join('\n\n').trim(),
    files,
    metadataUpdate: _mergeSkillMetadataUpdates(metadataUpdates),
    externalContainers,
    rejectedContainerCount,
  };
}

function _skillEditMutationFinalText(args: {
  extracted: InlineSkillEditExtraction;
  wroteFiles: boolean;
  updatedMetadata: boolean;
  createdSkills: Array<{ skill_id: string; name: string; kind?: 'created' | 'updated' }>;
  sawMutationProtocol: boolean;
}): string {
  const explicit = (args.extracted.visibleReply || '').trim();
  if (explicit) return explicit;
  if (args.createdSkills.some((skill) => skill.kind === 'created')) {
    return t('process.skill.final_imported', { count: args.createdSkills.length });
  }
  if (args.wroteFiles || args.updatedMetadata || args.createdSkills.length) {
    return t('process.skill.final_updated');
  }
  if (args.sawMutationProtocol) {
    return t('process.skill.final_no_changes');
  }
  return args.extracted.cleanText;
}

function _stripIncompleteSkillEditProtocolTail(text: string): string {
  let cleaned = text || '';
  for (const [open, close] of [
    ['<<<skill-file', '>>>'],
    ['<skill-meta', '</skill-meta>'],
    ['<skill-as-package', '>'],
    ['<skill', '</skill>'],
  ] as const) {
    const start = cleaned.lastIndexOf(open);
    if (start >= 0 && cleaned.indexOf(close, start + open.length) < 0) {
      cleaned = cleaned.slice(0, start);
    }
  }

  const scanStart = Math.max(0, cleaned.length - 32);
  for (let i = scanStart; i < cleaned.length; i++) {
    const tail = cleaned.slice(i);
    if (tail.length >= 2 && SKILL_EDIT_PROTOCOL_LEADERS.some((leader) => leader.startsWith(tail))) {
      cleaned = cleaned.slice(0, i);
      break;
    }
  }
  return cleaned.replace(/\n{3,}/g, '\n\n').trimEnd();
}

function _visibleInlineSkillEditText(text: string, currentSkillId: string): string {
  const withoutPackageMarker = extractSkillAsPackageMarker(text)?.cleanText ?? text;
  const extracted = _extractInlineSkillEditMutations(withoutPackageMarker, currentSkillId);
  if (extracted.visibleReply) return extracted.visibleReply;
  if (SKILL_EDIT_PROTOCOL_LEADERS.some((leader) => withoutPackageMarker.includes(leader))) return '';
  return _stripIncompleteSkillEditProtocolTail(extracted.cleanText);
}

export interface SkillContainerResult {
  ok: boolean;
  /** 'created' for the no-skill-id branch; 'updated' for the edit branch.
   *  Undefined on `ok: false`. */
  kind?: 'created' | 'updated';
  /** Resolved skill id after the operation — for `created`: the id we
   *  allocated; for `updated`: the post-rename id when SKILL.md frontmatter
   *  changed `name`, otherwise the original id. */
  skillId?: string;
  /** Display name from SKILL.md frontmatter (post-write). */
  name?: string;
  /** Paths successfully written, in container order. */
  written?: string[];
  /** Paths whose write was rejected (path-escape, missing dir, etc.). Never
   *  causes total failure — best-effort policy mirrors the skill-edit chat. */
  rejected?: string[];
  /** Quality-validator rejections. Each entry pairs the rejected path with
   *  the report (EXTREME violations only land here — MEDIUM passes through).
   *  Surfaced to the LLM as structured retry feedback. */
  validation_failed?: { path: string; report: QualityReport }[];
  /** Quality-validator advisories. Files that wrote successfully but have
   *  MEDIUM-level findings the LLM / UI should display. */
  validation_warnings?: { path: string; report: QualityReport }[];
  /** Total-failure cause when `ok: false`. Already localized via `t()`. */
  error?: string;
  /** Deep-scan result from the generation admission gate (W1). Present on
   *  `created` and on security refusals so callers can surface what was
   *  found without re-scanning. */
  securityScan?: SentryScanResult;
  /** True when the admission gate could not run its deep scan (python
   *  missing, timeout). The skill is kept — authored content is not
   *  deleted for an infrastructure gap — but stays unreceipted, and the
   *  load gate retries the scan on first use. */
  securityUnavailable?: boolean;
}

/** Apply a parsed `<skill>` container from commander. Routes to edit when
 *  `container.skillId` resolves to an existing skill; otherwise a full
 *  SKILL.md payload is treated as create. This makes the commander path
 *  resilient to LLMs that mistakenly include `<skill_id>` while creating a
 *  brand-new skill. Built-in skills are read-only here — same policy as the
 *  per-skill edit chat outside dev mode. Best-effort writes per-file: a
 *  single rejected path doesn't roll back earlier successes (matches
 *  `streamSendToSkillChat`'s file-by-file outcome). */
export async function applySkillContainerFromCommander(
  userId: string,
  container: SkillContainerExtracted,
  opts?: { replaceSidecar?: boolean },
): Promise<SkillContainerResult>;
/** Legacy active-user wrapper retained for non-queued callers. */
export async function applySkillContainerFromCommander(
  container: SkillContainerExtracted,
  opts?: { replaceSidecar?: boolean },
): Promise<SkillContainerResult>;
export async function applySkillContainerFromCommander(
  userOrContainer: string | SkillContainerExtracted,
  containerOrOpts?: SkillContainerExtracted | { replaceSidecar?: boolean },
  maybeOpts: { replaceSidecar?: boolean } = {},
): Promise<SkillContainerResult> {
  const userId = typeof userOrContainer === 'string' ? userOrContainer : getActiveUserId();
  const container = typeof userOrContainer === 'string' ? containerOrOpts as SkillContainerExtracted : userOrContainer;
  const opts = typeof userOrContainer === 'string' ? maybeOpts : (containerOrOpts as { replaceSidecar?: boolean } | undefined) || {};
  const hasMetadata = _hasSkillMetadataUpdate(container.metadata);
  if (!container.files.length && !hasMetadata) {
    return { ok: false, error: t('skills.errors.container_empty') };
  }
  if (container.skillId) {
    return _applySkillContainerEdit(userId, container.skillId, container.files, container.metadata, opts);
  }
  return _applySkillContainerCreate(userId, container.files, container.metadata);
}

async function _applySkillContainerCreate(
  userId: string,
  files: SkillFileBlock[],
  metadata?: SkillMetadataUpdate,
): Promise<SkillContainerResult> {
  files = files.map((f) => (
    f.path.toUpperCase() === 'SKILL.MD'
      ? {
        ...f,
        content: _applyMetadataToSkillMdContent(f.content || '', metadata || {}),
      }
      : f
  ));
  // SKILL.md is mandatory in the create branch — that's where the skill id
  // (frontmatter `name`) and bilingual descriptions are sourced from.
  const skillMd = files.find((f) => f.path.toUpperCase() === 'SKILL.MD');
  if (!skillMd) return { ok: false, error: t('skills.errors.create_missing_skill_md') };
  const { meta } = splitSkillMd(skillMd.content || '');
  const rawName = (meta.name || '');
  const name = rawName.trim();
  if (!name) return { ok: false, error: t('skills.errors.create_missing_name') };
  const validateErr = validateSkillName(rawName);
  if (validateErr) return { ok: false, error: validateErr };
  // Collision checks — same gates as the IPC create path so commander and
  // detail panel produce identical failure modes.
  if (fs.existsSync(customSkillDirForUser(userId, name))) {
    return { ok: false, error: t('skills.errors.skill_exists', { name }) };
  }
  if (fs.existsSync(path.join(userMarketplaceSkillsDir(userId), name))) {
    return { ok: false, error: t('skills.errors.builtin_conflict', { name }) };
  }
  // Pre-validate every file BEFORE any FS mutation. Without this, the path
  // is "create dir + write boilerplate SKILL.md" → "write LLM files (each
  // gated by validator)" → if every file gets rejected by EXTREME, the
  // boilerplate SKILL.md remains and `listSkills` still shows the
  // half-created skill. Pre-validation moves the EXTREME gate to a single
  // decision point: any EXTREME → abort the whole create, no dir touched.
  const validationFailed: { path: string; report: QualityReport }[] = [];
  const validationWarnings: { path: string; report: QualityReport }[] = [];
  for (const fb of files) {
    const report = validateSkillFile({ relpath: fb.path, content: fb.content });
    if (!report.ok) {
      validationFailed.push({ path: fb.path, report });
    } else if (report.violations.length > 0) {
      validationWarnings.push({ path: fb.path, report });
    }
  }
  if (validationFailed.length > 0) {
    log.info(`commander create skill=${name} aborted by validator (files=${validationFailed.map((v) => v.path).join(',')})`);
    return {
      ok: false,
      error: t('skills.errors.validation_blocked'),
      validation_failed: validationFailed,
    };
  }

  // All files passed EXTREME — proceed with the actual create.
  const desc = migrateDescriptionPair(meta as any);
  const seedDescription = desc.description_zh || desc.description_en || '';
  const metadataSidecar = metadata ? _skillSidecarPatchFromMetadataUpdate(metadata) : {};
  const fileSidecar = _skillSidecarPatchFromFrontmatter(meta);
  const seedCategory = String(metadataSidecar.category || fileSidecar.category || '');
  const created = await createCustomSkillForUser(userId, name, seedDescription, seedCategory);
  if (!created) return { ok: false, error: t('skills.errors.create_failed') };

  const written: string[] = [];
  const rejected: string[] = [];
  for (const fb of files) {
    // After pre-validation passed, the only remaining reason to reject is
    // a path-escape attempt (handled inside `writeCustomSkillFileChecked`).
    const res = writeCustomSkillFileCheckedForUser(userId, name, fb.path, fb.content);
    if (res.ok) {
      written.push(fb.path);
    } else {
      rejected.push(fb.path);
    }
  }
  // Force-stamp mtime on every freshly-written file so the sync engine's
  // tombstone resurrection guard treats them as fresh (see the matching
  // comment in `createCustomSkill`). Atomic rename can otherwise leave the
  // final mtime pinned to the .tmp creation moment, falling below a recent
  // delete tombstone's deleted_at_ms and triggering re-deletion next pass.
  const stampNow = new Date();
  for (const w of written) {
    try { fs.utimesSync(path.join(customSkillDirForUser(userId, name), w), stampNow, stampNow); }
    catch { /* best effort */ }
  }
  if (_hasSkillSidecarPatch(metadataSidecar)) {
    writeSkillCogSeedMetaSync(customSkillDirForUser(userId, name), metadataSidecar);
  }
  if (written.length) log.info(`commander created skill=${name} files=${written.length}`);

  // W1 generation gate: admit the authored tree exactly like imported
  // content, before the create is reported as done. A refusal deletes the
  // half-created skill so no unverified asset lingers; `unknown` keeps the
  // authored content (an infrastructure gap must not eat user work) but is
  // surfaced so the load gate's retry and the UI stay honest.
  let admission: CustomAdmissionResult | undefined;
  try {
    const admissionMod = await import('./security/custom-skill-admission');
    // The commander path authors through skill-creator, whose contract promises
    // trigger/anti-trigger semantics on every new skill — so shape
    // findings escalate to a `risk` receipt here. Foreign-format imports keep
    // the advisory reading (see the module docs).
    admission = await admissionMod.admitCustomSkill(userId, name, { escalateSkillShape: true });
  } catch (err) {
    log.warn('commander skill admission failed', { skill: name, error: (err as Error).message });
  }
  if (admission?.outcome === 'blocked') {
    await deleteCustomSkillForUser(userId, name);
    log.warn('commander skill create blocked by security admission', {
      skill: name,
      rules: admission.scan?.blockingRules || admission.scan?.localRedLines || [],
    });
    return {
      ok: false,
      error: t('skills.errors.security_blocked'),
      securityScan: admission.scan ?? undefined,
    };
  }
  return {
    ok: true,
    kind: 'created',
    skillId: name,
    name,
    written,
    ...(rejected.length ? { rejected } : {}),
    ...(validationWarnings.length ? { validation_warnings: validationWarnings } : {}),
    ...(admission?.outcome === 'unknown' ? { securityUnavailable: true } : {}),
    ...(admission?.scan ? { securityScan: admission.scan } : {}),
  };
}

async function _applySkillContainerEdit(
  userId: string,
  skillId: string,
  files: SkillFileBlock[],
  metadata?: SkillMetadataUpdate,
  opts: { replaceSidecar?: boolean } = {},
): Promise<SkillContainerResult> {
  const hasMetadata = _hasSkillMetadataUpdate(metadata);
  if (!files.length && !hasMetadata) {
    return { ok: false, error: t('skills.errors.container_empty') };
  }
  const skill = await getSkillForEditForUser(userId, skillId);
  if (!skill) {
    const hasSkillMd = files.some((f) => f.path.toUpperCase() === 'SKILL.MD');
    if (hasSkillMd) {
      log.info(`commander target skill=${skillId} missing; treating SKILL.md payload as create`);
      return _applySkillContainerCreate(userId, files);
    }
    return { ok: false, error: t('skills.errors.skill_not_found', { id: skillId }) };
  }
  // Marketplace skills are dev-mode-only from any write path (commander
  // here + inline edit chat at sendToSkillChat). Mirrors the agent edit
  // policy at `bus.ts` post-stream parsing. Downstream
  // `writeSkillFileForEditChecked` routes the dev branch through
  // `skills_dev.writeBuiltinSkillFile`, which writes the local marketplace
  // install dir.
  if (skill.source !== 'custom' && !false) {
    return { ok: false, error: t('errors.builtin_skill_not_editable') };
  }
  const written: string[] = [];
  const rejected: string[] = [];
  const validationFailed: { path: string; report: QualityReport }[] = [];
  const validationWarnings: { path: string; report: QualityReport }[] = [];
  let touchedSkillMd = false;
  const managedBatch = await writeSkillFilesForEditCheckedForUser(userId, skillId, files);
  for (let index = 0; index < files.length; index += 1) {
    const fb = files[index];
    const res = managedBatch?.[index] || await writeSkillFileForEditCheckedForUser(userId, skillId, fb.path, fb.content);
    if (res.ok) {
      written.push(fb.path);
      if (fb.path.toUpperCase() === 'SKILL.MD') touchedSkillMd = true;
      if (res.report && res.report.violations.length > 0) {
        validationWarnings.push({ path: fb.path, report: res.report });
      }
    } else {
      rejected.push(fb.path);
      if (res.report) validationFailed.push({ path: fb.path, report: res.report });
    }
  }
  // Force-stamp mtime on every freshly-written file so the sync engine's
  // tombstone resurrection guard treats them as fresh (see the matching
  // comment in `createCustomSkill`). Edit path matters when a user deletes
  // a skill and immediately re-edits the same id — without this stamp the
  // atomic rename's mtime can fall under the lingering tombstone's
  // deleted_at_ms and the next sync pass wipes the new bytes.
  const editStampNow = new Date();
  for (const w of written) {
    try { fs.utimesSync(path.join(skill.dir, w), editStampNow, editStampNow); }
    catch { /* best effort */ }
  }
  // Auto-rename when SKILL.md frontmatter `name` differs from the dir id —
  // same hook as the per-skill edit chat (`streamSendToSkillChat`).
  let resolvedId = skillId;
  if (touchedSkillMd) {
    const newId = await _renameSkillByFrontmatterIfNeededForUser(userId, skillId);
    if (newId && newId !== skillId) resolvedId = newId;
  }

  let metadataOk = !hasMetadata;
  if (hasMetadata) {
    const metaRes = await applySkillMetadataForEditForUser(userId, resolvedId, metadata || {}, opts);
    if (metaRes.ok) {
      metadataOk = true;
      resolvedId = metaRes.skillId;
      if (metaRes.written) {
        if (!written.includes('SKILL.md')) written.push('SKILL.md');
        if (metaRes.report && metaRes.report.violations.length > 0) {
          validationWarnings.push({ path: 'SKILL.md', report: metaRes.report });
        }
      }
    } else if (metaRes.report) {
      validationFailed.push({ path: 'SKILL.md', report: metaRes.report });
    } else {
      rejected.push('SKILL.md');
    }
  }
  const post = await getSkillForEditForUser(userId, resolvedId);
  if (written.length) log.info(`commander updated skill=${skillId}${resolvedId !== skillId ? ` -> ${resolvedId}` : ''} files=${written.length}`);
  const ok = files.length > 0 || metadataOk;

  // D6 (W5 extension): edits are re-admitted in the background — the version
  // written just now gets its own receipt. UX-first contract, same as the
  // reconcile gate: a refusal NEVER deletes or blocks the edit (the content is
  // the user's own work) — it writes a `blocked` receipt so the load gate
  // withholds the tree at first use, and the response carries the verdict so
  // the commander can tell the user one line about it. Shape escalation stays
  // off for edits (source-preserving, same rule as foreign imports).
  let securityBlocked = false;
  let securityUnavailable = false;
  let securityScan: SentryScanResult | undefined;
  if (ok) {
    try {
      const admissionMod = await import('./security/custom-skill-admission');
      const admission = await admissionMod.admitCustomSkill(
        userId, resolvedId, { recordBlockedReceipt: true },
      );
      securityBlocked = admission.outcome === 'blocked';
      securityUnavailable = admission.outcome === 'unknown';
      securityScan = admission.scan ?? undefined;
    } catch (err) {
      log.warn('commander skill edit admission failed', {
        skill: resolvedId, error: (err as Error).message,
      });
    }
  }
  return {
    ok,
    kind: 'updated',
    skillId: resolvedId,
    name: post?.name || resolvedId,
    written,
    ...(rejected.length ? { rejected } : {}),
    ...(validationFailed.length ? { validation_failed: validationFailed } : {}),
    ...(validationWarnings.length ? { validation_warnings: validationWarnings } : {}),
    ...(securityBlocked ? { securityBlocked: true } : {}),
    ...(securityUnavailable ? { securityUnavailable: true } : {}),
    ...(securityScan ? { securityScan } : {}),
  };
}

function skillFilesBlock(files: SkillFileInfo[]): string {
  if (!files.length) return '  (empty)';
  return files.map((f) => `  - ${f.path}  (${f.bytes || 0} B)`).join('\n');
}

/**
 * Build the system prompt for the skill-edit chat. Includes the current
 * skill metadata + file listing so the LLM always sees up-to-date state —
 * re-run every turn.
 */
export async function buildSkillEditSystemPrompt(userId: string, skill: {
  id?: string;
  name?: string;
  /** Legacy single-language seed; auto-routed via Chinese-character heuristic. */
  description?: string;
  description_zh?: string;
  description_en?: string;
  category?: string;
  dir?: string;
  /** Picks the file-listing path: `marketplace` reads files from `dir`
   *  directly (per-machine install root), `custom` resolves via id under
   *  the user's custom skills dir. */
  source?: SkillSource;
}): Promise<string> {
  const files = isMarketplaceSource(skill.source || 'custom') && skill.dir
    ? await _listSkillFilesAt(skill.dir)
    : await listCustomSkillFilesForUser(userId, skill.id || '');
  // Resolve all three forms into a single legacy `$skill_description` for the
  // current template, plus the bilingual pair for forward-compat. Phase 2
  // splits the template; this keeps existing prompt rendering working.
  const legacy = (skill.description || '').trim();
  const isChinese = /[一-鿿]/.test(legacy);
  const zh = (skill.description_zh || '').trim() || (legacy && isChinese ? legacy : '');
  const en = (skill.description_en || '').trim() || (legacy && !isChinese ? legacy : '');
  const display = legacy || zh || en;
  const body = prompts.load('chat_skill_setup', {
    skill_name: skill.name || '',
    skill_description: display || '(not provided)',
    skill_description_zh: zh || '(not provided)',
    skill_description_en: en || '(not provided)',
    skill_dir: skill.dir || '',
    skill_files: skillFilesBlock(files),
  });
  const tail = buildLanguageDirective(getUiLanguage());
  return `${body}\n\n---\n\n${tail}\n\n---\n\n${buildRuntimeDatetimeBlock()}`;
}

export interface SkillChatResult {
  ok: boolean;
  message?: string;
  error?: string;
  written?: string[];
  /** Frontmatter `name` edits trigger a rename of the skill dir; this list surfaces
   *  every (oldId → newId) pair so the renderer can re-anchor open tabs. */
  renamed?: Array<{ oldId: string; newId: string }>;
}

function skillEditAttachmentCid(skillId: string): string {
  return `skill-edit-${skillId}`;
}

async function buildSkillEditMessageWithAttachments(
  userId: string,
  skillId: string,
  content: string,
  attachments?: string[],
): Promise<{
  message: string;
  images: Array<{ data: string; mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' }>;
  attachmentNames: string[];
  attachmentCid: string;
  attachmentMetadata: { hasAttachments: boolean; attachmentTypes: string[] };
}> {
  const attachmentNames = Array.isArray(attachments)
    ? attachments.filter((n): n is string => typeof n === 'string' && !!n.trim())
    : [];
  const attachmentCid = skillEditAttachmentCid(skillId);
  if (!attachmentNames.length) {
    return {
      message: content,
      images: [],
      attachmentNames,
      attachmentCid,
      attachmentMetadata: { hasAttachments: false, attachmentTypes: [] },
    };
  }
  const { manifest, images, metadata } = await buildAttachmentManifest(userId, attachmentCid, attachmentNames);
  return {
    message: manifest ? `${manifest}\n${content}` : content,
    images,
    attachmentNames,
    attachmentCid,
    attachmentMetadata: metadata,
  };
}

export async function sendToSkillChat(
  userId: string,
  skillId: string,
  content: string,
  opts: { attachments?: string[]; modelText?: string } = {},
): Promise<SkillChatResult> {
  const skill = await getSkillForEditForUser(userId, skillId);
  if (!skill) return { ok: false, error: 'skill not found' };
  if (isMarketplaceSource(skill.source) && !false) {
    return { ok: false, error: t('errors.builtin_skill_not_editable') };
  }

  const meta = await loadSkillChatMeta(userId, skillId);
  const sessionId = meta.session_id || defaultSkillSessionId(skillId);

  const systemPrompt = await buildSkillEditSystemPrompt(userId, skill);
  const modelText = typeof opts.modelText === 'string' ? opts.modelText.trim() : '';
  const modelContent = modelText || content;
  const attachmentCtx = await buildSkillEditMessageWithAttachments(userId, skillId, modelContent, opts.attachments);

  await _appendSkillChatMessage(userId, skillId,
    {
      time: nowIso(), role: 'user', content,
      ...(modelText ? { model_text: modelText } : {}),
      ...(attachmentCtx.attachmentNames.length ? { attachments: attachmentCtx.attachmentNames, attachment_cid: attachmentCtx.attachmentCid } : {}),
    });

  const { chatWithModel } = require('../model/client');
  const result = await chatWithModel({
    userId, message: attachmentCtx.message, sessionId, systemPrompt,
    agentName: 'cogseed_chat', timeout: 300,
    // Read-only: the LLM in per-skill edit chat sees the skill dir for
    // inspection (read_file / search_files / grep_files / stat_file), but
    // every mutation goes through `<<<skill-file>>>` blocks parsed
    // post-stream (which routes through `writeSkillFileForEdit` →
    // rename-by-frontmatter / registry invalidation / progress events).
    // Direct edit_file / write_file / bash on this dir would skip all
    // that, so it's blocked at the sandbox level.
    readOnlyExtraRoots: [
      ...(skill.dir ? [skill.dir] : []),
      userMarketplaceSkillsDir(userId),
      userSkillsDir(userId),
      // System skills root so a URL-import chat can read `package-installer`
      // before driving `cogseed-pkg`; ordinary SkillRegistry no longer loads
      // repo-shipped builtin skills.
      userSystemSkillsDir(userId),
      ...(attachmentCtx.attachmentNames.length ? [chatAttachmentDirForConversation(userId, attachmentCtx.attachmentCid)] : []),
    ],
    attachmentMetadata: attachmentCtx.attachmentMetadata,
    ...(attachmentCtx.images.length ? { images: attachmentCtx.images } : {}),
  });

  if (!result.ok) {
    const errMsg = `Model response failed: ${result.error || 'unknown'}`;
    await _appendSkillChatMessage(userId, skillId,
      { time: nowIso(), role: 'assistant', content: errMsg });
    return { ok: false, message: errMsg, error: result.error || '' };
  }

  const extracted = _extractInlineSkillEditMutations(result.text, skillId);
  const fileBlocks = extracted.files;
  const metadataUpdate = extracted.metadataUpdate;
  const sawMutationProtocol = fileBlocks.length > 0
    || _hasSkillMetadataUpdate(metadataUpdate)
    || extracted.externalContainers.length > 0;
  const written: string[] = [];
  const skillsTouchingMd = new Set<string>();
  for (const fb of fileBlocks) {
    if (await writeSkillFileForEditForUser(userId, skillId, fb.path, fb.content)) {
      written.push(fb.path);
      if (fb.path.toUpperCase() === 'SKILL.MD') {
        skillsTouchingMd.add(skillId);
      }
    } else {
      log.warn(`rejected write skill=${skillId} path=${JSON.stringify(fb.path)}`);
    }
  }
  if (written.length) log.info(`skill=${skillId} wrote ${written.length} file(s): ${JSON.stringify(written)}`);

  // Auto-rename any skill whose SKILL.md `name:` differs from its dir id.
  // Built-in dirs are tracked in git; renaming would orphan history and
  // miss the dual-write — skip for built-ins entirely.
  const renamed: Array<{ oldId: string; newId: string }> = [];
  let currentSkillId = skillId;
  if (skill.source === 'custom') {
    for (const sid of skillsTouchingMd) {
      const newId = await _renameSkillByFrontmatterIfNeededForUser(userId, sid);
      if (newId && newId !== sid) {
        renamed.push({ oldId: sid, newId });
        if (sid === currentSkillId) currentSkillId = newId;
      }
    }
  }

  let updatedMetadata = false;
  if (_hasSkillMetadataUpdate(metadataUpdate)) {
    const metaRes = await applySkillMetadataForEditForUser(userId, currentSkillId, metadataUpdate);
    if (metaRes.ok) {
      updatedMetadata = true;
      if (metaRes.written && !written.includes('SKILL.md')) written.push('SKILL.md');
      if (metaRes.skillId !== currentSkillId) {
        renamed.push({ oldId: currentSkillId, newId: metaRes.skillId });
        currentSkillId = metaRes.skillId;
      }
    } else {
      log.warn(`rejected metadata update skill=${currentSkillId}`);
    }
  }
  if (skill.source === 'custom' && (written.length > 0 || updatedMetadata)) {
    clearSkillImportDraftMarkerSyncForUser(userId, currentSkillId);
  }

  const assistantText = _skillEditMutationFinalText({
    extracted,
    wroteFiles: written.length > 0,
    updatedMetadata,
    createdSkills: [],
    sawMutationProtocol,
  });

  await _appendSkillChatMessage(userId, skillId,
    { time: nowIso(), role: 'assistant', content: assistantText });

  await saveSkillChatMeta(userId, skillId, { session_id: sessionId });

  return { ok: true, message: assistantText, written, renamed };
}

const MAX_SKILL_PROCESS_ITEMS = 300;

/**
 * Streaming variant of `sendToSkillChat`. Mirrors the event protocol of
 * chats.streamSendToConversation so the renderer can reuse the same event
 * handler for skill edit chats.
 */
export async function* streamSendToSkillChat(
  userId: string, skillId: string, content: string,
  opts: { abortSignal?: AbortSignal; attachments?: string[]; modelText?: string } = {},
): AsyncGenerator<any, void, unknown> {
  const skill = await getSkillForEditForUser(userId, skillId);
  if (!skill) {
    yield { type: 'error', text: 'skill not found' };
    yield { type: 'done' };
    return;
  }
  if (isMarketplaceSource(skill.source) && !false) {
    yield { type: 'error', text: t('errors.builtin_skill_not_editable') };
    yield { type: 'done' };
    return;
  }

  const meta = await loadSkillChatMeta(userId, skillId);
  const sessionId = meta.session_id || defaultSkillSessionId(skillId);
  const importMetaTargets = _skillChatImportMetaTargets(meta);

  const systemPrompt = await buildSkillEditSystemPrompt(userId, skill);
  const modelText = typeof opts.modelText === 'string' ? opts.modelText.trim() : '';
  const modelContent = modelText || content;
  const attachmentCtx = await buildSkillEditMessageWithAttachments(userId, skillId, modelContent, opts.attachments);

  await _appendSkillChatMessage(userId, skillId,
    {
      time: nowIso(), role: 'user', content,
      ...(modelText ? { model_text: modelText } : {}),
      ...(attachmentCtx.attachmentNames.length ? { attachments: attachmentCtx.attachmentNames, attachment_cid: attachmentCtx.attachmentCid } : {}),
    });

  const { streamChatWithModel } = await import('../model/client');
  let finalText: string | null = null;
  let errMsg: string | null = null;
  // Running assistant delta buffer. When the user aborts mid-stream the IPC
  // layer's `break` triggers `return()` on this generator, which skips the
  // post-loop append — finally has to salvage what's been rendered.
  let streamingText = '';
  const processItems: any[] = [];
  // conv-core 存储补差：chat_events 条目（含权威 timing 与终态总耗时）
  // 与老格式双写持久化，历史重建优先消费新格式。
  const chatCollector = createProcessCollector({
    cid: `skill-edit-${skillId}`,
    actorId: skillId,
    turnId: `skill-edit-${skillId}-${Date.now().toString(36)}`,
  });
  const written: string[] = [];
  // Set when the URL-import chat finalized as an external-package install: the
  // placeholder skill is deleted, so the post-loop persist must be skipped (it
  // would recreate the just-purged chat dir for a skill that no longer exists).
  let installedAsPkg = false;

  try {
    for await (let event of streamChatWithModel({
      userId, message: attachmentCtx.message, sessionId, systemPrompt,
      agentName: 'cogseed_chat',
      cacheRetention: 'short',
      readOnlyExtraRoots: [
      ...(skill.dir ? [skill.dir] : []),
      userMarketplaceSkillsDir(userId),
      userSkillsDir(userId),
      // System skills root so a URL-import chat can read `package-installer`
      // before driving `cogseed-pkg`; ordinary SkillRegistry no longer loads
      // repo-shipped builtin skills.
      userSystemSkillsDir(userId),
      ...(attachmentCtx.attachmentNames.length ? [chatAttachmentDirForConversation(userId, attachmentCtx.attachmentCid)] : []),
    ],
      attachmentMetadata: attachmentCtx.attachmentMetadata,
      ...(attachmentCtx.images.length ? { images: attachmentCtx.images } : {}),
      ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
    }) as AsyncIterable<any>) {
      const etype = event.type;
      if (etype === 'delta' && typeof event.text === 'string') {
        streamingText += event.text;
        // Skill edit replies are a mixed channel: raw model deltas can contain
        // write protocol before final parsing knows which parts are user prose.
        // Keep mutation output out of the bubble while the turn streams; the
        // final event below repaints a canonical user-visible message.
        continue;
      }
      // Domain events: each `<<<skill-file path=...>>>` block the LLM wrote
      // (or got rejected on) gets a dedicated progress line, so the process
      // rail surfaces these otherwise-invisible disk mutations.
      const synthesizedProgress: string[] = [];
      if (etype === 'final') {
        const raw = event.text || '';
        // External-package import: the LLM already cloned/installed the source
        // via `cogseed-pkg` (bash) this turn and emitted the finalize marker.
        // Drop the placeholder custom skill opened for this URL and tell the
        // renderer to switch to the installed package. Install itself never
        // runs here — only this bookkeeping does.
        const pkgMarker = skill.source === 'custom' ? extractSkillAsPackageMarker(raw) : null;
        if (pkgMarker) {
          let placeholderDeleted = false;
          try {
            placeholderDeleted = await deleteCustomSkillForUser(userId, skillId);
          }
          catch (e) { log.warn(`drop placeholder skill failed skill=${skillId}: ${(e as Error).message}`); }
          log.info('url import finalized as external package', {
            skill_id: skillId,
            package_name: pkgMarker.name || '',
            placeholder_deleted: placeholderDeleted,
          });
          installedAsPkg = true;
          const inner = { stream: 'skill_as_package', data: { name: pkgMarker.name || '' } };
          processItems.push({ type: 'event', event: inner });
          yield { type: 'event', event: inner };
          finalText = pkgMarker.cleanText;
          yield { type: 'final', text: pkgMarker.cleanText, written };
          continue;
        }
        const extracted = _extractInlineSkillEditMutations(raw, skillId);
        const directImportMetadataOnly = importMetaTargets.size > 0;
        const fileBlocks = directImportMetadataOnly ? [] : extracted.files;
        const metadataUpdate = directImportMetadataOnly
          ? _importSidecarOnlyMetadata(extracted.metadataUpdate)
          : extracted.metadataUpdate;
        const externalContainers = extracted.externalContainers;
        const sawMutationProtocol = fileBlocks.length > 0
          || extracted.files.length > 0
          || _hasSkillMetadataUpdate(metadataUpdate)
          || externalContainers.length > 0;
        if (extracted.rejectedContainerCount > 0) {
          synthesizedProgress.push(t('process.skill.metadata_rejected'));
        }
        if (directImportMetadataOnly && extracted.files.length > 0) {
          for (const fb of extracted.files) {
            synthesizedProgress.push(t('process.skill.file_rejected', { path: fb.path }));
          }
        }
        // Track which skill ids had their SKILL.md (re)written this turn —
        // those are the ones we should auto-rename to match the new
        // frontmatter `name` field.
        const skillsTouchingMd = new Set<string>();
        for (const fb of fileBlocks) {
          if (await writeSkillFileForEditForUser(userId, skillId, fb.path, fb.content)) {
            written.push(fb.path);
            synthesizedProgress.push(t('process.skill.file_written', { path: fb.path }));
            if (fb.path.toUpperCase() === 'SKILL.MD') {
              skillsTouchingMd.add(skillId);
            }
          } else {
            log.warn(`rejected write skill=${skillId} path=${JSON.stringify(fb.path)}`);
            synthesizedProgress.push(t('process.skill.file_rejected', { path: fb.path }));
          }
        }
        const createdSkills: Array<{ skill_id: string; name: string; kind?: 'created' | 'updated' }> = [];
        const updatedMetadata = yield* applyImportedSkill(userId, {
          externalContainers, skill, skillId, directImportMetadataOnly, processItems, createdSkills,
          synthesizedProgress, importMetaTargets, written, skillsTouchingMd, metadataUpdate
        });
        finalText = _skillEditMutationFinalText({
          extracted,
          wroteFiles: written.length > 0,
          updatedMetadata,
          createdSkills,
          sawMutationProtocol,
        });
        event = { type: 'final', text: finalText, written, ...(createdSkills.length ? { created: createdSkills } : {}) };
      } else if (etype === 'error') {
        errMsg = `Model response failed: ${event.text || 'unknown'}`;
      }

      for (const text of synthesizedProgress) {
        if (processItems.length < MAX_SKILL_PROCESS_ITEMS) {
          processItems.push({ type: 'progress', text });
        }
        yield { type: 'progress', text };
      }

      if (processItems.length < MAX_SKILL_PROCESS_ITEMS) {
        if (etype === 'progress' && event.text) {
          processItems.push({ type: 'progress', text: event.text });
        } else if (etype === 'event') {
          const inner = event.event || {};
          if (inner.stream && inner.stream !== 'assistant') {
            processItems.push({ type: 'event', event: inner });
          }
        }
      }
      chatCollector.feed(event);
      yield event;
    }

  } catch (err) {
    log.error('stream failed:', err);
    const msg = (err as Error).message || String(err);
    errMsg = `Model response failed: ${msg}`;
    yield { type: 'error', text: msg };
  } finally {
    // Must live in finally: on user abort the IPC layer breaks out of the
    // for-await, which triggers `return()` on this generator — bypassing any
    // append placed after the loop. Keeping it here covers normal finish,
    // caught errors, and abort-driven returns alike.
    chatCollector.finish(
      opts.abortSignal?.aborted ? 'cancelled' : errMsg ? 'failed' : 'completed',
      errMsg || undefined,
    );
    const allItems = [...processItems, ...chatCollector.entries];
    const saved = allItems.length ? allItems : null;
    try {
      if (installedAsPkg) {
        // Placeholder skill (and its chat dir) was deleted after resolving the
        // import as a package. Persisting here would recreate an orphan chat;
        // the live stream already rendered the reply and the renderer switches
        // to the package result state.
      } else if (finalText !== null) {
        await _appendSkillChatMessage(userId, skillId,
          { time: nowIso(), role: 'assistant', content: finalText, ...(saved ? { process: saved } : {}) });
        await saveSkillChatMeta(userId, skillId, { session_id: sessionId });
      } else if (errMsg) {
        const partial = _visibleInlineSkillEditText(streamingText, skillId).trim();
        const content = partial ? `${partial}\n\n${errMsg}` : errMsg;
        await _appendSkillChatMessage(userId, skillId,
          { time: nowIso(), role: 'assistant', content, ...(saved ? { process: saved } : {}) });
      } else if (streamingText.trim() || processItems.length) {
        const partial = _visibleInlineSkillEditText(streamingText, skillId).trim();
        const content = partial
          ? `${partial}\n\n(reply interrupted)`
          : '(reply interrupted)';
        await _appendSkillChatMessage(userId, skillId,
          { time: nowIso(), role: 'assistant', content, ...(saved ? { process: saved } : {}) });
      }
    } catch (e) {
      log.warn(`persist skill chat assistant failed skill=${skillId}: ${(e as Error).message}`);
    }
    if (importMetaTargets.size > 0 && !installedAsPkg) {
      try {
        await _clearSkillChatImportMetaTargets(userId, skillId, sessionId);
      } catch (e) {
        log.warn(`clear import metadata targets failed skill=${skillId}: ${(e as Error).message}`);
      }
    }
  }
}

async function* applyImportedSkill(userId: string, {
  externalContainers, skill, skillId, directImportMetadataOnly, processItems, createdSkills,
  synthesizedProgress, importMetaTargets, written, skillsTouchingMd, metadataUpdate
}: {
  externalContainers: SkillContainerExtracted[];
  skill: SkillForEdit;
  skillId: string;
  directImportMetadataOnly: boolean;
  processItems: any[];
  createdSkills: { skill_id: string; name: string; kind?: "created" | "updated"; }[];
  synthesizedProgress: string[];
  importMetaTargets: Set<string>;
  written: string[];
  skillsTouchingMd: Set<string>;
  metadataUpdate: SkillMetadataUpdate;
}) {
  let currentSkillId = skillId;
  let updatedMetadata = false;
  let usedImportDraftAsSkill = false;
  let processedExternalContainers = false;
  if (externalContainers.length) {
    const allowExternalImportDraft = skill.source === 'custom'
      && _isImportDraftForExternalSkillContainersSyncForUser(userId, skillId);
    const allowExternalMetadataTargets = skill.source === 'custom' && directImportMetadataOnly;
    if (allowExternalImportDraft) {
      for (const container of externalContainers) {
        const useCurrentDraft = !usedImportDraftAsSkill
          && container.files.some((f) => f.path.toUpperCase() === 'SKILL.MD');
        const targetBefore = currentSkillId;
        const res = useCurrentDraft
          ? await _applySkillContainerEdit(userId, currentSkillId, container.files, container.metadata)
          : await applySkillContainerFromCommander(userId, container);
        if (res.ok && res.skillId) {
          if (useCurrentDraft) {
            usedImportDraftAsSkill = true;
            currentSkillId = res.skillId;
            clearSkillImportDraftMarkerSyncForUser(userId, currentSkillId);
            if (res.skillId !== targetBefore) {
              const evt = {
                type: 'event',
                event: { stream: 'skill_renamed', data: { oldId: targetBefore, newId: res.skillId } },
              };
              processItems.push({ type: 'event', event: evt.event });
              yield evt;
            }
          }
          createdSkills.push({
            skill_id: res.skillId,
            name: res.name || res.skillId,
            kind: res.kind,
          });
          processedExternalContainers = true;
          if (res.kind === 'updated') clearSkillImportDraftMarkerSyncForUser(userId, res.skillId);
          synthesizedProgress.push(t(
            res.kind === 'updated' ? 'process.skill.import_updated' : 'process.skill.import_created',
            { name: res.name || res.skillId },
          ));
        } else {
          log.warn(`rejected inline import skill container skill=${skillId}: ${res.error || 'unknown'}`);
          synthesizedProgress.push(t('process.skill.metadata_rejected'));
        }
      }
    } else if (allowExternalMetadataTargets) {
      for (const container of externalContainers) {
        for (const fb of container.files) {
          synthesizedProgress.push(t('process.skill.file_rejected', { path: fb.path }));
        }
        const metadataOnly = _importSidecarOnlyMetadata(container.metadata);
        if (!container.skillId || !importMetaTargets.has(container.skillId) || !_hasSkillMetadataUpdate(metadataOnly)) {
          log.warn(`rejected inline import metadata container skill=${skillId}`);
          synthesizedProgress.push(t('process.skill.metadata_rejected'));
          continue;
        }
        const res = await _applySkillContainerEdit(
          userId,
          container.skillId,
          [],
          metadataOnly,
          { replaceSidecar: true },
        );
        if (res.ok && res.skillId) {
          createdSkills.push({
            skill_id: res.skillId,
            name: res.name || res.skillId,
            kind: res.kind,
          });
          processedExternalContainers = true;
          clearSkillImportDraftMarkerSyncForUser(userId, res.skillId);
          synthesizedProgress.push(t('process.skill.import_updated', { name: res.name || res.skillId }));
        } else {
          log.warn(`rejected inline import metadata update skill=${container.skillId}: ${res.error || 'unknown'}`);
          synthesizedProgress.push(t('process.skill.metadata_rejected'));
        }
      }
    } else {
      log.warn(`rejected ${externalContainers.length} cross-skill container(s) in non-import skill chat skill=${skillId}`);
      synthesizedProgress.push(t('process.skill.metadata_rejected'));
    }
  }
  if (written.length) log.info(`skill=${skillId} wrote ${written.length} file(s): ${JSON.stringify(written)}`);
  // Auto-rename any skill whose SKILL.md `name:` differs from its
  // current dir-id. Yields `skill_renamed` events so the renderer
  // can switch the active edit chat to the new id transparently.
  // Built-in renames are skipped — git-tracked dir, dual-write would
  // also need to rename src and data trees plus migrate user chat dirs.
  if (skill.source === 'custom') {
    for (const sid of skillsTouchingMd) {
      const newId = await _renameSkillByFrontmatterIfNeededForUser(userId, sid);
      if (newId && newId !== sid) {
        if (sid === currentSkillId) currentSkillId = newId;
        const evt = {
          type: 'event',
          event: { stream: 'skill_renamed', data: { oldId: sid, newId } },
        };
        processItems.push({ type: 'event', event: evt.event });
        yield evt;
      }
    }
  }
  if (_hasSkillMetadataUpdate(metadataUpdate)) {
    const metaRes = await applySkillMetadataForEditForUser(
      userId,
      currentSkillId,
      metadataUpdate,
      { replaceSidecar: directImportMetadataOnly },
    );
    if (metaRes.ok) {
      updatedMetadata = true;
      if (metaRes.written && !written.includes('SKILL.md')) {
        written.push('SKILL.md');
        synthesizedProgress.push(t('process.skill.metadata_updated'));
      }
      if (metaRes.skillId !== currentSkillId) {
        const evt = {
          type: 'event',
          event: { stream: 'skill_renamed', data: { oldId: currentSkillId, newId: metaRes.skillId } },
        };
        processItems.push({ type: 'event', event: evt.event });
        yield evt;
        currentSkillId = metaRes.skillId;
      }
    } else {
      log.warn(`rejected metadata update skill=${currentSkillId}`);
      synthesizedProgress.push(t('process.skill.metadata_rejected'));
    }
  }
  if (skill.source === 'custom' && (
    written.length > 0
    || updatedMetadata
    || usedImportDraftAsSkill
    || processedExternalContainers
  )) {
    clearSkillImportDraftMarkerSyncForUser(userId, currentSkillId);
  }
  return updatedMetadata;
}
