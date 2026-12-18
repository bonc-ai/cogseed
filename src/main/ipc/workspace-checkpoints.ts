import { checkpointCapture, checkpointDiff, checkpointFork, checkpointList, checkpointRestore } from '../../shared/workspace-checkpoints-contract';

interface Context { userId: string }

export const workspaceCheckpointHandlers = {
  [checkpointList.channel]: async (payload: unknown, { userId }: Context) => {
    const { cid } = checkpointList.request.parse(payload);
    const owner = await import('../features/cogseed_backend/workspace-checkpoints');
    return checkpointList.result.parse({ checkpoints: await owner.listWorkspaceCheckpoints(userId, cid) });
  },
  [checkpointCapture.channel]: async (payload: unknown, { userId }: Context) => {
    const { cid, requestId } = checkpointCapture.request.parse(payload);
    const owner = await import('../features/cogseed_backend/workspace-checkpoints');
    return checkpointCapture.result.parse({ checkpoint: await owner.captureWorkspaceCheckpoint(userId, cid, { requestId }) });
  },
  [checkpointDiff.channel]: async (payload: unknown, { userId }: Context) => {
    const { cid, checkpointId, toId } = checkpointDiff.request.parse(payload);
    const owner = await import('../features/cogseed_backend/workspace-checkpoints');
    return checkpointDiff.result.parse(await owner.diffWorkspaceCheckpoints(userId, cid, checkpointId, toId));
  },
  [checkpointRestore.channel]: async (payload: unknown, { userId }: Context) => {
    const { cid, checkpointId, expectedCurrentTreeHash } = checkpointRestore.request.parse(payload);
    const owner = await import('../features/cogseed_backend/workspace-checkpoints');
    return checkpointRestore.result.parse(await owner.restoreWorkspaceCheckpoint(userId, cid, checkpointId, expectedCurrentTreeHash));
  },
  [checkpointFork.channel]: async (payload: unknown, { userId }: Context) => {
    const { cid, checkpointId, requestId } = checkpointFork.request.parse(payload);
    const owner = await import('../features/cogseed_backend/workspace-checkpoint-branches');
    return checkpointFork.result.parse(await owner.forkWorkspaceCheckpoint(userId, cid, checkpointId, requestId));
  },
};
