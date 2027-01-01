/**
 * Nightly authorization adapter: delegates model resolution and manual-trigger
 * policy to the unified `resolveBackgroundModelPolicy`, injecting extraction,
 * cognition scan, budgeted model dispatch, and skill security scanning.
 */
import { scanSkillDir, scanVerdictBlocksInstall } from '../security/sentry-adapter';
import { runCognitionScan } from '../cognition/scan/service';
import {
  resolveBackgroundModelPolicy,
  type BackgroundModelTrigger,
} from './background-model-policy';
import type { NightlyEvolutionOptions } from './nightly-evolution';

export interface CreateNightlyRunOptionsInput {
  manual?: boolean;
  trigger?: BackgroundModelTrigger;
  signal?: AbortSignal;
}

export async function createNightlyRunOptions(
  userId: string,
  input: CreateNightlyRunOptionsInput = {},
): Promise<NightlyEvolutionOptions> {
  const policy = await resolveBackgroundModelPolicy(userId, {
    trigger: input.trigger ?? (input.manual ? 'manual' : 'nightly'),
    manual: input.manual,
    signal: input.signal,
  });
  if (!policy.authorized || !policy.runModel) {
    return policy.heldReason === 'capture_model_failure_hold'
      ? { heldReason: policy.heldReason }
      : {};
  }

  const runModel = policy.runModel;
  return {
    runCognitionScan: async ({ trigger, signal }) => {
      const receipt = await runCognitionScan(userId, trigger, {
        signal,
        runModel: (req) => runModel({ ...req, signal }),
      });
      return { ok: receipt.status === 'completed' || receipt.status === 'partial', receipt };
    },
    runModel,
    evalModel: runModel,
    modelCandidates: policy.modelCandidates,
    scan: async (dir: string) => {
      try {
        const result = await scanSkillDir(dir, 'community');
        const blocked = scanVerdictBlocksInstall(result.outcome);
        return { blocked, ...(blocked ? { detail: 'security_scan_blocked' } : {}) };
      } catch (error) {
        return { blocked: true, detail: `security_scan_failed:${(error as Error).message}` };
      }
    },
  };
}
