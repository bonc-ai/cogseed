// Independent DS-01 acceptance: display inspection and actual dispatch have different recovery effects.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import {
  creatorRuntimeExecutionOptions,
  getAgentDispatchPolicy,
  isAgentChatDispatchable,
} from '../../../../src/main/features/agent-dispatch-policy';
import { agentDefinitionFile, userCreatorAgentBindingFile, userCreatorPresetStateFile, userCreatorAuditFile, userMarketplaceAgentDir } from '../../../../src/main/paths';
import { userCreatorPresetVersionFile } from '../../../../src/main/paths';
import { activateUser } from '../../../../src/main/features/users';
import type { CreatorPresetManifestV1 } from '../../../../src/main/features/creator/types';
import type { CreatorAgentBindingPolicy } from '../../../../src/main/features/creator/agent-binding-store';
import { creatorManifestDigest } from '../../../../src/main/features/creator/verification-service';

const userId = 'creator-availability-recovery-acceptance';
const agentId = 'agentabc12345';
const presetId = 'local-research';
const workspaceRoot = process.env.COGSEED_WORKSPACE_ROOT as string;

function validManifest(): CreatorPresetManifestV1 {
  return {
    schemaVersion: 1,
    presetId,
    version: '1',
    displayName: 'Local research agent',
    description: 'Bounded research.',
    presetType: 'cogseed-agent',
    model: { providerId: 'provider-main', modelId: 'deepseek-chat' },
    capabilities: [],
    prompt: { systemSections: ['bounded'], locale: 'en' },
    runtime: {
      sessionPolicy: 'new-per-run',
      memoryPolicy: 'read-only',
      loopPolicy: 'single-agent',
      sandboxProfile: 'creator-read-only-v1',
      timeoutMs: 60000,
      budget: {},
    },
    permissions: {
      tools: [],
      files: ['workspace.readonly'],
      sideEffects: [],
      approvalMode: 'always',
    },
    provenance: {
      createdBy: 'user',
      sourceSessionId: 'creator-session',
      sourceAssetRefs: [],
    },
  };
}

const digest = creatorManifestDigest(validManifest());

async function writeJson(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(value)}\n`, 'utf8');
}

async function writeCreatorAgent(): Promise<void> {
  await writeJson(agentDefinitionFile(userId, agentId), {
    agent_id: agentId,
    name: 'Local-research-agent-v1',
    description_en: 'Bounded research.',
    workflow: 'bounded',
    status: 'approved',
    default_model: { provider: 'provider-main', model: 'deepseek-chat' },
    skill_list: [],
    creator_binding: {
      schemaVersion: 1,
      presetId,
      version: '1',
      manifestDigest: digest,
      materializationRevision: 'revision-1',
    },
  });
}

function validPolicy(): Record<string, unknown> {
  return {
    model: { providerId: 'provider-main', modelId: 'deepseek-chat' },
    skillIds: [],
    capabilityIds: [],
    runtime: { sessionPolicy: 'new-per-run', memoryPolicy: 'read-only', loopPolicy: 'single-agent', sandboxProfile: 'creator-read-only-v1', timeoutMs: 60000, budget: {} },
    permissions: { tools: [], files: ['workspace.readonly'], sideEffects: [], approvalMode: 'always' },
  };
}

function typedValidPolicy(): CreatorAgentBindingPolicy {
  return validPolicy() as unknown as CreatorAgentBindingPolicy;
}

async function writeBinding(policy: Record<string, unknown> = validPolicy()): Promise<void> {
  await writeJson(userCreatorAgentBindingFile(userId, presetId), {
    schemaVersion: 1,
    presetId,
    bindings: [{
      schemaVersion: 1,
      presetId,
      version: '1',
      manifestDigest: digest,
      agentId,
      materializedAt: '2026-08-21T06:03:00.000Z',
      materializationRevision: 'revision-1',
      policy,
    }],
  });
}

async function writeActiveState(version = '1'): Promise<void> {
  await writeJson(userCreatorPresetStateFile(userId, presetId), {
    schemaVersion: 1,
    presetId,
    activeVersion: version,
    updatedAt: '2026-08-21T06:04:00.000Z',
  });
  await writeLifecycleAudit([
    { auditId: `published-${version}`, event: 'creator.lifecycle.published', createdAt: '2026-08-21T06:02:00.000Z', version },
    { auditId: `active-${version}`, event: 'creator.lifecycle.active', createdAt: '2026-08-21T06:04:00.000Z', version },
  ]);
}

async function writeLifecycleAudit(records: Array<{
  auditId: string;
  event: string;
  createdAt: string;
  version: string;
}>): Promise<void> {
  const file = userCreatorAuditFile(userId);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, records.map((record) => JSON.stringify({
    schemaVersion: 1,
    ...record,
    presetId,
    metadata: { manifestDigest: digest },
  })).join('\n') + '\n', 'utf8');
}

beforeEach(async () => {
  await fs.rm(path.join(workspaceRoot, userId), { recursive: true, force: true });
  activateUser(userId);
  await writeCreatorAgent();
  await writeJson(userCreatorPresetVersionFile(userId, presetId, '1'), validManifest());
});

afterEach(async () => {
  await fs.rm(path.join(workspaceRoot, userId), { recursive: true, force: true });
});

describe('DS-01 acceptance recovery boundary', () => {
  it('keeps inspection read-only while actual dispatch retains legitimate journal recovery', async () => {
    await writeBinding();
    await writeActiveState();
    const storage = await import('../../../../src/main/storage');
    const store = await import('../../../../src/main/features/creator/store');
    const paths = await import('../../../../src/main/paths');
    const policy = await import('../../../../src/main/features/agent-dispatch-policy');
    const journal = paths.userCreatorOperationJournalFile(userId);
    const nextDraft = {
      schemaVersion: 1 as const,
      draftId: 'acceptance-pending-draft',
      manifest: { ...validManifest(), version: 'draft', description: 'Synthetic recovery acceptance.' },
      updatedAt: '2026-12-02T00:00:00.000Z',
    };
    // Same real durable boundary used by creator/store.test.ts: the prepared
    // journal is created by its owner before the first payload write fails.
    const fault = vi.spyOn(storage, 'writeJson').mockImplementationOnce(async () => {
      throw new Error('acceptance_after_prepare');
    });
    try {
      await expect(store.saveCreatorDraft(userId, nextDraft)).rejects.toThrow('acceptance_after_prepare');
    } finally {
      fault.mockRestore();
    }
    const prepared = await fs.readFile(journal, 'utf8');
    expect(prepared).toContain('"recordType":"prepared"');
    expect(await policy.readAgentCreatorAdmission(userId, agentId)).toBe('unknown');
    expect(await fs.readFile(journal, 'utf8')).toBe(prepared);
    await expect(fs.stat(paths.userCreatorDraftFile(userId, nextDraft.draftId))).rejects.toMatchObject({ code: 'ENOENT' });

    // Execution admission owns normal recovery. The unrelated interrupted
    // draft must not permanently disable an otherwise valid creator Agent.
    const admitted = await getAgentDispatchPolicy(userId, agentId);
    expect(isAgentChatDispatchable(admitted), 'actual dispatch must retain its existing journal recovery').toBe(true);
    await expect(fs.stat(journal)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await store.readCreatorDraft(userId, nextDraft.draftId))?.manifest.description).toBe(nextDraft.manifest.description);
  });
});
