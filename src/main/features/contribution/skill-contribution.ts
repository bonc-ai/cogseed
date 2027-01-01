/**
 * Skill contribution flow — start, complete, recheck, confirm, submit, preview
 * file read. This is the Skill adapter around the shared state machine in
 * `flow.ts`, mirroring `agent-contribution.ts`.
 *
 * External capabilities (identity, terms, transport, account-scoped stores, ids)
 * are injected at the IPC composition root so tests need not boot Electron.
 */
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';

import { createLogger } from '../../logger';
import {
  admitContribution, toUploadableIssue, type ContributionAdmission,
} from './admission';
import {
  inspectCompletion, applyCompletion, applySecurityQuestionnaire, type SecurityQuestionnaire,
} from './completion';
import { buildPreview, checkLimits } from './preview';
import {
  createStaging, cleanupOrphanedStaging, type ContributionStaging,
} from './staging';
import {
  createSession, getSession, invalidate, type ContributionSession,
} from './session';
import {
  declareOrigin, confirmMaintenance, acceptTerms, isOriginType, parseManualForkedFrom,
  prefillOrigin, missingDeclarations, termsStale,
} from './declarations';
import { buildPackage } from './package';
import { buildSubmissionUploadManifest, submissionMetadata } from './upload-manifest';
import { isHigherSemVer, parseSemVer } from './version';
import { contributionTarget } from './store';
import type { IdentityGateResult } from './identity';
import type { TermsState } from './terms';
import type { PackageLimits } from './agent-package-rules';
import {
  confirmContributionPreview, submitConfirmedContribution,
  type ConfirmResult, type SubmitResult,
} from './flow';

const log = createLogger('contribution/skill');

export interface SkillContributionDeps {
  gateIdentity: (uid: string) => Promise<IdentityGateResult>;
  fetchTerms: () => Promise<TermsState>;
  createSubmission: (userId: string, args: {
    idempotencyKey: string;
    manifest: Record<string, unknown>;
    packageBytes: Buffer;
    signal?: AbortSignal;
  }) => Promise<unknown>;
  contributionTarget: (userId: string, accountId: string, contentId: string) => {
    currentVersion: string; pendingSubmissionId: string | null;
  } | null;
  localSkillUuid: (userId: string, accountId: string, skillId: string) => string;
  clientVersion: () => string;
  newIdempotencyKey: () => string;
  limits?: Readonly<PackageLimits>;
}

/** Renderer-safe admission projection: never leaks the offending raw snippet. */
export function renderableAdmission(a: ContributionAdmission) {
  return {
    outcome: a.outcome,
    reason: a.reason ?? null,
    ...(a.componentsBlocking ? { componentsBlocking: a.componentsBlocking } : {}),
    issues: a.report.violations.map(toUploadableIssue),
    components: {
      ruleset: a.components.ruleset,
      sentry: a.components.sentry,
      declaration: a.components.declaration,
      ontologyVersion: a.components.ontologyVersion,
    },
    scan: a.scan ? {
      outcome: a.scan.outcome,
      recommendation: a.scan.recommendation ?? null,
      rulesDegraded: a.scan.rulesDegraded === true,
      isolated: a.scan.isolated,
      instructionRisk: a.scan.instructionRisk?.status ?? null,
    } : null,
    declaration: a.declaration ? {
      outcome: a.declaration.outcome,
      reason: a.declaration.reason ?? null,
      findings: a.declaration.findings,
    } : null,
  };
}

/** Admission + completion + (only when passed) preview. */
export async function evaluateSkillStaging(staging: ContributionStaging) {
  const admission = await admitContribution(staging);
  const completion = inspectCompletion(staging);
  const preview = admission.outcome === 'pass' ? buildPreview(staging) : null;
  return {
    admission,
    payload: {
      admission: renderableAdmission(admission),
      completion,
      preview: preview ? { ...preview, limits: checkLimits(preview) } : null,
    },
  };
}

export type SkillStartPayload = {
  skill_id?: unknown;
  defer_check?: unknown;
};

