/** Host-owned milestone verification. Receipts are bounded by declared evidence,
 * bound to the owning task/session/root, and rechecked under the task-file lock.
 * A file existing at terminal time alone never proves this task delivered it.
 */
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import type { CogSeedJoinedTask } from './coordinator';
import type { CogSeedMilestone, CogSeedMilestoneReceipt, CogSeedTaskRecord } from './types';
export type MilestoneStatus = 'pending' | 'running' | 'verified' | 'incomplete';

export interface MilestoneEvidence {
  id: string;
  goal: string;
  requiredEvidence: readonly string[];
  receiptRefs: readonly string[];
  status: MilestoneStatus;
}

/**
 * Only the host may move a milestone to `verified`, and only when every
 * required evidence id is actually present. A successful tool run is not
 * evidence by itself; missing fields never become verified.
 */
export function verifyMilestone(
  milestone: MilestoneEvidence,
  availableEvidence: ReadonlySet<string>,
): MilestoneEvidence {
  const missing = milestone.requiredEvidence.filter(id => !availableEvidence.has(id));
  if (milestone.requiredEvidence.length === 0) {
    // No declared acceptance: a host check cannot invent one.
    return { ...milestone, status: milestone.status === 'running' ? 'incomplete' : milestone.status };
  }
  if (missing.length) {
    return { ...milestone, status: 'incomplete' };
  }
  return { ...milestone, status: 'verified', receiptRefs: [...new Set([...milestone.receiptRefs, ...milestone.requiredEvidence])] };
}

/** Legacy records without status/requiredEvidence keep their old semantics. */
export interface MilestoneFileCheck {
  milestoneId: string;
  missing: string[];
}

/**
 * Host-side evidence check for file milestones. Required evidence entries are
 * paths relative to the task working directory; absolute paths and `..` are
 * rejected at declaration time and re-checked here.
 */
export async function checkMilestoneFiles(
  workingDir: string,
  milestones: readonly { id: string; requiredEvidence: readonly string[] }[],
): Promise<MilestoneFileCheck[]> {
  const checks: MilestoneFileCheck[] = [];
  for (const milestone of milestones) {
    const missing: string[] = [];
    for (const relative of milestone.requiredEvidence) {
      if (!await fileVersion(workingDir, relative)) missing.push(relative);
    }
    if (missing.length) checks.push({ milestoneId: milestone.id, missing });
  }
  return checks;
}

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function safeRelative(entry: string): boolean {
  return !!entry && entry.length <= 4096 && !entry.includes('\0') && !entry.startsWith('join:')
    && !path.isAbsolute(entry) && !path.win32.isAbsolute(entry)
    && !entry.split(/[\\/]/).includes('..');
}

/** Hash via an open handle so large deliverables do not become a memory copy.
 * The before/after metadata and realpath checks reject replacements mid-check.
 */
async function fileVersion(workingDir: string, entry: string): Promise<{ realPath: string; version: string } | null> {
  if (!workingDir || !safeRelative(entry)) return null;
  const root = path.resolve(workingDir);
  const candidate = path.resolve(root, entry);
  if (!inside(root, candidate)) return null;
  try {
    const realRoot = await fs.realpath(root);
    const realPath = await fs.realpath(candidate);
    if (!inside(realRoot, realPath)) return null;
    const candidateStat = await fs.stat(realPath);
    if (!candidateStat.isFile() || candidateStat.size <= 0) return null;
    const handle = await fs.open(realPath, 'r');
    try {
      const before = await handle.stat({ bigint: true });
      if (!before.isFile() || before.size <= 0n) return null;
      const stamp = (stat: typeof before) => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
      const hash = createHash('sha256');
      for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
      const after = await handle.stat({ bigint: true });
      const current = await fs.stat(candidate, { bigint: true });
      if (stamp(before) !== stamp(after) || stamp(after) !== stamp(current)
        || await fs.realpath(candidate) !== realPath || await fs.realpath(root) !== realRoot) return null;
      return { realPath, version: `${stamp(after)}:${hash.digest('hex')}` };
    } finally { await handle.close(); }
  } catch { return null; }
}

/** Declaration-time validation: bounded, unique, relative evidence paths. */
export function parseMilestones(raw: unknown): Array<{ id: string; goal: string; requiredEvidence: string[] }> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 16) throw new Error('invalid milestones');
  const seen = new Set<string>();
  return raw.map((item) => {
    if (!item || typeof item !== 'object') throw new Error('invalid milestones');
    const value = item as { id?: unknown; goal?: unknown; requiredEvidence?: unknown };
    const id = typeof value.id === 'string' ? value.id.trim() : '';
    if (!id || id.length > 80 || seen.has(id)) throw new Error('invalid milestones');
    seen.add(id);
    const evidence = Array.isArray(value.requiredEvidence) ? value.requiredEvidence : [];
    if (!evidence.length || evidence.length > 8) throw new Error('invalid milestones');
    const requiredEvidence = evidence.map((entry) => {
      if (typeof entry !== 'string') throw new Error('invalid milestones');
      const cleaned = entry.trim();
      if (cleaned.startsWith('join:') ? !/^join:cogseed-task-[A-Za-z0-9_-]+$/.test(cleaned) : !safeRelative(cleaned)) {
        throw new Error('invalid milestones');
      }
      return cleaned;
    });
    return { id, goal: typeof value.goal === 'string' ? value.goal.slice(0, 240) : '', requiredEvidence };
  });
}

