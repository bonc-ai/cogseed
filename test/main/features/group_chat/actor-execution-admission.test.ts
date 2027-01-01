/**
 * Q3-Backend B3 seam test: the pre-model admission rechecks the live member
 * authority and the directory/scope that preparation used. It must never let
 * a changed scope reach the model; it also must not deny an unchanged turn.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  workspace: null as null | {
    workingDir: string;
    conversation: {
      project_id?: string;
      space_id?: string;
      kind?: string;
    };
  },
  rejected: false,
}));

vi.mock('../../../../src/main/features/group_chat/conv_workspace', () => ({
  resolveTurnWorkspace: async () => {
    if (!state.workspace) throw new Error('workspace unavailable');
    return state.workspace;
  },
}));

vi.mock('../../../../src/main/features/personal_bot_collaboration', () => ({
  assertPersonalBotCollaborationDispatch: async () => {
    if (state.rejected) throw new Error('scope revoked');
  },
}));

import { admitPreparedActorExecution } from '../../../../src/main/features/group_chat/actor-execution-admission';

const base = {
  uid: 'q3-admission-user',
  cid: 'cid_q3_admission',
  actorId: 'writer',
  actorKind: 'agent',
  turnId: 'turn_q3',
  runId: 'run_q3',
  nested: false,
  workingDir: '/tmp/q3-workspace',
  turnProjectId: 'project_q3',
  turnSpaceId: 'space_q3',
  turnConversationKind: 'group',
};

beforeEach(() => {
  state.rejected = false;
  state.workspace = {
    workingDir: '/tmp/q3-workspace',
    conversation: { project_id: 'project_q3', space_id: 'space_q3', kind: 'group' },
  };
});

describe('Q3-B3 › pre-model execution admission', () => {
  it('admits an unchanged live scope', async () => {
    await expect(admitPreparedActorExecution(base)).resolves.toBeUndefined();
  });

  it('denies before the model when member authority was revoked', async () => {
    state.rejected = true;
    await expect(admitPreparedActorExecution(base))
      .resolves.toEqual({ kind: 'early', failureCode: 'personal_bot_scope_changed' });
  });

  it('denies a directory, space, project or conversation-kind change after preparation', async () => {
    state.workspace = {
      workingDir: '/tmp/q3-other-workspace',
      conversation: { project_id: 'project_q3', space_id: 'space_q3', kind: 'group' },
    };
    await expect(admitPreparedActorExecution(base))
      .resolves.toEqual({ kind: 'early', failureCode: 'execution_scope_changed' });

    state.workspace = {
      workingDir: '/tmp/q3-workspace',
      conversation: { project_id: 'project_q3', space_id: 'space_other', kind: 'group' },
    };
    await expect(admitPreparedActorExecution(base))
      .resolves.toEqual({ kind: 'early', failureCode: 'execution_scope_changed' });

    state.workspace = {
      workingDir: '/tmp/q3-workspace',
      conversation: { project_id: 'project_other', space_id: 'space_q3', kind: 'group' },
    };
    await expect(admitPreparedActorExecution(base))
      .resolves.toEqual({ kind: 'early', failureCode: 'execution_scope_changed' });
  });

  it('fails closed when the prepared directory cannot be revalidated', async () => {
    state.workspace = null;
    await expect(admitPreparedActorExecution(base))
      .resolves.toEqual({ kind: 'early', failureCode: 'execution_scope_unavailable' });
  });
});
