import { z } from 'zod';

const id = z.string().min(1).max(160).regex(/^[A-Za-z0-9_-]+$/);
const treeHash = z.string().regex(/^[a-f0-9]{64}$/);
const scope = z.object({ cid: id });
const checkpoint = z.object({
  checkpointId: id,
  cid: id,
  label: z.string(),
  treeHash,
  changedFiles: z.number().int().nonnegative(),
  createdAt: z.string(),
  historyAnchor: z.object({ messageId: id }).optional(),
});

export const checkpointList = {
  channel: 'personal_bot.checkpoint.list', request: scope,
  result: z.object({ checkpoints: z.array(checkpoint) }),
};

export const checkpointCapture = {
  channel: 'personal_bot.checkpoint.capture', request: scope.extend({ requestId: id }),
  result: z.object({ checkpoint }),
};

export const checkpointDiff = {
  channel: 'personal_bot.checkpoint.diff', request: scope.extend({ checkpointId: id, toId: id.optional() }),
  result: z.object({
    files: z.array(z.object({
      path: z.string(), status: z.enum(['added', 'modified', 'deleted']),
      additions: z.number().nullable(), deletions: z.number().nullable(),
    })),
    patch: z.string(), truncated: z.boolean(), currentTreeHash: treeHash,
  }),
};

export const checkpointRestore = {
  channel: 'personal_bot.checkpoint.restore',
  request: scope.extend({ checkpointId: id, expectedCurrentTreeHash: treeHash }),
  result: z.object({ checkpoint, safety: checkpoint }),
};

export const checkpointFork = {
  channel: 'personal_bot.checkpoint.fork',
  request: scope.extend({ checkpointId: id, requestId: id }),
  result: z.object({ cid: id, assistantId: id, spaceId: id.nullable(), title: z.string(), updatedAt: z.string() }),
};

export type WorkspaceCheckpointView = z.infer<typeof checkpoint>;
export type WorkspaceCheckpointDiff = z.infer<typeof checkpointDiff.result>;
export type WorkspaceCheckpointBranch = z.infer<typeof checkpointFork.result>;