export function normalizeMilestone(raw: unknown): MilestoneEvidence | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Partial<MilestoneEvidence>;
  if (typeof value.id !== 'string' || !value.id) return null;
  const status = value.status === 'pending' || value.status === 'running' || value.status === 'verified' || value.status === 'incomplete'
    ? value.status : 'pending';
  return {
    id: value.id,
    goal: typeof value.goal === 'string' ? value.goal : '',
    requiredEvidence: Array.isArray(value.requiredEvidence) ? value.requiredEvidence.filter((id): id is string => typeof id === 'string') : [],
    receiptRefs: Array.isArray(value.receiptRefs) ? value.receiptRefs.filter((id): id is string => typeof id === 'string') : [],
    status,
  };
}

export interface MilestoneEvidenceUpdate {
  /** Absolute or workspace-relative paths confirmed as delivered. */
  files?: readonly string[];
  /** Actual coordinator response; requested ids and result prose are never evidence. */
  joinedTasks?: readonly CogSeedJoinedTask[];
  /** @deprecated Bare ids are insufficient evidence and are ignored. */
  joinedTaskIds?: readonly string[];
}

/** A coordinator has already validated and normalized this structured object.
 * Recheck its bounded shape here rather than treating truthiness as validation.
 */
function validJoinedTask(task: CogSeedJoinedTask): boolean {
  const result = task.structured;
  const strings = (value: unknown, max: number) => Array.isArray(value) && value.length <= max
    && value.every(item => typeof item === 'string' && item.length <= 4096);
  return /^cogseed-task-[A-Za-z0-9_-]+$/.test(task.taskId)
    && task.status === 'completed' && !task.errorCode && !task.timedOut && !task.structuredError
    && typeof task.updatedAt === 'string' && Number.isFinite(Date.parse(task.updatedAt))
    && !!result && result.status === 'completed'
    && typeof result.summary === 'string' && result.summary.length <= 2000
    && strings(result.files, 20) && strings(result.openQuestions, 10)
    && (result.nextStep === undefined || (typeof result.nextStep === 'string' && result.nextStep.length <= 2000));
}

async function refreshMilestones(task: CogSeedTaskRecord, evidence: MilestoneEvidenceUpdate): Promise<CogSeedMilestone[]> {
  const root = task.workingDir ? path.resolve(task.workingDir) : '';
  const delivered = new Set((evidence.files ?? []).filter(file => typeof file === 'string' && file.length <= 4096)
    .map(file => path.resolve(root || '.', file)));
  const joined = new Map((evidence.joinedTasks ?? []).map(child => [child.taskId, child]));
  const milestones: CogSeedMilestone[] = [];
  for (const milestone of task.milestones ?? []) {
    const receipts: CogSeedMilestoneReceipt[] = [];
    for (const entry of milestone.requiredEvidence) {
      const prior = milestone.receipts?.find(receipt => receipt.evidenceId === entry
        && receipt.taskId === task.taskId && receipt.runtimeSessionId === task.runtimeSessionId && receipt.workingDir === root);
      if (entry.startsWith('join:')) {
        const child = joined.get(entry.slice(5));
        if (child) {
          if (validJoinedTask(child)) receipts.push({ evidenceId: entry, taskId: task.taskId,
            runtimeSessionId: task.runtimeSessionId, workingDir: root, kind: 'join',
            version: createHash('sha256').update(JSON.stringify([child.updatedAt, child.structured])).digest('hex') });
        } else if (prior?.kind === 'join') receipts.push(prior);
        continue;
      }
      const current = await fileVersion(root, entry);
      if (!current) continue;
      if (delivered.has(path.resolve(root, entry))) {
        receipts.push({ evidenceId: entry, taskId: task.taskId, runtimeSessionId: task.runtimeSessionId,
          workingDir: root, kind: 'file', ...current });
      } else if (prior?.kind === 'file' && prior.version === current.version && prior.realPath === current.realPath) {
        receipts.push(prior);
      }
    }
    const verified = milestone.requiredEvidence.length > 0
      && milestone.requiredEvidence.every(entry => receipts.some(receipt => receipt.evidenceId === entry));
    const { verifiedAt: previousVerifiedAt, ...rest } = milestone;
    milestones.push({ ...rest, receipts,
      status: verified ? 'verified' : milestone.status === 'verified' ? 'incomplete' : milestone.status ?? 'pending',
      ...(verified ? { verifiedAt: previousVerifiedAt ?? new Date().toISOString() } : {}),
    });
  }
  return milestones;
}

/** Apply host receipts and revalidate earlier versions atomically with task writes. */
export async function applyMilestoneEvidence(
  userId: string,
  requestId: string,
  evidence: MilestoneEvidenceUpdate,
): Promise<void> {
  await reconcileMilestoneEvidence(userId, requestId, evidence);
}

/** Terminal uses the same receipt contract as intermediate host updates.
 * join evidence is durable structured evidence, never a filesystem path.
 */
export async function reconcileMilestoneEvidence(
  userId: string,
  requestId: string,
  evidence: MilestoneEvidenceUpdate = {},
): Promise<MilestoneFileCheck[]> {
  const { readCogSeedTaskByRequestId, updateCogSeedTask } = await import('./task-store');
  const task = await readCogSeedTaskByRequestId(userId, requestId);
  if (!task) throw new Error('milestone task unavailable');
  if (!task.milestones?.length) return [];
  const updated = await updateCogSeedTask(userId, task.taskId, async current => ({
    ...current, milestones: await refreshMilestones(current, evidence),
  }));
  return (updated.milestones ?? []).flatMap(milestone => {
    const missing = milestone.requiredEvidence.filter(entry => !milestone.receipts?.some(receipt => receipt.evidenceId === entry));
    return missing.length || milestone.status !== 'verified' ? [{ milestoneId: milestone.id, missing }] : [];
  });
}
