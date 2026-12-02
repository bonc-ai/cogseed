/**
 * SKILL 自进化最小引擎：proposal → bounded patch → 三道门 → 人工确认 → staged。
 *
 * 边界（判断 E1/E2）：
 *   - 仅自建技能（<uid>/cloud/skills/<id>）；marketplace/内置技能一律拒绝；
 *   - 补丁有界：只改 SKILL.md / references/*.md，单次 ≤200 行、≤8k 字符；
 *   - 三道门：eval-cases 结构 → 安全扫描 → staged 封顶（绝不写 live 正文）；
 *   - 人工确认后仍只落 staged，不是生产发布。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

import { userLocalRoot, userSkillsDir } from '../../paths';
import { safeId } from '../../storage';
import { fileEditLock } from '../../util/locks';
import { withCognitionTransition } from '../cognition_bridge';
import { createLogger } from '../../logger';
import { validateSkillDir } from '../../quality';
import { scanSkillDir, scanVerdictBlocksInstall } from '../security/sentry-adapter';
import { confirmCognitionManagement } from '../cognition/management-confirmation';
import { skillReferenceId } from '../cognition/skill-home';
import { editCognitionDocument } from '../cognition_kernel/store';
import { getCustomSkillForUser, isSelfBuiltSkillForUser, assertCustomSkillIdAvailableForUser } from '../skills';
import { captureSkillTree, materializeSkillTree, snapshotSkillFiles, type SkillTreeSnapshot } from '../skills/snapshot-service';
import { applySkillTreeVersion, retireCreatedSkillTreeVersion, recoverSkillVersionMutations, skillTreeOwnershipHash, skillMutationJournalFile } from '../skills/version-mutation-service';
import { readSkillVersionEnvelope, appendFullSkillVersion, type SkillVersionRecord, type SkillVersionSource } from '../skills/version-store';
import { writeReviewDecision } from '../cognition/review-decision';
import { validateMaterializedSkillPackage, validateSkillPackageFiles, type SkillPackageFile } from '../skills/package-builder';
import { runSkillEvals, type SkillEvalResult, type SkillEvalRunModel } from './eval-runner';
import { assertKstarSkillEvolutionSourceCurrent, withKstarFormationSourceLocks, type KstarFormationProvenance } from '../recall/kstar-formation-provenance';

const log = createLogger('skill.evolution');

export const SKILL_EVOLUTION_VERSION = 1;
export const MAX_PATCH_FILE_CHARS = 8_000;
export const MAX_PATCH_LINES = 200;
export const MAX_SKILL_FILE_CHARS = 16_000;

export interface SkillEvolutionPatch {
  file: string;
  /** 精确替换；与 content 二选一。 */
  find?: string;
  replace?: string;
  /** 整文件写入；与 find/replace 二选一。 */
  content?: string;
}

export interface SkillEvolutionProposalInput {
  skillId: string;
  rationale: string;
  evidenceRefs?: string[];
  baseVersion?: string;
  patch: SkillEvolutionPatch;
  /** Frozen before drafting; absent means a manual proposal prepared here. */
  preparedId?: string;
}

export type SkillEvolutionMode = 'patch' | 'create';
export type SkillEvolutionGate = 'eval_cases' | 'security_scan' | 'staged_ceiling' | 'structure';

export interface SkillEvolutionProposal {
  schemaVersion: 1;
  ownerId?: string;
  preparedId?: string;
  stagedManifestHash?: string;
  id: string;
  skillId: string;
  mode?: SkillEvolutionMode;
  baseVersion: string;
  rationale: string;
  evidenceRefs: string[];
  patch?: SkillEvolutionPatch;
  files?: Array<{ path: string; contentHash: string }>;
  title?: string;
  status: 'staged' | 'rejected' | 'confirmed' | 'promoted' | 'rolled_back';
  gates: Array<{ gate: SkillEvolutionGate; ok: boolean; detail?: string }>;
  stagedDir?: string;
  cardId?: string;
  reviewIds?: string[];
  baseRevisionId?: string;
  baseManifestHash?: string;
  promotedVersion?: string;
  promotedRevisionId?: string;
  promotedManifestHash?: string;
  promotionMode?: 'kstar' | 'human';
  rejectedAt?: string;
  rejectionReason?: string;
  regression?: 'watching' | 'healthy' | 'rolled_back';
  promotedAt?: string;
  watchUntil?: string;
  /** 晋升前用例检查结果；旧提案缺省。 */
  eval?: SkillEvalResult;
  createdAt: string;
  updatedAt: string;
}

export interface SkillEvolutionResult {
  proposalId: string;
  status: 'staged' | 'rejected';
  reasons: string[];
  stagedDir?: string;
}

export interface SkillEvolutionOptions {
  /** 测试/宿主注入；默认走 security/sentry-adapter。 */
  scan?: (dir: string) => Promise<{ blocked: boolean; detail?: string }>;
}

function customSkillDir(userId: string, skillId: string): string {
  return path.join(userSkillsDir(userId), skillId);
}

function evolutionRoot(userId: string, skillId: string): string {
  return path.join(userLocalRoot(userId), 'skill-evolution', skillId);
}

function isPatchableFile(file: string): boolean {
  return file === 'SKILL.md'
    || /^references\/[A-Za-z0-9_-]+\.md$/.test(file)
    || /^scripts\/[A-Za-z0-9_.-]+$/.test(file)
    || file === 'evals/evals.json';
}

function readJson<T>(file: string): T | null {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return null; }
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

function copyDir(src: string, dest: string): void {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, { recursive: true });
}

function evalCaseCount(dir: string): number | null {
  const file = path.join(dir, 'evals', 'evals.json');
  const parsed = readJson<{ cases?: unknown[] }>(file);
  return Array.isArray(parsed?.cases) ? parsed.cases.length : null;
}

function resolvePatch(content: string, patch: SkillEvolutionPatch): string {
  if (patch.content !== undefined) {
    if (patch.content.length > MAX_PATCH_FILE_CHARS || patch.content.length > MAX_SKILL_FILE_CHARS) throw new Error('patch content exceeds size cap');
    return patch.content;
  }
  const find = String(patch.find ?? '');
  const replace = String(patch.replace ?? '');
  if (!find) throw new Error('patch find is required');
  if (find.length > MAX_PATCH_FILE_CHARS || replace.length > MAX_PATCH_FILE_CHARS) throw new Error('patch exceeds size cap');
  if (!content.includes(find)) throw new Error('patch find text not found in current file');
  return content.replace(find, replace);
}

function changedLineCount(before: string, after: string): number {
  const a = before.split('\n');
  const b = after.split('\n');
  let changed = 0;
  const max = Math.max(a.length, b.length);
  for (let index = 0; index < max; index += 1) if (a[index] !== b[index]) changed += 1;
  return changed;
}

