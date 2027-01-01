/**
 * Unified background model policy for all KSTAR async stages:
 *   - post-task async review
 *   - user-confirmed proposal generation / evolution evaluation
 *   - nightly discovery, stock inspection & regression observation
 *
 * Core BOT-native rules:
 *   1. Empty `modelCandidates` means "follow the user's current default chat
 *      model" (`system-first`), never an automatic deadlock.
 *   2. Explicit manual triggers (user clicking "立即运行" or confirming a task
 *      review) are exempt from the automatic nightly `settings.enabled` toggle,
 *      while still honoring abort signals and capture model failure holds.
 *   3. Always forwards `AbortSignal` into `runRecallCaptureModel`.
 */
import { createLogger } from '../../logger';
import {
  readRecallCaptureSettings,
  type RecallCaptureModelCandidate,
  type RecallCaptureSettingsRecord,
} from '../cognition/capture-settings';
import { resolveRecallCaptureModelCandidates } from '../cognition/capture-model-selection';
import { runRecallCaptureModel } from '../cognition/capture-model-routing';
import { isCaptureModelFailureHeld, type CaptureModelStage } from '../cognition/capture-model-budget';

const log = createLogger('kstar.background-model-policy');
const DEFAULT_BUDGET_JOB = 'kstar-evolution';

export type BackgroundModelTrigger =
  | 'nightly'
  | 'catchup'
  | 'manual'
  | 'task_review'
  | 'task_evolution';

export interface ResolveBackgroundModelPolicyOptions {
  trigger?: BackgroundModelTrigger;
  manual?: boolean;
  jobId?: string;
  stage?: CaptureModelStage;
  signal?: AbortSignal;
}

export type BackgroundModelHeldReason =
  | 'background_learning_disabled'
  | 'background_model_unavailable'
  | 'capture_model_failure_hold';

export interface ResolvedBackgroundModelPolicy {
  authorized: boolean;
  source: 'custom' | 'system-first' | 'none';
  heldReason?: BackgroundModelHeldReason;
  modelCandidates: RecallCaptureModelCandidate[];
  settings: RecallCaptureSettingsRecord;
  runModel?: (input: { systemPrompt: string; message: string; signal?: AbortSignal }) => Promise<string>;
}

export async function resolveBackgroundModelPolicy(
  userId: string,
  options: ResolveBackgroundModelPolicyOptions = {},
): Promise<ResolvedBackgroundModelPolicy> {
  const settings = await readRecallCaptureSettings(userId);
  const manual = options.manual === true || options.trigger === 'manual';

  if (!manual && !settings.enabled) {
    return {
      authorized: false,
      source: 'none',
      heldReason: 'background_learning_disabled',
      modelCandidates: [],
      settings,
    };
  }

  if (await isCaptureModelFailureHeld(userId).catch(() => false)) {
    return {
      authorized: false,
      source: 'none',
      heldReason: 'capture_model_failure_hold',
      modelCandidates: [],
      settings,
    };
  }

  const source: 'custom' | 'system-first' = settings.modelCandidates.length ? 'custom' : 'system-first';
  const modelCandidates = await resolveRecallCaptureModelCandidates(userId, settings.modelCandidates)
    .catch((error) => {
      log.warn('kstar background model candidates unavailable', {
        userId,
        source,
        error: (error as Error).message,
      });
      return [] as RecallCaptureModelCandidate[];
    });

  if (!modelCandidates.length) {
    return {
      authorized: false,
      source: 'none',
      heldReason: 'background_model_unavailable',
      modelCandidates: [],
      settings,
    };
  }

  const jobId = options.jobId || DEFAULT_BUDGET_JOB;
  const stage: CaptureModelStage = options.stage || 'evolution';

  const runModel = async (input: { systemPrompt: string; message: string; signal?: AbortSignal }) => {
    const activeSignal = input.signal ?? options.signal;
    if (activeSignal?.aborted) throw new Error('kstar evolution model cancelled');
    const { result } = await runRecallCaptureModel(userId, {
      sessionId: `${jobId}-${Date.now()}`,
      budget: { jobId, stage },
      systemPrompt: input.systemPrompt,
      message: input.message,
      modelCandidates,
      signal: activeSignal,
      shouldContinue: async () => {
        if (activeSignal?.aborted) return false;
        if (manual) return true;
        return (await readRecallCaptureSettings(userId)).enabled;
      },
    });
    if (result.meta.aborted) throw new Error('kstar evolution model cancelled');
    if (result.meta.error) throw new Error(result.meta.error.message || 'kstar evolution model failed');
    const text = String(result.text || '').trim();
    if (!text) throw new Error('kstar evolution model returned empty output');
    return text;
  };

  return {
    authorized: true,
    source,
    modelCandidates,
    settings,
    runModel,
  };
}
