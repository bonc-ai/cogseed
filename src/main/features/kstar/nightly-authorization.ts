/**
 * Nightly authorization adapter: the production entry points inject the actual
 * extraction stage and a budgeted model dispatch. `backgroundModelHeldReason`
 * treats a present dispatch function as the explicit fee grant, so nothing is
 * authorized when no configured model resolves.
 */
import { createLogger } from '../../logger';
import { readRecallCaptureSettings } from '../recall/capture-settings';
import { resolveRecallCaptureModelCandidates } from '../recall/capture-model-selection';
import { runRecallCaptureModel } from '../recall/capture-model-routing';
import { scanSkillDir, scanVerdictBlocksInstall } from '../security/sentry-adapter';
import { runCognitionScan } from '../cognition/scan/service';
import { runNightlyExtractionStage } from './nightly-extraction';
import type { NightlyEvolutionOptions } from './nightly-evolution';

const log = createLogger('kstar.nightly-authorization');
const EVOLUTION_BUDGET_JOB = 'kstar-evolution';

export async function createNightlyRunOptions(userId: string): Promise<NightlyEvolutionOptions> {
  const settings = await readRecallCaptureSettings(userId);
  if (!settings.enabled || !settings.modelCandidates.length) return {};
  const modelCandidates = await resolveRecallCaptureModelCandidates(userId, settings.modelCandidates)
    .catch((error) => {
      log.warn('kstar nightly model candidates unavailable', { userId, error: (error as Error).message });
      return [];
    });
  if (!modelCandidates.length) return {};
  const runModel = async (input: { systemPrompt: string; message: string }) => {
    const { result } = await runRecallCaptureModel(userId, {
      sessionId: `kstar-evolution-${Date.now()}`,
      budget: { jobId: EVOLUTION_BUDGET_JOB, stage: 'evolution' },
      systemPrompt: input.systemPrompt,
      message: input.message,
      modelCandidates,
      shouldContinue: async () => (await readRecallCaptureSettings(userId)).enabled,
    });
    if (result.meta.aborted) throw new Error('kstar evolution model cancelled');
    if (result.meta.error) throw new Error(result.meta.error.message || 'kstar evolution model failed');
    const text = String(result.text || '').trim();
    if (!text) throw new Error('kstar evolution model returned empty output');
    return text;
  };
  return {
    runExtraction: runNightlyExtractionStage,
    runCognitionScan: async ({ trigger, signal }) => {
      const receipt = await runCognitionScan(userId, trigger, { signal, runModel });
      return { ok: receipt.status === 'completed' || receipt.status === 'partial' };
    },
    runModel,
    evalModel: runModel,
    modelCandidates,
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