export type SkillEvolutionSource = { kind: 'manual' } | { kind: 'kstar'; provenance: KstarFormationProvenance };
export interface PreparedSkillEvolution {
  schemaVersion: 1;
  mode?: 'patch';
  id: string;
  ownerId: string;
  skillId: string;
  source: SkillEvolutionSource;
  baseline: SkillTreeSnapshot;
  baseRevisionId: string;
  baseVersion: string;
  treeOwnershipHash: string;
}
interface PreparedSkillCreation extends Omit<PreparedSkillEvolution, 'mode' | 'baseRevisionId' | 'treeOwnershipHash' | 'baseline'> {
  mode: 'create';
  /** No installed pre-image. The separate ledger can still have retired history. */
  baseRevisionId?: never;
  treeOwnershipHash?: never;
  baseline?: never;
  expectedCurrentRevisionId: string | null;
}
type EvolutionPreparation = PreparedSkillEvolution | PreparedSkillCreation;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function stableEvolutionSource(source: SkillEvolutionSource) {
  // Only capture transport time is volatile; retain every authority/evidence field.
  return source.kind === 'kstar'
    ? { ...source, provenance: { ...source.provenance, createdAt: undefined } } : source;
}
function preparedIdentity(prepared: Omit<EvolutionPreparation, 'id'>): string {
  return 'sev-' + digest({ ...prepared, source: stableEvolutionSource(prepared.source) }).slice(0, 32);
}
function readPrepared(userId: string, skillId: string, id: string): EvolutionPreparation {
  if (!safeId(userId) || !safeId(skillId) || !safeId(id)) throw new Error('invalid evolution reference');
  const prepared = readJson<EvolutionPreparation>(path.join(evolutionRoot(userId, skillId), id, 'initial.json'));
  if (!prepared || prepared.schemaVersion !== 1 || prepared.ownerId !== userId || prepared.skillId !== skillId
    || prepared.id !== id || (prepared.mode === 'create'
      ? prepared.baseRevisionId !== undefined || prepared.treeOwnershipHash !== undefined
        || prepared.expectedCurrentRevisionId !== null && !safeId(prepared.expectedCurrentRevisionId)
        || prepared.baseline !== undefined
      : !safeId(prepared.baseRevisionId) || !/^[a-f0-9]{64}$/.test(prepared.treeOwnershipHash))
    || !['manual', 'kstar'].includes(prepared.source?.kind)) throw new Error('initial evolution baseline unavailable');
  const { id: actualId, ...identity } = prepared;
  if (preparedIdentity(identity) !== actualId || prepared.mode !== 'create' && snapshotSkillFiles(prepared.baseline.files).manifestHash !== prepared.baseline.manifestHash)
    throw new Error('initial evolution baseline changed');
  return prepared;
}
function patchPayload(input: Pick<SkillEvolutionProposalInput, 'patch' | 'rationale' | 'evidenceRefs'>) {
  const patch: SkillEvolutionPatch = { file: input.patch.file,
    ...(input.patch.content !== undefined ? { content: input.patch.content }
      : { find: input.patch.find, replace: input.patch.replace }) };
  return { patch, rationale: input.rationale.slice(0, 2_000), evidenceRefs: (input.evidenceRefs ?? []).slice(0, 32) };
}
function proposalPayload(input: Pick<SkillEvolutionProposal, 'patch' | 'files' | 'mode' | 'title' | 'rationale'> & { evidenceRefs?: string[] }) {
  if (input.files && input.patch) throw new Error('evolution payload must select patch or package');
  if (input.files) return { mode: input.mode || 'patch', files: [...input.files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
    ...(input.title ? { title: input.title } : {}), rationale: input.rationale.slice(0, 2_000), evidenceRefs: (input.evidenceRefs ?? []).slice(0, 32) };
  if (!input.patch) throw new Error('evolution payload missing');
  return patchPayload({ ...input, patch: input.patch });
}
function proposalIdentity(preparedId: string, payload: ReturnType<typeof proposalPayload>): string {
  return 'sev-' + digest({ preparedId, ...payload }).slice(0, 32);
}
function readProposalPreparation(userId: string, skillId: string, proposalId: string): EvolutionPreparation {
  const proposal = readSkillEvolutionProposal(userId, skillId, proposalId);
  if (!proposal?.preparedId || proposal.ownerId !== userId || proposal.skillId !== skillId || proposal.id !== proposalId
    || proposalIdentity(proposal.preparedId, proposalPayload(proposal)) !== proposalId) throw new Error('evolution proposal payload identity changed');
  const prepared = readPrepared(userId, skillId, proposal.preparedId);
  if ((prepared.mode === 'create') !== (proposal.mode === 'create')) throw new Error('evolution proposal mode changed');
  return prepared;
}
function withProposalOwner<T>(userId: string, skillId: string, proposalId: string, work: () => Promise<T>): Promise<T> {
  return fileEditLock(path.join(evolutionRoot(userId, skillId), proposalId, 'publication')).runExclusive(work);
}
function withEvolutionSource<T>(userId: string, source: SkillEvolutionSource, work: () => Promise<T>): Promise<T> {
  return withCognitionTransition(userId, () => source.kind === 'kstar'
    ? withKstarFormationSourceLocks(userId, source.provenance, work) : work());
}
async function assertSource(userId: string, source: SkillEvolutionSource): Promise<void> {
  if (source.kind === 'kstar') await assertKstarSkillEvolutionSourceCurrent(userId, source.provenance);
}
function assertSelfBuilt(userId: string, skillId: string): void {
  if (!isSelfBuiltSkillForUser(userId, skillId)) throw new Error('only self-built skills may evolve');
  // The legacy lineage reader tolerates malformed metadata; publication cannot.
  const meta = path.join(customSkillDir(userId, skillId), '_meta.json');
  if (fs.existsSync(meta)) {
    const value = JSON.parse(fs.readFileSync(meta, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('skill ownership unavailable');
  }
}
/** Freeze the actual input before a generated patch can replace any content.
 * The existing version store records a truthful pre-image without rewriting
 * live bytes or claiming that a security scan has already occurred. */
export async function prepareSkillEvolution(userId: string, skillId: string,
  source: SkillEvolutionSource = { kind: 'manual' }): Promise<PreparedSkillEvolution> {
  if (!safeId(userId) || !safeId(skillId)) throw new Error('invalid evolution reference');
  return withEvolutionSource(userId, source, () => fileEditLock(path.join(customSkillDir(userId, skillId), '.cogseed-version-lock')).runExclusive(async () => {
    try {
      fs.lstatSync(skillMutationJournalFile(userId, skillId));
      throw new Error('skill mutation recovery required');
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    assertSelfBuilt(userId, skillId);
    await assertSource(userId, source);
    const dir = customSkillDir(userId, skillId), ownership = skillTreeOwnershipHash(dir);
    const baseline = await captureSkillTree(dir);
    const envelope = await readSkillVersionEnvelope(userId, skillId);
    if (skillTreeOwnershipHash(dir) !== ownership) throw new Error('skill changed during baseline capture');
    let base = envelope.records.find(row => row.revisionId === envelope.currentRevisionId && row.manifestHash === baseline.manifestHash);
    if (!base) base = await appendFullSkillVersion(userId, skillId, { operation: 'manual_edit', files: baseline.files,
      source: { kind: 'manual_edit' }, security: { outcome: 'unknown', findingCount: 0 },
      expectedCurrentRevisionId: envelope.currentRevisionId ?? null, treeOwnershipHash: ownership,
      note: 'Initial tree before evolution drafting' });
    const identity = { schemaVersion: 1 as const, ownerId: userId, skillId, source, baseline,
      baseRevisionId: base.revisionId, baseVersion: base.version, treeOwnershipHash: ownership };
    const prepared = { ...identity, id: preparedIdentity(identity) };
    const file = path.join(evolutionRoot(userId, skillId), prepared.id, 'initial.json');
    if (!fs.existsSync(file)) writeJson(file, prepared);
    else {
      const previous = readPrepared(userId, skillId, prepared.id);
      if (previous.mode === 'create') throw new Error('initial evolution baseline changed');
      return previous;
    }
    return prepared;
  }));
}

async function defaultScan(dir: string): Promise<{ blocked: boolean; detail?: string }> {
  const result = await scanSkillDir(dir, 'thirdparty');
  return { blocked: scanVerdictBlocksInstall(result.outcome), detail: result.outcome };
}

export async function proposeSkillEvolution(
  userId: string,
  input: SkillEvolutionProposalInput,
  options: SkillEvolutionOptions = {},
): Promise<SkillEvolutionResult> {
  if (!safeId(userId)) throw new Error('invalid user');
  if (!safeId(input.skillId)) throw new Error('invalid skill id');
  // E1 按归属判定：cloud/skills 下的自建技能都可演进；导入/复制只是来源标记。
  if (!isSelfBuiltSkillForUser(userId, input.skillId)) throw new Error('custom skill not found (only self-built skills may evolve)');
  if (!isPatchableFile(input.patch.file)) throw new Error('patch may only touch SKILL.md or references/*.md (scripts/* and evals/evals.json are also allowed)');

  const payload = patchPayload(input);
  const prepared = input.preparedId ? readPrepared(userId, input.skillId, input.preparedId)
    : await prepareSkillEvolution(userId, input.skillId);
  if (prepared.mode === 'create') throw new Error('patch requires an installed baseline');
  const proposalId = proposalIdentity(prepared.id, payload);
  return withProposalOwner<SkillEvolutionResult>(userId, input.skillId, proposalId, async () => {
    const at = new Date().toISOString();
    const root = path.join(evolutionRoot(userId, input.skillId), proposalId);
    const stagedDir = path.join(root, 'staged');
    const prior = readSkillEvolutionProposal(userId, input.skillId, proposalId);
    if (prior) {
      if (prior.preparedId !== prepared.id || digest(proposalPayload(prior)) !== digest(payload)) throw new Error('evolution proposal identity conflict');
      return { proposalId, status: prior.status === 'rejected' ? 'rejected' : 'staged',
        reasons: prior.gates.filter(gate => !gate.ok).map(gate => gate.detail || gate.gate),
        ...(prior.stagedDir ? { stagedDir: prior.stagedDir } : {}) };
    }
    await materializeSkillTree(stagedDir, prepared.baseline.files);

    const target = path.join(stagedDir, payload.patch.file);
    if (!fs.existsSync(target)) throw new Error(`patch target missing: ${payload.patch.file}`);
    const before = fs.readFileSync(target, 'utf8');
    const after = resolvePatch(before, payload.patch);
    if (changedLineCount(before, after) > MAX_PATCH_LINES) throw new Error('patch exceeds 200 changed lines');
    fs.writeFileSync(target, after, 'utf8');

    const gates: SkillEvolutionProposal['gates'] = [];
    const reasons: string[] = [];
    // 门一：结构完整 + 回归用例只增不减。结构校验结果必须进判据，
    // 否则门形同虚设（补丁写出结构破损的 SKILL.md 也能过）。
    const quality = validateSkillDir(stagedDir);
    const originalEvals = prepared.baseline?.files.find(file => file.path === 'evals/evals.json');
    let liveCases: number | null = null;
    try { const parsed = originalEvals && JSON.parse(originalEvals.content); liveCases = Array.isArray(parsed?.cases) ? parsed.cases.length : null; } catch { /* Invalid baseline is not an executable suite. */ }
    const stagedCases = evalCaseCount(stagedDir);
    const evalOk = quality.ok && stagedCases !== null && (liveCases === null || stagedCases >= liveCases);
    gates.push({ gate: 'eval_cases', ok: evalOk, ...(evalOk ? {} : {
      detail: !quality.ok
        ? `structure violations: ${quality.violations.filter(row => row.level === 'EXTREME').map(row => row.rule).slice(0, 5).join(', ')}`
        : 'evals/evals.json missing, invalid, or lost cases',
    }) });
    if (!evalOk) reasons.push('eval-cases gate failed');

    const scan = options.scan ?? defaultScan;
    const security = await scan(stagedDir);
    gates.push({ gate: 'security_scan', ok: !security.blocked, ...(security.detail ? { detail: security.detail } : {}) });
    if (security.blocked) reasons.push('security scan blocked the staged patch');

    // 门三：封顶复验——补丁必须真的只改了它声明的那个文件。之前这一档
    // 用的是「前面没报错」，同义反复，等于没有门。
    const stagedTree = await captureSkillTree(stagedDir);
    const initialFiles = new Map(prepared.baseline.files.map(file => [file.path, file.contentHash]));
    const changed = [...new Set([...initialFiles.keys(), ...stagedTree.files.map(file => file.path)])]
      .filter(file => initialFiles.get(file) !== stagedTree.files.find(row => row.path === file)?.contentHash);
    const ceilingOk = changed.length > 0 && changed.every((file) => file === payload.patch.file);
    gates.push({ gate: 'staged_ceiling', ok: ceilingOk, detail: ceilingOk
      ? `ceiling=staged; changed=${changed.join(',')}; production_release_allowed=false`
      : changed.length === 0
        ? 'patch produced no change'
        : `patch touched undeclared files: ${changed.filter(file => file !== payload.patch.file).join(',')}` });
    if (!ceilingOk) reasons.push('staged ceiling rejected the patch payload');

    const stagedOk = reasons.length === 0;
    if (!stagedOk) fs.rmSync(stagedDir, { recursive: true, force: true });

    const status: 'staged' | 'rejected' = stagedOk ? 'staged' : 'rejected';
    const proposal: SkillEvolutionProposal = {
      schemaVersion: 1,
      ownerId: userId,
      preparedId: prepared.id,
      baseRevisionId: prepared.baseRevisionId,
      baseManifestHash: prepared.baseline?.manifestHash,
      stagedManifestHash: stagedTree.manifestHash,
      id: proposalId,
      skillId: input.skillId,
      baseVersion: prepared.baseVersion,
      rationale: payload.rationale,
      evidenceRefs: payload.evidenceRefs,
      patch: payload.patch,
      status,
      gates,
      ...(stagedOk ? { stagedDir } : {}),
      createdAt: at,
      updatedAt: at,
    };
    writeJson(path.join(root, 'proposal.json'), proposal);
    log.info('skill evolution proposal evaluated', { userId, skillId: input.skillId, proposalId, status: proposal.status });
    return { proposalId, status, reasons, ...(stagedOk ? { stagedDir } : {}) };
  });
}

/** Find only an already-persisted proposal for the exact prepared payload.
 * Shares Task4A identity and publication ownership; never prepares, stages,
 * scans, confirms or publishes a missing proposal. */
export async function findPreparedSkillEvolutionProposal(userId: string,
  input: SkillEvolutionProposalInput & { preparedId: string }): Promise<SkillEvolutionProposal | null> {
  const { skillId, preparedId } = input;
  const prepared = readPrepared(userId, skillId, preparedId);
  const payload = proposalPayload(input);
  const proposalId = proposalIdentity(prepared.id, payload);
  return withProposalOwner(userId, skillId, proposalId, async () => {
    const proposal = readSkillEvolutionProposal(userId, skillId, proposalId);
    if (!proposal) return null;
    const actual = readProposalPreparation(userId, skillId, proposalId);
    if (actual.id !== prepared.id || digest(proposalPayload(proposal)) !== digest(payload))
      throw new Error('evolution proposal identity conflict');
    return proposal;
  });
}

export interface SkillCreationInput {
  skillId: string;
  title?: string;
  rationale: string;
  evidenceRefs?: string[];
  files: SkillPackageFile[];
  cardId?: string;
  reviewIds?: string[];
  /** Host-captured source and frozen baseline; card ids alone grant no authority. */
  source?: SkillEvolutionSource;
  preparedId?: string;
}

/** Stage a complete package; permanent publication remains a separate user action. */
export async function proposeSkillCreation(userId: string, input: SkillCreationInput,
  options: SkillEvolutionOptions = {}): Promise<SkillEvolutionResult> {
  return proposeSkillPackage(userId, input, 'create', options);
}

/** Complete-tree updates share the patch pipeline's immutable pre-image and CAS. */
export async function proposeSkillTreeUpdate(userId: string, input: SkillCreationInput,
  options: SkillEvolutionOptions = {}): Promise<SkillEvolutionResult> {
  return proposeSkillPackage(userId, input, 'patch', options);
}

async function proposeSkillPackage(userId: string, input: SkillCreationInput, mode: SkillEvolutionMode,
  options: SkillEvolutionOptions): Promise<SkillEvolutionResult> {
  if (!safeId(userId) || !safeId(input.skillId)) throw new Error('invalid reference');
  const verdict = validateSkillPackageFiles(input.files);
  if (!verdict.ok) return { proposalId: '', status: 'rejected', reasons: verdict.issues };
  // Recompute hashes rather than trusting the caller's supplied digests.
  const target = snapshotSkillFiles(input.files);
  const source = input.source ?? { kind: 'manual' as const };
  let prepared: EvolutionPreparation;
  if (input.preparedId) prepared = readPrepared(userId, input.skillId, input.preparedId);
  else if (mode === 'patch') prepared = await prepareSkillEvolution(userId, input.skillId, source);
  else prepared = await withEvolutionSource(userId, source, () => fileEditLock(path.join(customSkillDir(userId, input.skillId), '.cogseed-version-lock')).runExclusive(async () => {
    await assertSource(userId, source);
    assertCustomSkillIdAvailableForUser(userId, input.skillId);
    if (fs.existsSync(customSkillDir(userId, input.skillId)) || fs.existsSync(skillMutationJournalFile(userId, input.skillId)))
      throw new Error('skill target exists or mutation recovery required');
    const envelope = await readSkillVersionEnvelope(userId, input.skillId);
    const identity = { schemaVersion: 1 as const, mode: 'create' as const, ownerId: userId, skillId: input.skillId, source,
      baseVersion: 'none', expectedCurrentRevisionId: envelope.currentRevisionId ?? null };
    const initial: PreparedSkillCreation = { ...identity, id: preparedIdentity(identity) };
    const file = path.join(evolutionRoot(userId, input.skillId), initial.id, 'initial.json');
    if (fs.existsSync(file)) return readPrepared(userId, input.skillId, initial.id);
    writeJson(file, initial);
    return initial;
  }));
  if ((prepared.mode === 'create') !== (mode === 'create')) throw new Error('package baseline mode mismatch');
  if (input.source && digest(stableEvolutionSource(input.source)) !== digest(stableEvolutionSource(prepared.source))) throw new Error('package source mismatch');
  if (input.cardId && (prepared.source.kind !== 'kstar' || input.cardId !== prepared.source.provenance.cardId)
    || input.reviewIds?.length && (prepared.source.kind !== 'kstar' || digest(input.reviewIds) !== digest(prepared.source.provenance.reviewIds)))
    throw new Error('KSTAR package requires host-captured provenance');
  const payload = proposalPayload({ mode, files: target.files.map(({ path, contentHash }) => ({ path, contentHash })),
    title: input.title, rationale: input.rationale, evidenceRefs: input.evidenceRefs ?? [] });
  const proposalId = proposalIdentity(prepared.id, payload);
  return withProposalOwner<SkillEvolutionResult>(userId, input.skillId, proposalId, async () => {
    const prior = readSkillEvolutionProposal(userId, input.skillId, proposalId);
    if (prior) {
      readProposalPreparation(userId, input.skillId, proposalId);
      return { proposalId, status: prior.status === 'rejected' ? 'rejected' : 'staged',
        reasons: prior.gates.filter(gate => !gate.ok).map(gate => gate.detail || gate.gate),
        ...(prior.stagedDir ? { stagedDir: prior.stagedDir } : {}) };
    }
    const stagedDir = path.join(evolutionRoot(userId, input.skillId), proposalId, 'staged');
    await materializeSkillTree(stagedDir, target.files);
    const structure = validateMaterializedSkillPackage(stagedDir);
    const stagedCases = evalCaseCount(stagedDir);
    const oldEvals = prepared.baseline?.files.find(file => file.path === 'evals/evals.json');
    let oldCases: number | null = null;
    try { const parsed = oldEvals && JSON.parse(oldEvals.content); oldCases = Array.isArray(parsed?.cases) ? parsed.cases.length : null; } catch { /* Invalid baseline is not an executable suite. */ }
    const evalOk = stagedCases !== null && stagedCases > 0 && (oldCases === null || stagedCases >= oldCases);
    const security = await (options.scan ?? defaultScan)(stagedDir);
    const unchanged = (await captureSkillTree(stagedDir)).manifestHash === target.manifestHash;
    const gates: SkillEvolutionProposal['gates'] = [
      { gate: 'structure', ok: structure.ok, ...(structure.ok ? {} : { detail: structure.issues.join(', ') }) },
      { gate: 'eval_cases', ok: evalOk, ...(evalOk ? {} : { detail: 'executable eval cases missing or lost' }) },
      { gate: 'security_scan', ok: !security.blocked, ...(security.detail ? { detail: security.detail } : {}) },
      { gate: 'staged_ceiling', ok: unchanged, ...(unchanged ? {} : { detail: 'package changed during scan' }) },
    ];
    const reasons = gates.filter(gate => !gate.ok).map(gate => `${gate.gate} failed${gate.detail ? `: ${gate.detail}` : ''}`);
    const status = reasons.length ? 'rejected' as const : 'staged' as const;
    const at = new Date().toISOString();
    const proposal: SkillEvolutionProposal = { schemaVersion: 1, ownerId: userId, id: proposalId, skillId: input.skillId,
      preparedId: prepared.id, ...payload, baseVersion: prepared.baseVersion,
      ...(prepared.baseRevisionId ? { baseRevisionId: prepared.baseRevisionId } : {}),
      baseManifestHash: prepared.baseline?.manifestHash, stagedManifestHash: target.manifestHash,
      gates, status, ...(status === 'staged' ? { stagedDir } : {}), createdAt: at, updatedAt: at };
    if (status === 'rejected') fs.rmSync(stagedDir, { recursive: true, force: true });
    writeJson(path.join(evolutionRoot(userId, input.skillId), proposalId, 'proposal.json'), proposal);
    return { proposalId, status, reasons, ...(status === 'staged' ? { stagedDir } : {}) };
  });
}

export function readSkillEvolutionProposal(userId: string, skillId: string, proposalId: string): SkillEvolutionProposal | null {
  if (!safeId(userId) || !safeId(skillId) || !safeId(proposalId)) return null;
  return readJson<SkillEvolutionProposal>(path.join(evolutionRoot(userId, skillId), proposalId, 'proposal.json'));
}

export type SkillEvolutionInactiveReason =
  | 'invalid_status'
  | 'legacy_format'
  | 'invalid_identity'
  | 'baseline_changed'
  | 'staged_missing'
  | 'confirmation_missing';

export interface SkillEvolutionActionability {
  actionable: boolean;
  reason?: SkillEvolutionInactiveReason;
  /** 技能当前版本（可读时）。 */
  currentVersion?: string;
}

/** 审批可用性：只有以当前版本为基线、且 prepared/staged/confirmation 产物齐全的提案才能晋升。
 *  旧版整包快照（无 preparedId/单文件 patch）与基线过期的提案只能关闭。 */
export async function readSkillEvolutionActionability(
  userId: string,
  proposal: SkillEvolutionProposal,
): Promise<SkillEvolutionActionability> {
  if (!safeId(userId) || !proposal || (proposal.status !== 'staged' && proposal.status !== 'confirmed')) {
    return { actionable: false, reason: 'invalid_status' };
  }
  const envelope = await readSkillVersionEnvelope(userId, proposal.skillId).catch(() => null);
  const current = envelope
    ? envelope.records.find((row) => row.revisionId === envelope.currentRevisionId) || envelope.records[0]
    : undefined;
  const currentVersion = current?.version;
  const base = currentVersion ? { currentVersion } : {};
  if (!proposal.preparedId || !proposal.stagedManifestHash || (!proposal.patch && !(proposal.files?.length))) {
    return { actionable: false, reason: 'legacy_format', ...base };
  }
  try {
    const prepared = readProposalPreparation(userId, proposal.skillId, proposal.id);
    if (prepared.mode !== 'create' && (!envelope || proposal.baseRevisionId !== envelope.currentRevisionId)) {
      return { actionable: false, reason: 'baseline_changed', ...base };
    }
  } catch {
    return { actionable: false, reason: 'invalid_identity', ...base };
  }
  if (proposal.status === 'staged' && !proposal.stagedDir) return { actionable: false, reason: 'staged_missing', ...base };
  if (proposal.status === 'confirmed'
    && !fs.existsSync(path.join(evolutionRoot(userId, proposal.skillId), proposal.id, 'confirmation.json'))) {
    return { actionable: false, reason: 'confirmation_missing', ...base };
  }
  return { actionable: true, ...base };
}

/** Observation-window close-out for an unchanged promoted version. */
export async function markSkillObservationHealthy(userId: string, skillId: string, proposalId: string): Promise<boolean> {
  if (!safeId(userId) || !safeId(skillId) || !safeId(proposalId)) return false;
  const file = path.join(evolutionRoot(userId, skillId), proposalId, 'proposal.json');
  return fileEditLock(file).runExclusive(async () => {
    const proposal = readJson<SkillEvolutionProposal>(file);
    if (!proposal || proposal.schemaVersion !== 1 || proposal.regression !== 'watching') return false;
    writeJson(file, { ...proposal, regression: 'healthy', updatedAt: new Date().toISOString() });
    return true;
  });
}

/** 列出某技能（或该用户全部自建技能）的进化提案，最近的在前。
 *  读口只读，不触发任何评估或写入。 */
export function listSkillEvolutionProposals(
  userId: string,
  options: { skillId?: string; limit?: number } = {},
): SkillEvolutionProposal[] {
  if (!safeId(userId)) return [];
  const root = path.join(userLocalRoot(userId), 'skill-evolution');
  let skillDirs: string[];
  try { skillDirs = fs.readdirSync(root); } catch { return []; }
  const wanted = options.skillId && safeId(options.skillId) ? [options.skillId] : skillDirs;
  const out: SkillEvolutionProposal[] = [];
  for (const skillId of wanted) {
    let proposalDirs: string[];
    try { proposalDirs = fs.readdirSync(path.join(root, skillId)); } catch { continue; }
    for (const proposalId of proposalDirs) {
      const proposal = readJson<SkillEvolutionProposal>(path.join(root, skillId, proposalId, 'proposal.json'));
      if (proposal?.schemaVersion === 1 && typeof proposal.id === 'string') out.push(proposal);
    }
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, Math.max(1, Math.min(options.limit ?? 50, 200)));
}

/** 人工确认有两条通道：对话内卡片（有 host 轮次）与渲染层按钮。
 *  两者都是用户本人确认，区别只在记录方式，不能互相冒充。 */
export interface SkillEvolutionConfirmOptions {
  confirm?: typeof confirmCognitionManagement;
  /** 渲染层按钮已取得的用户确认（时间戳由渲染层在点击后传入）。 */
  rendererAcknowledgement?: { acknowledgedAt: string };
}

/** 人工确认后仍只落 staged：写确认标记，不覆盖 live SKILL.md。 */
export async function confirmSkillEvolution(
  userId: string,
  skillId: string,
  proposalId: string,
  host: { userId: string; cid?: string; turnId?: string; signal?: AbortSignal },
  options: SkillEvolutionConfirmOptions = {},
): Promise<{ confirmed: boolean; reason?: string }> {
  const proposal = readSkillEvolutionProposal(userId, skillId, proposalId);
  if (!proposal || proposal.status !== 'staged' || !proposal.stagedDir) return { confirmed: false, reason: 'proposal is not staged' };
  if (host.userId !== userId) return { confirmed: false, reason: 'confirmation owner mismatch' };
  const confirmedVia: 'dialog' | 'renderer' = options.rendererAcknowledgement ? 'renderer' : 'dialog';
  let interactionId: string | undefined;
  if (options.rendererAcknowledgement) {
    if (!Number.isFinite(Date.parse(options.rendererAcknowledgement.acknowledgedAt))) return { confirmed: false, reason: 'invalid user acknowledgement' };
    interactionId = 'renderer-ack:' + createHash('sha256')
      .update(JSON.stringify([userId, skillId, proposalId, options.rendererAcknowledgement.acknowledgedAt]))
      .digest('hex').slice(0, 24);
  } else {
    const confirm = options.confirm ?? confirmCognitionManagement;
    interactionId = await confirm(host, [
      `技能：${skillId}`,
      `补丁：${proposal.mode === 'create' ? '新技能包' : proposal.patch?.file || ''}`,
      `理由：${proposal.rationale}`,
      '确认后仍只进入 staged 灰度，不覆盖生产正文。',
    ].join('\n'), 'cognition.create.confirm_title');
  }
  if (!interactionId) return { confirmed: false, reason: 'not confirmed' };
  return withProposalOwner(userId, skillId, proposalId, async () => {
    const prepared = readProposalPreparation(userId, skillId, proposalId);
    const stagedDir = path.join(evolutionRoot(userId, skillId), proposalId, 'staged');
    const latest = readSkillEvolutionProposal(userId, skillId, proposalId);
    if (digest(latest) !== digest(proposal) || (await captureSkillTree(stagedDir)).manifestHash !== proposal.stagedManifestHash)
      return { confirmed: false, reason: 'proposal changed before confirmation' };
    const confirmedDir = path.join(path.dirname(stagedDir), 'confirmed');
    fs.rmSync(confirmedDir, { recursive: true, force: true });
    copyDir(stagedDir, confirmedDir);
    writeJson(path.join(path.dirname(stagedDir), 'confirmation.json'), {
      version: SKILL_EVOLUTION_VERSION,
      ownerId: userId, skillId, proposalId, preparedId: prepared.id, manifestHash: proposal.stagedManifestHash,
      interactionId,
      confirmedVia,
      confirmedAt: new Date().toISOString(),
      promotionCeiling: 'staged',
      productionReleaseAllowed: false,
    });
    const updated: SkillEvolutionProposal = { ...proposal, status: 'confirmed', updatedAt: new Date().toISOString() };
    writeJson(path.join(evolutionRoot(userId, skillId), proposalId, 'proposal.json'), updated);
    return { confirmed: true };
  });
}

/** 审批里拒绝一条演进提案：关闭提案并清掉未发布的 staged/confirmed 副本，不动 live 正文。 */
export async function rejectSkillEvolution(
  userId: string,
  skillId: string,
  proposalId: string,
  options: { reason?: string } = {},
): Promise<{ rejected: boolean; reason?: string }> {
  if (!safeId(userId) || !safeId(skillId) || !safeId(proposalId)) return { rejected: false, reason: 'invalid reference' };
  return withProposalOwner(userId, skillId, proposalId, async () => {
    const proposal = readSkillEvolutionProposal(userId, skillId, proposalId);
    if (!proposal) return { rejected: false, reason: 'proposal not found' };
    if (proposal.status !== 'staged' && proposal.status !== 'confirmed') {
      return { rejected: false, reason: 'proposal is already terminal' };
    }
    const root = path.join(evolutionRoot(userId, skillId), proposalId);
    const at = new Date().toISOString();
    const reason = options.reason ? options.reason.trim().slice(0, 500) : '';
    writeJson(path.join(root, 'proposal.json'), {
      ...proposal,
      status: 'rejected',
      rejectedAt: at,
      ...(reason ? { rejectionReason: reason } : {}),
      updatedAt: at,
    });
    fs.rmSync(path.join(root, 'staged'), { recursive: true, force: true });
    fs.rmSync(path.join(root, 'confirmed'), { recursive: true, force: true });
    await writeReviewDecision(userId, {
      targetRef: `skill_evolution:${skillId}:${proposalId}`,
      decisionType: 'reject',
      decision: 'reject_skill_evolution',
      actor: 'user',
      ...(reason ? { reason } : {}),
      idempotencyKey: `skill-evolution-reject:${proposalId}`,
    }).catch(() => log.warn('skill evolution rejection audit degraded', { skillId, proposalId }));
    return { rejected: true };
  });
}

/** Task-time KSTAR evolution: the card grants the approval, so the confirmation
 * is recorded as a system acknowledgement and never as a user action. */
export async function confirmSkillEvolutionForKstarAuto(
  userId: string, skillId: string, proposalId: string,
): Promise<{ confirmed: boolean; reason?: string }> {
  const proposal = readSkillEvolutionProposal(userId, skillId, proposalId);
  if (!proposal || proposal.status !== 'staged' || !proposal.stagedDir) return { confirmed: false, reason: 'proposal is not staged' };
  const prepared = readProposalPreparation(userId, skillId, proposalId);
  if (prepared.source.kind !== 'kstar' || prepared.source.provenance.approvalMode !== 'auto')
    return { confirmed: false, reason: 'automatic confirmation requires task-time auto provenance' };
  return withProposalOwner(userId, skillId, proposalId, async () => {
    const stagedDir = path.join(evolutionRoot(userId, skillId), proposalId, 'staged');
    const latest = readSkillEvolutionProposal(userId, skillId, proposalId);
    if (digest(latest) !== digest(proposal) || (await captureSkillTree(stagedDir)).manifestHash !== proposal.stagedManifestHash)
      return { confirmed: false, reason: 'proposal changed before confirmation' };
    const confirmedDir = path.join(path.dirname(stagedDir), 'confirmed');
    fs.rmSync(confirmedDir, { recursive: true, force: true });
    copyDir(stagedDir, confirmedDir);
    writeJson(path.join(path.dirname(stagedDir), 'confirmation.json'), {
      version: SKILL_EVOLUTION_VERSION,
      ownerId: userId, skillId, proposalId, preparedId: prepared.id, manifestHash: proposal.stagedManifestHash,
      interactionId: `kstar-auto:${proposalId}:${proposal.stagedManifestHash.slice(0, 12)}`,
      confirmedVia: 'kstar-auto',
      confirmedAt: new Date().toISOString(),
      promotionCeiling: 'staged',
      productionReleaseAllowed: false,
    });
    writeJson(path.join(evolutionRoot(userId, skillId), proposalId, 'proposal.json'),
      { ...proposal, status: 'confirmed', updatedAt: new Date().toISOString() });
    return { confirmed: true };
  });
}

export interface SkillEvolutionPromoteOptions {
  /** 测试/宿主注入；默认走 security/sentry-adapter。 */
  scan?: (dir: string) => Promise<{ blocked: boolean; detail?: string }>;
  /** 测试/宿主注入；缺省用配置模型跑一次用例检查。 */
  evalModel?: SkillEvalRunModel;
  modelCandidates?: readonly { provider: string; model: string }[];
}

/** 显式晋升：confirmed 的 staged 补丁经用户再次确认后落 live 正文。
 * 夜间链路止于 staged；任务内即时演进可在同一评估中自动确认并晋升，
 * 落 live 前按 R09 重跑结构与安全复验，只写提案声明的那一个文件。 */
export async function promoteConfirmedSkillEvolution(
  userId: string, skillId: string, proposalId: string,
  acknowledgement: { acknowledgedAt: string }, options: SkillEvolutionPromoteOptions = {},
): Promise<KstarSkillPromotionResult> {
  return publishEvolution(userId, skillId, proposalId, acknowledgement, undefined, options);
}

export interface KstarSkillPromotionInput {
  cardId: string;
  reviewIds: string[];
  /** KSTAR draft grant does not replace this existing explicit user action. */
  acknowledgement?: { acknowledgedAt: string };
}
export interface KstarSkillPromotionResult {
  promoted: boolean; reason?: string; version?: string; revisionId?: string; baseRevisionId?: string;
  eval?: SkillEvalResult;
}
export interface KstarSkillRollbackResult { rolledBack: boolean; reason?: string; version?: string }

function assertConfirmed(userId: string, skillId: string, proposalId: string, prepared: EvolutionPreparation): SkillEvolutionProposal {
  const proposal = readSkillEvolutionProposal(userId, skillId, proposalId);
  if (!proposal || proposal.status !== 'confirmed') throw new Error('proposal is not confirmed');
  if (proposal.id !== proposalId || proposal.ownerId !== userId || proposal.skillId !== skillId || proposal.preparedId !== prepared.id
    || proposal.baseRevisionId !== prepared.baseRevisionId || proposal.baseManifestHash !== prepared.baseline?.manifestHash
    || !proposal.gates?.length || !proposal.gates.every(gate => gate.ok)) throw new Error('evolution proposal binding changed');
  const confirmation = readJson<Record<string, unknown>>(path.join(evolutionRoot(userId, skillId), proposalId, 'confirmation.json'));
  if (!confirmation || confirmation.ownerId !== userId || confirmation.skillId !== skillId || confirmation.proposalId !== proposalId
    || confirmation.preparedId !== prepared.id || confirmation.manifestHash !== proposal.stagedManifestHash
    || !confirmation.interactionId || confirmation.promotionCeiling !== 'staged') throw new Error('confirmation record missing or changed');
  return proposal;
}
function committedVersion(records: SkillVersionRecord[], prepared: EvolutionPreparation, proposalId: string, phase: 'promotion' | 'rollback'): SkillVersionRecord | undefined {
  const matches = records.filter(row => row.source.proposalId === proposalId && row.source.evolutionPhase === phase
    && row.source.evolutionMode === (prepared.source.kind === 'manual' ? 'human' : 'kstar')
    && row.source.baseRevisionId === prepared.baseRevisionId
    && (prepared.source.kind === 'manual' ? row.source.cardId === undefined
      : phase === 'rollback' || row.source.cardId === prepared.source.provenance.cardId
        && digest(row.source.reviewIds) === digest(prepared.source.provenance.reviewIds)));
  if (matches.length > 1) throw new Error('ambiguous evolution commit');
  const record = matches[0];
  if (record && (!record.files || snapshotSkillFiles(record.files).manifestHash !== record.manifestHash
    || !/^[a-f0-9]{64}$/.test(record.treeOwnershipHash || '') || !/^[a-f0-9]{64}$/.test(record.source.draftHash || '')
    || (phase === 'promotion' ? record.operation !== (prepared.mode === 'create' ? 'install' : 'evolution') || record.source.kind !== 'skill_evolution'
      : record.operation !== 'rollback' || record.source.kind !== 'rollback' || (!prepared.baseline || !prepared.baseline.files.every(file => record.files!.some(actual => actual.path === file.path && actual.contentHash === file.contentHash))))))
    throw new Error('invalid actual evolution version receipt');
  return record;
}
async function refreshCurrentOperationBindings(userId: string, skillId: string, record: SkillVersionRecord): Promise<void> {
  await fileEditLock(path.join(customSkillDir(userId, skillId), '.cogseed-version-lock')).runExclusive(async () => {
    const envelope = await readSkillVersionEnvelope(userId, skillId);
    if (envelope.currentRevisionId !== record.revisionId) return;
    const current = envelope.records.find(row => row.revisionId === record.revisionId);
    if (!current || current.manifestHash !== record.manifestHash || current.version !== record.version) throw new Error('current skill version receipt changed');
    // Unrecorded user edits are not authority to refresh a versioned binding.
    let ownership: string;
    try { ownership = skillTreeOwnershipHash(customSkillDir(userId, skillId)); }
    catch { return; } // Unknown live bytes do not grant metadata-write authority.
    if (ownership !== record.treeOwnershipHash) return;
    const { refreshBindingsForSkill } = await import('../recall/skill-binding-service');
    await refreshBindingsForSkill(userId, skillId, current.version, current.revisionId, current.manifestHash!);
  });
}
async function finishPromotion(userId: string, prepared: EvolutionPreparation, proposalId: string, record: SkillVersionRecord): Promise<KstarSkillPromotionResult> {
  const { skillId } = prepared;
  const proposal = readSkillEvolutionProposal(userId, skillId, proposalId);
  if (!proposal || !['confirmed', 'promoted', 'rolled_back'].includes(proposal.status)) throw new Error('proposal is terminal or paused');
  if (proposal.status === 'rolled_back') return { promoted: true, version: record.version, revisionId: record.revisionId, baseRevisionId: prepared.baseRevisionId };
  if (!await getCustomSkillForUser(userId, skillId)) throw new Error('committed skill tree unavailable; recovery cannot rewrite it');
  const root = path.join(evolutionRoot(userId, skillId), proposalId);
  const evalResult = readJson<SkillEvalResult>(path.join(root, 'eval.json'));
  // Actual immutable target/version receipt precedes all derived proposal/card state.
  writeJson(path.join(root, 'promotion.json'), { schemaVersion: 1, ownerId: userId, skillId, proposalId,
    file: proposal.patch?.file || 'SKILL.md', source: record.source, version: record.version, revisionId: record.revisionId,
    manifestHash: record.manifestHash, treeOwnershipHash: record.treeOwnershipHash,
    baseRevisionId: prepared.baseRevisionId, baseManifestHash: prepared.baseline?.manifestHash,
    ...(evalResult ? { eval: evalResult } : {}), acknowledgedAt: record.source.acknowledgedAt,
    production_release_allowed: false, promotedAt: record.at });
  await refreshCurrentOperationBindings(userId, skillId, record);
  writeJson(path.join(root, 'proposal.json'), { ...proposal, status: 'promoted',
    ...(prepared.source.kind === 'kstar' ? { cardId: prepared.source.provenance.cardId, reviewIds: prepared.source.provenance.reviewIds } : {}),
    promotedVersion: record.version, promotedRevisionId: record.revisionId, promotedManifestHash: record.manifestHash,
    ...(evalResult ? { eval: evalResult } : {}),
    promotionMode: prepared.source.kind === 'manual' ? 'human' : 'kstar',
    ...(prepared.source.kind === 'kstar' ? {
      regression: 'watching',
      promotedAt: record.at,
      watchUntil: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    } : {}), updatedAt: new Date().toISOString() });
  await writeReviewDecision(userId, { targetRef: `skill_evolution:${skillId}:${proposalId}`, decisionType: 'accept',
    decision: 'promote_skill_evolution',
    actor: readJson<Record<string, unknown>>(path.join(root, 'confirmation.json'))?.confirmedVia === 'kstar-auto' ? 'system' : 'user',
    modifiedContent: JSON.stringify({ version: record.version, revisionId: record.revisionId }),
    idempotencyKey: `skill-evolution-promote:${proposalId}:${record.revisionId}` }).catch(() => log.warn('skill evolution promotion audit degraded', { skillId, proposalId }));
  return { promoted: true, version: record.version, revisionId: record.revisionId, baseRevisionId: prepared.baseRevisionId,
    ...(evalResult ? { eval: evalResult } : {}) };
}
interface SkillPublicationSnapshot {
  proposal: SkillEvolutionProposal;
  confirmedDir: string;
  target: SkillTreeSnapshot;
  confirmationHash: string;
  guard: (phase?: 'before_swap' | 'after_swap') => Promise<void>;
}
type SkillPublicationAdmission = { kind: 'committed'; result: KstarSkillPromotionResult }
  | { kind: 'evaluate'; snapshot: SkillPublicationSnapshot };

async function publishEvolution(userId: string, skillId: string, proposalId: string,
  acknowledgement: { acknowledgedAt: string } | undefined, kstar: KstarSkillPromotionInput | undefined,
  options: SkillEvolutionPromoteOptions): Promise<KstarSkillPromotionResult> {
  try {
    if (!acknowledgement || typeof acknowledgement.acknowledgedAt !== 'string' || !Number.isFinite(Date.parse(acknowledgement.acknowledgedAt)))
      throw new Error('explicit user acknowledgement is required');
    const acknowledgedAt = acknowledgement.acknowledgedAt;
    const prepared = readProposalPreparation(userId, skillId, proposalId);
    if (kstar && (prepared.source.kind !== 'kstar' || kstar.cardId !== prepared.source.provenance.cardId
      || digest(kstar.reviewIds) !== digest(prepared.source.provenance.reviewIds))) throw new Error('KSTAR publication source mismatch');
    const admission = await withEvolutionSource(userId, prepared.source, () => withProposalOwner<SkillPublicationAdmission>(userId, skillId, proposalId, async () => {
      if (prepared.mode !== 'create') assertSelfBuilt(userId, skillId);
      await assertSource(userId, prepared.source);
      // Resolve an actual commit before any new scan/eval dispatch.
      await recoverSkillVersionMutations(userId, skillId);
      const envelope = await readSkillVersionEnvelope(userId, skillId);
      const previousCommit = committedVersion(envelope.records, prepared, proposalId, 'promotion');
      if (previousCommit) return { kind: 'committed', result: await finishPromotion(userId, prepared, proposalId, previousCommit) };
      if (fs.existsSync(path.join(evolutionRoot(userId, skillId), proposalId, 'promotion.json'))
        || readSkillEvolutionProposal(userId, skillId, proposalId)?.status === 'promoted') throw new Error('actual committed version unavailable; cannot publish again');
      if (prepared.mode === 'create') assertCustomSkillIdAvailableForUser(userId, skillId);
      else assertSelfBuilt(userId, skillId);
      await assertSource(userId, prepared.source);
      if (prepared.mode !== 'create' && !envelope.records.some(row => row.revisionId === prepared.baseRevisionId && row.manifestHash === prepared.baseline.manifestHash))
        throw new Error('initial baseline version unavailable');
      const proposal = assertConfirmed(userId, skillId, proposalId, prepared);
      const confirmedDir = path.join(evolutionRoot(userId, skillId), proposalId, 'confirmed');
      const target = await captureSkillTree(confirmedDir);
      if (target.manifestHash !== proposal.stagedManifestHash) throw new Error('confirmed content changed');
      const confirmationFile = path.join(evolutionRoot(userId, skillId), proposalId, 'confirmation.json');
      const confirmationHash = digest(fs.readFileSync(confirmationFile, 'utf8'));
      const proposalHash = digest(proposal);
      const guard = async (phase: 'before_swap' | 'after_swap' = 'before_swap') => {
        if (prepared.mode === 'create') {
          // The custom target legitimately exists after swap. The writer retains
          // its marketplace-only check through admission and version append.
          if (phase === 'before_swap') assertCustomSkillIdAvailableForUser(userId, skillId);
        } else assertSelfBuilt(userId, skillId);
        await assertSource(userId, prepared.source);
        if (digest(readProposalPreparation(userId, skillId, proposalId)) !== digest(prepared)
          || digest(assertConfirmed(userId, skillId, proposalId, prepared)) !== proposalHash
          || digest(fs.readFileSync(confirmationFile, 'utf8')) !== confirmationHash
          || (await captureSkillTree(confirmedDir)).manifestHash !== target.manifestHash) throw new Error('evolution source or confirmation changed during scan or eval');
      };
      if (!(proposal.files ? validateMaterializedSkillPackage(confirmedDir) : validateSkillDir(confirmedDir)).ok) throw new Error('structure re-verification failed');
      const security = await (options.scan ?? defaultScan)(confirmedDir);
      if (security.blocked) throw new Error('security re-verification blocked');
      await guard();
      return { kind: 'evaluate', snapshot: { proposal, confirmedDir, target, confirmationHash, guard } };
    }));
    if (admission.kind === 'committed') return admission.result;
    const { proposal, confirmedDir, target, confirmationHash, guard } = admission.snapshot;
    // No transition/grant/source/proposal/skill owner crosses model work. Normal
    // pause/revoke APIs can commit while eval waits; they are revalidated below.
    const evalResult = await runSkillEvals({ userId, skillId, dir: confirmedDir,
      ...(options.evalModel ? { runModel: options.evalModel } : {}),
      ...(options.modelCandidates?.length ? { modelCandidates: options.modelCandidates } : {}) });
    // Reacquire in the established order: transition -> grant/sources ->
    // proposal -> skill mutation -> version store. Never invert via a held proposal.
    return await withEvolutionSource(userId, prepared.source, () => withProposalOwner(userId, skillId, proposalId, async () => {
      if (prepared.mode !== 'create') assertSelfBuilt(userId, skillId);
      await assertSource(userId, prepared.source);
      await recoverSkillVersionMutations(userId, skillId);
      const envelope = await readSkillVersionEnvelope(userId, skillId);
      const concurrentCommit = committedVersion(envelope.records, prepared, proposalId, 'promotion');
      if (concurrentCommit) return finishPromotion(userId, prepared, proposalId, concurrentCommit);
      await guard();
      writeJson(path.join(evolutionRoot(userId, skillId), proposalId, 'eval.json'), evalResult);
      // KSTAR still requires passed evals; human publication retains its explicit escape hatch.
      if (prepared.source.kind === 'kstar' && evalResult.status !== 'passed') {
        writeJson(path.join(evolutionRoot(userId, skillId), proposalId, 'proposal.json'), { ...proposal, eval: evalResult, updatedAt: new Date().toISOString() });
        return { promoted: false, reason: `eval_not_passed:${evalResult.status}` };
      }
      const source: SkillVersionSource = { kind: 'skill_evolution', proposalId, baseRevisionId: prepared.baseRevisionId, acknowledgedAt,
        evolutionMode: prepared.source.kind === 'manual' ? 'human' : 'kstar', evolutionPhase: 'promotion',
        draftHash: target.manifestHash, runId: 'ack-' + digest({ userId, skillId, proposalId, confirmationHash, acknowledgedAt }), ...(prepared.source.kind === 'kstar'
          ? { cardId: prepared.source.provenance.cardId, reviewIds: prepared.source.provenance.reviewIds } : {}) };
      const result = await applySkillTreeVersion({ userId, skillId, files: target.files, operation: prepared.mode === 'create' ? 'install' : 'evolution', source,
        ...(prepared.mode === 'create' ? { requireAbsent: true, expectedCurrentRevisionId: prepared.expectedCurrentRevisionId,
          extraMetadata: { cognition_owned: true, cognition_source: 'formed' } }
          : { expectedManifestHash: prepared.baseline.manifestHash, expectedCurrentRevisionId: prepared.baseRevisionId,
            expectedTreeOwnershipHash: prepared.treeOwnershipHash }), preserveCommittedVersion: true, beforeMutation: guard });
      return finishPromotion(userId, prepared, proposalId, result.record);
    }));
  } catch (error) { return { promoted: false, reason: (error as Error).message }; }
}

/** Reconcile existing actual commits only. No acknowledgement, new mutation or model dispatch.
 * The Task4A owner validates preparation/source and uses its existing journal/version receipts. */
export async function reconcileSkillEvolutionForKstar(userId: string, skillId: string, proposalId: string,
  input: Pick<KstarSkillPromotionInput, 'cardId' | 'reviewIds'>): Promise<KstarSkillPromotionResult | null> {
  const prepared = readProposalPreparation(userId, skillId, proposalId);
  if (prepared.source.kind !== 'kstar' || input.cardId !== prepared.source.provenance.cardId
    || digest(input.reviewIds) !== digest(prepared.source.provenance.reviewIds)) throw new Error('KSTAR publication source mismatch');
  return withEvolutionSource(userId, prepared.source, () => withProposalOwner(userId, skillId, proposalId, async () => {
    if (prepared.mode !== 'create') assertSelfBuilt(userId, skillId);
    await assertSource(userId, prepared.source);
    await recoverSkillVersionMutations(userId, skillId);
    const envelope = await readSkillVersionEnvelope(userId, skillId);
    const commit = committedVersion(envelope.records, prepared, proposalId, 'promotion');
    if (commit) return finishPromotion(userId, prepared, proposalId, commit);
    const proposal = readSkillEvolutionProposal(userId, skillId, proposalId);
    if (proposal?.status === 'promoted') throw new Error('actual committed version unavailable');
    return null;
  }));
}

export async function promoteSkillEvolutionForKstar(userId: string, skillId: string, proposalId: string,
  input: KstarSkillPromotionInput, options: SkillEvolutionPromoteOptions = {}): Promise<KstarSkillPromotionResult> {
  return publishEvolution(userId, skillId, proposalId, input.acknowledgement, input, options);
}

async function finishRollback(userId: string, prepared: EvolutionPreparation, proposalId: string,
  promoted: SkillVersionRecord, record: SkillVersionRecord, reason: string): Promise<KstarSkillRollbackResult> {
  const { skillId } = prepared;
  const proposal = readSkillEvolutionProposal(userId, skillId, proposalId);
  if (!proposal || !['promoted', 'rolled_back'].includes(proposal.status)) throw new Error('proposal is not a promoted evolution');
  const root = path.join(evolutionRoot(userId, skillId), proposalId);
  if (!await getCustomSkillForUser(userId, skillId)) throw new Error('committed rollback tree unavailable; recovery cannot rewrite it');
  writeJson(path.join(root, 'rollback.json'), { schemaVersion: 1, ownerId: userId, skillId, proposalId,
    source: record.source, restoredFromVersion: promoted.revisionId, version: record.version, revisionId: record.revisionId,
    manifestHash: record.manifestHash, reason: reason.slice(0, 2_000), rolledBackAt: record.at });
  await refreshCurrentOperationBindings(userId, skillId, record);
  writeJson(path.join(root, 'proposal.json'), { ...proposal, status: 'rolled_back', regression: 'rolled_back', updatedAt: new Date().toISOString() });
  await writeReviewDecision(userId, { targetRef: `skill_evolution:${skillId}:${proposalId}`, decisionType: 'reject',
    decision: 'rollback_skill_evolution', actor: 'system', reason: reason.slice(0, 2_000),
    idempotencyKey: `skill-evolution-rollback:${proposalId}:${record.revisionId}` }).catch(() => log.warn('skill evolution rollback audit degraded', { skillId, proposalId }));
  return { rolledBack: true, version: record.version };
}

async function finishCreationRollback(userId: string, skillId: string, proposalId: string,
  promoted: SkillVersionRecord, reason: string): Promise<KstarSkillRollbackResult> {
  const root = path.join(evolutionRoot(userId, skillId), proposalId);
  const proposal = readSkillEvolutionProposal(userId, skillId, proposalId);
  if (!proposal || !['promoted', 'rolled_back'].includes(proposal.status)) throw new Error('proposal is not a promoted creation');
  await fileEditLock(path.join(customSkillDir(userId, skillId), '.cogseed-version-lock')).runExclusive(async () => {
    if (await getCustomSkillForUser(userId, skillId)) return;
    await editCognitionDocument(userId, doc => {
      const record = doc.ontology?.records[skillReferenceId(skillId)];
      if (!record || record.kind !== 'reference' || record.status === 'archived') return false;
      const at = new Date().toISOString();
      doc.ontology!.records[record.id] = { ...record, status: 'archived', version: record.version + 1, updatedAt: at };
      doc.updatedAt = at;
    });
  });
  writeJson(path.join(root, 'rollback.json'), { schemaVersion: 1, ownerId: userId, skillId, proposalId,
    restoredFromVersion: promoted.revisionId, version: promoted.version, reason: reason.slice(0, 2_000), rolledBackAt: new Date().toISOString() });
  writeJson(path.join(root, 'proposal.json'), { ...proposal, status: 'rolled_back', regression: 'rolled_back', updatedAt: new Date().toISOString() });
  await writeReviewDecision(userId, { targetRef: `skill_evolution:${skillId}:${proposalId}`, decisionType: 'reject',
    decision: 'rollback_skill_creation', actor: 'system', reason: reason.slice(0, 2_000),
    idempotencyKey: `skill-creation-rollback:${proposalId}:${promoted.revisionId}` }).catch(() => log.warn('skill creation rollback audit degraded', { skillId, proposalId }));
  return { rolledBack: true, version: promoted.version };
}

/** Existing actual rollback only: never selects a proposal or invokes the tree writer.
 * The source/target caller must already hold its durable regression binding. */
export async function reconcileSkillEvolutionRollbackForKstar(userId: string, skillId: string, proposalId: string,
  input: { promotedRevisionId: string; reason: string }): Promise<KstarSkillRollbackResult | null> {
  const prepared = readProposalPreparation(userId, skillId, proposalId);
  return withEvolutionSource(userId, prepared.source, () => withProposalOwner(userId, skillId, proposalId, async () => {
    const envelope = await readSkillVersionEnvelope(userId, skillId);
    const promoted = committedVersion(envelope.records, prepared, proposalId, 'promotion');
    if (!promoted || promoted.revisionId !== input.promotedRevisionId) throw new Error('promoted evolution binding changed');
    if (prepared.mode === 'create') {
      const retired = await retireCreatedSkillTreeVersion({ userId, skillId, proposalId, promoted, reason: input.reason, receiptsOnly: true });
      return retired ? finishCreationRollback(userId, skillId, proposalId, promoted, input.reason) : null;
    }
    const record = committedVersion(envelope.records, prepared, proposalId, 'rollback');
    if (!record) return null;
    await recoverSkillVersionMutations(userId, skillId);
    return finishRollback(userId, prepared, proposalId, promoted, record, input.reason);
  }));
}

/** Automatic regression rollback owns only the exact actual promoted tree.
 * Recovery resolves immutable version/source receipts before another write. */
export async function rollbackSkillEvolutionForKstar(userId: string, skillId: string, proposalId: string,
  reason: string): Promise<KstarSkillRollbackResult> {
  try {
    const prepared = readProposalPreparation(userId, skillId, proposalId);
    return await withEvolutionSource(userId, prepared.source, () => withProposalOwner(userId, skillId, proposalId, async () => {
      await recoverSkillVersionMutations(userId, skillId);
      const envelope = await readSkillVersionEnvelope(userId, skillId);
      const promoted = committedVersion(envelope.records, prepared, proposalId, 'promotion');
      if (!promoted) throw new Error('actual promoted version unavailable');
      const proposal = readSkillEvolutionProposal(userId, skillId, proposalId);
      if (!proposal || !['promoted', 'rolled_back'].includes(proposal.status)) throw new Error('proposal is not a promoted evolution');
      if (prepared.mode === 'create') {
        await retireCreatedSkillTreeVersion({ userId, skillId, proposalId, promoted, reason });
        return finishCreationRollback(userId, skillId, proposalId, promoted, reason);
      }
      let record = committedVersion(envelope.records, prepared, proposalId, 'rollback');
      const root = path.join(evolutionRoot(userId, skillId), proposalId);
      if (!record) {
        if (proposal.status === 'rolled_back' || fs.existsSync(path.join(root, 'rollback.json'))) throw new Error('actual rollback version unavailable; cannot write again');
        const guard = async () => {
          assertSelfBuilt(userId, skillId);
          const latest = readSkillEvolutionProposal(userId, skillId, proposalId);
          if (!latest || latest.status !== 'promoted' || latest.promotedRevisionId !== promoted.revisionId
            || latest.promotedVersion !== promoted.version || latest.promotedManifestHash !== promoted.manifestHash)
            throw new Error('promoted evolution binding changed');
        };
        // No generic rollback pre-image path: it can bless later edits as authority.
        const result = await applySkillTreeVersion({ userId, skillId, files: prepared.baseline.files, operation: 'rollback',
          source: { kind: 'rollback', proposalId, baseRevisionId: prepared.baseRevisionId, restoredFromVersion: promoted.revisionId,
            evolutionMode: prepared.source.kind === 'manual' ? 'human' : 'kstar', evolutionPhase: 'rollback', draftHash: prepared.baseline.manifestHash },
          expectedManifestHash: promoted.manifestHash, expectedCurrentRevisionId: promoted.revisionId,
          expectedTreeOwnershipHash: promoted.treeOwnershipHash, preserveCommittedVersion: true, beforeMutation: guard });
        record = result.record;
      }
      return finishRollback(userId, prepared, proposalId, promoted, record, reason);
    }));
  } catch (error) { return { rolledBack: false, reason: (error as Error).message }; }
}
