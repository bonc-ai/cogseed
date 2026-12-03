import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const routing = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('../../../../src/main/features/recall/capture-model-routing', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/main/features/recall/capture-model-routing')>(),
  runRecallCaptureModel: routing.run,
}));
vi.mock('../../../../src/main/features/recall/capture-model-selection', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/main/features/recall/capture-model-selection')>(),
  assertRecallCaptureModelAdditions: async () => undefined,
  resolveRecallCaptureModelCandidates: async () => [{ provider: 'deepseek', model: 'deepseek-flash' }],
}));
vi.mock('../../../../src/main/features/kstar/nightly-extraction', () => ({
  runNightlyExtractionStage: vi.fn(async () => ({ ran: false, items: [], counts: {}, candidateIds: [], findingKeys: [] })),
}));

let root: string;
let previous: string | undefined;
const UID = 'user-nightly-authorization';

beforeEach(() => {
  vi.resetModules();
  routing.run.mockReset();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-kstar-auth-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
});

afterEach(() => {
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('nightly run authorization', () => {
  it('does not authorize extraction or model fees without configured candidates', async () => {
    const settings = await import('../../../../src/main/features/recall/capture-settings');
    await settings.updateRecallCaptureSettings(UID, { enabled: true, modelCandidates: [] });
    const { createNightlyRunOptions } = await import('../../../../src/main/features/kstar/nightly-authorization');
    expect(await createNightlyRunOptions(UID)).toEqual({});
  });

  it('injects the extraction stage and a budgeted evolution model adapter', async () => {
    routing.run.mockResolvedValue({ result: { text: 'synthetic draft', meta: {} } });
    const settings = await import('../../../../src/main/features/recall/capture-settings');
    await settings.updateRecallCaptureSettings(UID, {
      enabled: true, modelCandidates: [{ provider: 'deepseek', model: 'deepseek-flash' }],
    });
    const { createNightlyRunOptions } = await import('../../../../src/main/features/kstar/nightly-authorization');
    const options = await createNightlyRunOptions(UID);
    expect(typeof options.runExtraction).toBe('function');
    expect(typeof options.runModel).toBe('function');
    await expect(options.runModel!({ systemPrompt: 'draft a proposal', message: 'source' })).resolves.toBe('synthetic draft');
    expect(routing.run).toHaveBeenCalledWith(UID, expect.objectContaining({
      systemPrompt: 'draft a proposal', message: 'source',
      budget: { jobId: 'kstar-evolution', stage: 'evolution' },
      modelCandidates: [{ provider: 'deepseek', model: 'deepseek-flash' }],
    }));
  });

  it('fails the adapter on empty or errored model output', async () => {
    routing.run.mockResolvedValue({ result: { text: '   ', meta: {} } });
    const settings = await import('../../../../src/main/features/recall/capture-settings');
    await settings.updateRecallCaptureSettings(UID, {
      enabled: true, modelCandidates: [{ provider: 'deepseek', model: 'deepseek-flash' }],
    });
    const { createNightlyRunOptions } = await import('../../../../src/main/features/kstar/nightly-authorization');
    const options = await createNightlyRunOptions(UID);
    await expect(options.runModel!({ systemPrompt: 's', message: 'm' })).rejects.toThrow('empty output');
    routing.run.mockResolvedValue({ result: { text: '', meta: { error: { message: 'timeout' } } } });
    await expect(options.runModel!({ systemPrompt: 's', message: 'm' })).rejects.toThrow('timeout');
  });
});
