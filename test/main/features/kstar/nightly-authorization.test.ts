import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const routing = vi.hoisted(() => ({ run: vi.fn() }));
const selection = vi.hoisted(() => ({
  resolve: vi.fn(async () => [{ provider: 'deepseek', model: 'deepseek-flash' }]),
}));

vi.mock('../../../../src/main/features/cognition/capture-model-routing', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/main/features/cognition/capture-model-routing')>(),
  runRecallCaptureModel: routing.run,
}));
vi.mock('../../../../src/main/features/cognition/capture-model-selection', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/main/features/cognition/capture-model-selection')>(),
  assertRecallCaptureModelAdditions: async () => undefined,
  resolveRecallCaptureModelCandidates: selection.resolve,
}));

let root: string;
let previous: string | undefined;
const UID = 'user-nightly-authorization';

beforeEach(() => {
  vi.resetModules();
  routing.run.mockReset();
  selection.resolve.mockReset();
  selection.resolve.mockResolvedValue([{ provider: 'deepseek', model: 'deepseek-flash' }]);
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-kstar-auth-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
});

afterEach(() => {
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('nightly run authorization & unified background model policy', () => {
  it('follows the default configured chat model when modelCandidates is empty', async () => {
    routing.run.mockResolvedValue({ result: { text: 'default draft', meta: {} } });
    const settings = await import('../../../../src/main/features/cognition/capture-settings');
    await settings.updateRecallCaptureSettings(UID, { enabled: true, modelCandidates: [] });
    const { createNightlyRunOptions } = await import('../../../../src/main/features/kstar/nightly-authorization');
    const options = await createNightlyRunOptions(UID);
    expect(options.runExtraction).toBeUndefined();
    expect(typeof options.runModel).toBe('function');
    expect(options.modelCandidates).toEqual([{ provider: 'deepseek', model: 'deepseek-flash' }]);
    await expect(options.runModel!({ systemPrompt: 's', message: 'm' })).resolves.toBe('default draft');
  });

  it('holds when no configured model is available at all', async () => {
    selection.resolve.mockResolvedValue([]);
    const settings = await import('../../../../src/main/features/cognition/capture-settings');
    await settings.updateRecallCaptureSettings(UID, { enabled: true, modelCandidates: [] });
    const { createNightlyRunOptions } = await import('../../../../src/main/features/kstar/nightly-authorization');
    expect(await createNightlyRunOptions(UID)).toEqual({});
  });

  it('blocks automatic nightly when disabled, but exempts explicit manual trigger', async () => {
    routing.run.mockResolvedValue({ result: { text: 'manual draft', meta: {} } });
    const settings = await import('../../../../src/main/features/cognition/capture-settings');
    await settings.updateRecallCaptureSettings(UID, { enabled: false, modelCandidates: [] });
    const { createNightlyRunOptions } = await import('../../../../src/main/features/kstar/nightly-authorization');
    expect(await createNightlyRunOptions(UID)).toEqual({});
    const manualOptions = await createNightlyRunOptions(UID, { manual: true });
    expect(manualOptions.runExtraction).toBeUndefined();
    expect(typeof manualOptions.runModel).toBe('function');
    await expect(manualOptions.runModel!({ systemPrompt: 's', message: 'm' })).resolves.toBe('manual draft');
  });

  it('injects a budgeted evolution model adapter without legacy extraction stage', async () => {
    routing.run.mockResolvedValue({ result: { text: 'synthetic draft', meta: {} } });
    const settings = await import('../../../../src/main/features/cognition/capture-settings');
    await settings.updateRecallCaptureSettings(UID, {
      enabled: true, modelCandidates: [{ provider: 'deepseek', model: 'deepseek-flash' }],
    });
    const { createNightlyRunOptions } = await import('../../../../src/main/features/kstar/nightly-authorization');
    const options = await createNightlyRunOptions(UID);
    expect(options.runExtraction).toBeUndefined();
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
    const settings = await import('../../../../src/main/features/cognition/capture-settings');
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