export async function startSkillContribution(uid: string, payload: SkillStartPayload, deps: SkillContributionDeps) {
  const skillId = typeof payload?.skill_id === 'string' ? payload.skill_id.trim() : '';
  if (!skillId) throw new Error('missing skill_id');

  // Identity gate before staging: a signed-out user should never leave a copy.
  const identity = await deps.gateIdentity(uid);
  if (identity.outcome !== 'ready') return { identity, token: null };

  cleanupOrphanedStaging(uid);
  const staging = await createStaging(uid, skillId);
  const session = createSession(uid, staging);
  const originPrefill = prefillOrigin(staging);
  if (originPrefill.locked && originPrefill.forked_from) {
    session.declarations.origin = declareOrigin('derived_from_hub', '', originPrefill.forked_from);
  }
  if (payload?.defer_check === true) {
    return {
      identity,
      token: session.token,
      originPrefill,
      declarations: session.declarations,
      admission: { outcome: 'pending', issues: [] },
      completion: inspectCompletion(staging),
      preview: null,
    };
  }
  const { admission, payload: out } = await evaluateSkillStaging(staging);
  session.admission = admission;
  log.info('contribution started', { token: session.token, outcome: admission.outcome });
  return {
    identity,
    token: session.token,
    originPrefill,
    declarations: session.declarations,
    ...out,
  };
}

export async function completeSkillContribution(
  uid: string, token: string,
  payload: {
    name?: unknown; description?: unknown; version?: unknown;
    security_manifest?: unknown; security_declaration?: unknown;
  },
  deps: SkillContributionDeps,
) {
  const session = getSession(uid, token);
  if (!session) throw new Error('session not found');

  applyCompletion(session.staging, {
    ...(typeof payload.name === 'string' ? { name: payload.name } : {}),
    ...(typeof payload.description === 'string' ? { description: payload.description } : {}),
    ...(typeof payload.version === 'string' ? { version: payload.version } : {}),
    ...(typeof payload.security_manifest === 'string' ? { security_manifest: payload.security_manifest } : {}),
  });
  if (payload.security_declaration !== undefined) {
    if (!payload.security_declaration || typeof payload.security_declaration !== 'object'
      || Array.isArray(payload.security_declaration)) throw new Error('invalid security_declaration');
    const identity = await deps.gateIdentity(uid);
    if (identity.outcome !== 'ready' || !identity.displayName) throw new Error(identity.reason || 'identity unavailable');
    applySecurityQuestionnaire(
      session.staging,
      payload.security_declaration as Partial<SecurityQuestionnaire>,
      identity.displayName,
    );
  }
  invalidate(session);

  const { admission, payload: out } = await evaluateSkillStaging(session.staging);
  session.admission = admission;
  return out;
}

export async function recheckSkillContribution(uid: string, token: string) {
  const session = getSession(uid, token);
  if (!session) throw new Error('session not found');
  invalidate(session);
  const { admission, payload: out } = await evaluateSkillStaging(session.staging);
  session.admission = admission;
  return out;
}

export async function declareSkillContribution(
  uid: string, token: string,
  payload: { kind?: unknown; origin_type?: unknown; note?: unknown; forked_from?: unknown },
  deps: SkillContributionDeps,
) {
  const session = getSession(uid, token);
  if (!session) throw new Error('session not found');

  const kind = payload?.kind;
  if (kind === 'origin') {
    if (!isOriginType(payload?.origin_type)) throw new Error('invalid origin_type');
    const locked = prefillOrigin(session.staging);
    if (locked.locked && payload.origin_type !== 'derived_from_hub') throw new Error('forked_from_locked');
    let forkedFrom = locked.locked ? locked.forked_from : null;
    if (!locked.locked && payload.origin_type === 'derived_from_hub') {
      forkedFrom = parseManualForkedFrom(payload.forked_from);
    }
    session.declarations.origin = declareOrigin(
      payload.origin_type as Parameters<typeof declareOrigin>[0],
      typeof payload?.note === 'string' ? payload.note : '',
      forkedFrom,
    );
  } else if (kind === 'terms') {
    const state = await deps.fetchTerms();
    if (state.status !== 'open') {
      return { declarations: session.declarations, missing: missingDeclarations(session.declarations), terms_state: state };
    }
    session.declarations.terms = acceptTerms(state.terms);
  } else if (kind === 'maintenance') {
    session.declarations.maintenance = confirmMaintenance();
  } else {
    throw new Error('invalid kind');
  }

  return {
    declarations: session.declarations,
    missing: missingDeclarations(session.declarations),
  };
}

