import { localExecMode } from './desktopSettings';
import { z } from 'zod';
import { actionApprovalRespondContract } from '../../../shared/personal-bot-actions-contract';
import { invokeContract } from './bridge';

export type ApprovalDecision = 'approve' | 'deny';
export type ApprovalResponse = z.output<typeof actionApprovalRespondContract.result>;

export async function respondActionApproval(requestId: string, decision: ApprovalDecision): Promise<ApprovalResponse> {
  return invokeContract(actionApprovalRespondContract, { request_id: requestId, decision });
}

const permissionBase = z.object({
  request_id: z.string().min(1), expires_at: z.string().datetime(),
  cid: z.string().min(1), agent_id: z.string().min(1), agent_name: z.string(),
});
export const launchPermission = permissionBase.extend({ cli: z.string().min(1) });
export type LaunchPermission = z.output<typeof launchPermission>;
export const bridgePermission = permissionBase.extend({
  connector_id: z.string().min(1), connector_name: z.string(), tool_name: z.string().min(1),
});
export type BridgePermission = z.output<typeof bridgePermission>;

export function respondBridgePermission(requestId: string, decision: ApprovalDecision | 'always') {
  return invokeContract({ channel: 'bridge.permission_response', result: actionApprovalRespondContract.result }, {
    request_id: requestId, allow: decision === 'approve' || decision === 'always', always: decision === 'always',
  });
}

export function respondLaunchPermission(requestId: string, decision: ApprovalDecision) {
  return invokeContract({ channel: 'local-agents.launch_confirm_response', result: actionApprovalRespondContract.result }, {
    request_id: requestId, allow: decision === 'approve', always: false,
  });
}

export const localPermission = z.object({
  request_id: z.string().min(1), cid: z.string(), agent_id: z.string(), agent_name: z.string(),
  command: z.string(), operation: z.string().optional(), subject: z.string().optional(),
  reasons: z.array(z.string().min(1)).min(1),
}).refine(row => row.command.trim() || row.subject?.trim() || row.operation?.trim());
export type LocalPermission = z.output<typeof localPermission>;
export type AccessMode = z.output<typeof localExecMode>;
export type ModeChoice = { previousMode: AccessMode; mode: AccessMode };
export async function readPromptMode() {
  return (await invokeContract({
    channel: 'permissions.getLocalExec', result: z.object({ mode: localExecMode }),
  }, {})).mode;
}

export function respondLocalPermission(requestId: string, decision: 'approve' | 'run' | 'deny', modes?: ModeChoice) {
  return invokeContract({ channel: 'bash.permission_response', result: actionApprovalRespondContract.result }, {
    request_id: requestId, decision: decision === 'approve' ? 'allow_once' : decision === 'run' ? 'allow_run' : 'deny',
    ...(decision === 'deny' ? {} : modes),
  });
}
