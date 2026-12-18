import * as fs from 'node:fs/promises';

import { readJson, safeId, writeJson } from '../../../storage';
import {
  cognitionScanLastRunPath,
  cognitionScanProposalPath,
  cognitionScanProposalsDir,
  cognitionScanRunPath,
  cognitionScanRuntimePath,
  cognitionScanStatePath,
} from './paths';
import type {
  CognitionProposal,
  CognitionScanReceipt,
  CognitionScanRuntime,
  CognitionScanState,
} from './types';

function assertBase(value: unknown, userId: string, id: string, context: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`malformed ${context}`);
  const row = value as Record<string, unknown>;
  if (row.schemaVersion !== 1 || row.ownerId !== userId || row.id !== id) throw new Error(`malformed ${context}`);
}

function assertReceipt(value: unknown, userId: string, runId: string): asserts value is CognitionScanReceipt {
  assertBase(value, userId, runId, 'cognition scan receipt');
  const row = value as unknown as CognitionScanReceipt;
  if (row.runId !== runId || typeof row.startedAt !== 'string' || typeof row.status !== 'string'
    || !Array.isArray(row.workOrders) || !Array.isArray(row.proposals) || !Array.isArray(row.errors)) {
    throw new Error('malformed cognition scan receipt');
  }
}

export async function readCognitionScanState(userId: string): Promise<CognitionScanState | null> {
  if (!safeId(userId)) throw new Error('invalid cognition scan user');
  const value = await readJson(cognitionScanStatePath(userId));
  if (!value || Object.keys(value).length === 0) return null;
  assertBase(value, userId, 'state', 'cognition scan state');
  return value as unknown as CognitionScanState;
}

export async function writeCognitionScanState(userId: string, state: CognitionScanState): Promise<void> {
  if (!safeId(userId)) throw new Error('invalid cognition scan user');
  assertBase(state, userId, 'state', 'cognition scan state');
  await writeJson(cognitionScanStatePath(userId), state);
}

export async function readCognitionScanRuntime(userId: string): Promise<CognitionScanRuntime | null> {
  if (!safeId(userId)) throw new Error('invalid cognition scan user');
  const value = await readJson(cognitionScanRuntimePath(userId));
  if (!value || Object.keys(value).length === 0) return null;
  assertBase(value, userId, 'runtime', 'cognition scan runtime');
  return value as unknown as CognitionScanRuntime;
}

export async function writeCognitionScanRuntime(userId: string, runtime: CognitionScanRuntime): Promise<void> {
  if (!safeId(userId)) throw new Error('invalid cognition scan user');
  assertBase(runtime, userId, 'runtime', 'cognition scan runtime');
  await writeJson(cognitionScanRuntimePath(userId), runtime);
}

export async function readCognitionScanRun(userId: string, runId: string): Promise<CognitionScanReceipt | null> {
  if (!safeId(userId) || !safeId(runId)) throw new Error('invalid cognition scan reference');
  const value = await readJson(cognitionScanRunPath(userId, runId));
  if (!value || Object.keys(value).length === 0) return null;
  assertReceipt(value, userId, runId);
  return value;
}

export async function writeCognitionScanRun(userId: string, receipt: CognitionScanReceipt): Promise<void> {
  if (!safeId(userId) || !safeId(receipt.runId)) throw new Error('invalid cognition scan reference');
  assertReceipt(receipt, userId, receipt.runId);
  await writeJson(cognitionScanRunPath(userId, receipt.runId), receipt);
}

export async function readCognitionScanLastRun(userId: string): Promise<CognitionScanReceipt | null> {
  if (!safeId(userId)) throw new Error('invalid cognition scan user');
  const value = await readJson(cognitionScanLastRunPath(userId));
  if (!value || Object.keys(value).length === 0) return null;
  const runId = (value as Record<string, unknown>).runId;
  if (typeof runId !== 'string' || !safeId(runId)) throw new Error('malformed cognition scan last run');
  assertReceipt(value, userId, runId);
  return value;
}

export async function writeCognitionScanLastRun(userId: string, receipt: CognitionScanReceipt): Promise<void> {
  if (!safeId(userId)) throw new Error('invalid cognition scan user');
  assertReceipt(receipt, userId, receipt.runId);
  await writeJson(cognitionScanLastRunPath(userId), receipt);
}

function assertProposal(value: unknown, userId: string, proposalId: string): asserts value is CognitionProposal {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('malformed cognition scan proposal');
  const row = value as Record<string, unknown>;
  if (row.id !== proposalId
    || typeof row.workOrderId !== 'string' || typeof row.action !== 'string'
    || typeof row.summary !== 'string' || typeof row.status !== 'string'
    || typeof row.createdAt !== 'string') throw new Error('malformed cognition scan proposal');
}

export async function readCognitionScanProposal(userId: string, proposalId: string): Promise<CognitionProposal | null> {
  if (!safeId(userId) || !safeId(proposalId)) throw new Error('invalid cognition scan proposal reference');
  const value = await readJson(cognitionScanProposalPath(userId, proposalId));
  if (!value || Object.keys(value).length === 0) return null;
  assertProposal(value, userId, proposalId);
  return value;
}

export async function writeCognitionScanProposal(userId: string, proposal: CognitionProposal, isCurrent?: () => boolean): Promise<void> {
  if (!safeId(userId) || !safeId(proposal.id)) throw new Error('invalid cognition scan proposal reference');
  assertProposal(proposal, userId, proposal.id);
  await writeJson(cognitionScanProposalPath(userId, proposal.id), proposal, isCurrent);
}

export async function listCognitionScanProposals(userId: string): Promise<CognitionProposal[]> {
  if (!safeId(userId)) throw new Error('invalid cognition scan user');
  let names: string[] = [];
  try {
    names = (await fs.readdir(cognitionScanProposalsDir(userId)))
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -5))
      .filter((id) => safeId(id));
  } catch {
    return [];
  }
  const proposals: CognitionProposal[] = [];
  for (const id of names) {
    try {
      const proposal = await readCognitionScanProposal(userId, id);
      if (proposal) proposals.push(proposal);
    } catch {
      // A corrupt proposal must not hide the rest of the approval queue.
    }
  }
  return proposals;
}