export async function confirmSkillPreview(
  uid: string, token: string, digest: string, deps: SkillContributionDeps,
): Promise<ConfirmResult> {
  const session = getSession(uid, token);
  if (!session) throw new Error('session not found');
  return confirmContributionPreview(session, session.admission, digest, deps.fetchTerms, {
    accept: (_session, preview) => {
      const snapshot = buildPackage(session.staging, preview, {
        // Skill keeps the historic buildPackage error path for oversized packages.
        ...(deps.limits ? { maxCompressedBytes: deps.limits.maxCompressedBytes } : {}),
      });
      return { ok: true, snapshot, idempotencyKey: deps.newIdempotencyKey() };
    },
  });
}

export async function submitSkillContribution(
  uid: string, token: string,
  payload: { target_content_id?: unknown; replace_confirmed?: unknown },
  deps: SkillContributionDeps,
): Promise<SubmitResult> {
  const session = getSession(uid, token);
  if (!session) throw new Error('session not found');
  const target = payload.target_content_id == null || payload.target_content_id === ''
    ? null : String(payload.target_content_id);
  return submitConfirmedContribution({
    uid, token, session,
    deps: { gateIdentity: deps.gateIdentity, createSubmission: deps.createSubmission },
    prepare: async (identity) => {
      const completion = inspectCompletion(session.staging);
      if (completion.missing.length || completion.conflicts.length) {
        return { ok: false, reason: 'metadata_incomplete', completion };
      }
      // Only the contract's three metadata keys are sent; `completion.present`
      // is a superset (it also carries `security_manifest`).
      const metadata = submissionMetadata(completion.present);
      if (!parseSemVer(metadata.version)) return { ok: false, reason: 'invalid_semver' };
      if (target) {
        const targetState = deps.contributionTarget(uid, identity.accountId, target);
        if (!targetState?.currentVersion) return { ok: false, reason: 'target_version_unavailable' };
        if (!isHigherSemVer(metadata.version, targetState.currentVersion)) {
          return { ok: false, reason: 'version_not_higher', current_version: targetState.currentVersion };
        }
        if (targetState.pendingSubmissionId && payload.replace_confirmed !== true) {
          return { ok: false, reason: 'replacement_confirmation_required' };
        }
      }
      const report = session.admission?.report;
      const warnings = (report?.violations || [])
        .filter((v) => (v.original_level || v.level) !== 'EXTREME')
        .map(toUploadableIssue);
      const manifest = buildSubmissionUploadManifest({
        declarations: session.declarations as unknown as Record<string, unknown>,
        fileList: session.confirmedPackage!.fileList,
        localCheck: {
          checker: { side: 'client', version: deps.clientVersion() },
          blocking: [],
          warnings,
        },
        localSkillId: deps.localSkillUuid(uid, identity.accountId, session.staging.sourceSkillId),
        packageDigest: session.confirmedPackage!.digest,
        packageSize: session.confirmedPackage!.size,
        present: completion.present,
        targetContentId: target,
      });
      return { ok: true, manifest: manifest as unknown as Record<string, unknown> };
    },
  });
}

/** Read one file from the current preview; the preview manifest is the allow-list. */
export async function readContributionPreviewFile(uid: string, token: string, rel: string) {
  const session = getSession(uid, token);
  if (!session) throw new Error('session not found');
  const preview = buildPreview(session.staging);
  const entry = preview.files.find((f) => f.path === rel);
  if (!entry) throw new Error('path not in preview');
  const full = path.join(session.staging.dir, ...rel.split('/'));
  const buf = await fsp.readFile(full);
  const binary = buf.includes(0);
  return binary
    ? { binary: true, size: entry.size, content: null }
    : { binary: false, size: entry.size, content: buf.toString('utf8') };
}

export type { ContributionSession };
