/** Opt-in labelled evaluation, not a unit test with perfect vectors.
 * Local run: COGSEED_QUALITY_BENCHMARK=1 npm run test:js -- <this file> -t 'offline catalog retrieval'
 * Funded formation is separately opt-in and always uses the configured shared
 * HTTP budget/proxy. A default test run cannot make a model request. */
import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { spawn } from 'node:child_process';
import { captureSummaryModelResponseWithEvidence } from '../../../helpers/capture-summary-model';
import { drainMainRuntimeForTest } from '../../../helpers/drain-main-runtime';
import { ACCESS_CASES, FORMATION_CASES, QUALITY_BENCHMARK_VERSION, QUALITY_TARGETS, RETRIEVAL_ASSETS, RETRIEVAL_CASES, SECURITY_CASES } from './cognition-quality-benchmark-fixture';
import { turnCorpus, turnCoverage, TURN_SCORING_VERSION, formationSourceIds, scoreFormationContract, scoreFormationOutputs, type FormationBenchmarkProposal } from './cognition-quality-benchmark-score';

const model = vi.hoisted(() => ({
  offline: undefined as ((sessionId: string, message: string, system: string) => string) | undefined,
  calls: 0, truncated: false, attempts: [] as string[], fixedResponse: undefined as { text: string; meta: unknown } | undefined }));
vi.mock('../../../../src/main/features/auth', async original => ({
  ...await original<typeof import('../../../../src/main/features/auth')>(),
  listEntriesForUser: async () => ({ entries: [{ provider: 'live', model: 'configured', modelAvailable: true }] }),
  hasConfiguredModelForUser: () => ({ configured: true }), hasConfiguredModel: () => ({ configured: true }),
  getConfiguredModelOAuthExpiredMessageForUser: () => null, getConfiguredModelOAuthExpiredMessage: () => null }));
// The business reply is synthetic even on a funded
// run. Only the production capture stages may reach the existing live proxy.
vi.mock('../../../../src/main/model/client', () => ({
  async *streamChatWithModel() {
    yield { type: 'final', text: '本轮讨论结束。 <agent-result status="success" />' };
    yield { type: 'done' };
  },
  async chatWithModel() { return { ok: true, text: '', error: '', aborted: false }; },
  abortActiveSessionsForConversation: () => 0, hasActiveSession: () => false,
}));
vi.mock('../../../../src/main/model/core-agent/runner', () => ({ buildRunner: async (options: { sessionId: string; systemPrompt: string; responseFormat?: string; maxOutputTokens?: number; onModelDispatch?: () => Promise<void> }) => ({ runner: {
  run: async (input: { message: string; signal?: AbortSignal }) => {
    model.attempts.push(options.sessionId);
    // Explicit deterministic playback of a retained adverse real response.
    // Never reaches auth, the live proxy, a domain store or model billing.
    if (model.fixedResponse) return model.fixedResponse;
    if (model.offline) {
      await options.onModelDispatch?.();
      return { text: model.offline(options.sessionId, input.message, options.systemPrompt), meta: { aborted: false } };
    }
    if (process.env.COGSEED_QUALITY_BENCHMARK_LIVE !== '1') throw new Error('benchmark prohibits unapproved model calls');
    if (!process.env.COGSEED_RECALL_LIVE_BUDGET_ROOT) throw new Error('benchmark requires an explicit live billing context');
    const dir = path.join(process.env.COGSEED_WORKSPACE_ROOT!, 'benchmark-model-transcripts');
    await fs.mkdir(dir, { recursive: true });
    const audit = process.env.COGSEED_QUALITY_BENCHMARK_RULE_AUDIT === '1';
    if (model.truncated) throw new Error('benchmark stopped at output limit');
    if (model.calls >= (audit ? 1 : 5)) throw new Error('benchmark proxy call ceiling reached');
    const request = { systemPrompt: options.systemPrompt, message: input.message,
      responseFormat: options.responseFormat, maxOutputTokens: Math.min(options.maxOutputTokens ?? 8192, 8192) };
    // Only the production orchestration can schedule a repair. Never reuse a
    // transcript or pay twice for an identical completed stage.
    const key = createHash('sha256').update(options.sessionId).update(JSON.stringify(request)).digest('hex');
    await fs.writeFile(path.join(dir, key + '.started'), options.sessionId, { flag: 'wx' });
    await options.onModelDispatch?.();
    model.calls += 1;
    const file = path.join(dir, `${model.calls}-${options.sessionId.replace(/[^a-z0-9_-]/gi, '_')}.json`);
    const start = (await budgetSnapshot()).requests;
    const metadata = { sequence: model.calls, sessionId: options.sessionId, request, start };
    await fs.writeFile(file, JSON.stringify(metadata), { flag: 'wx' });
    const response = await new Promise<any>((resolve, reject) => {
      const child = spawn(process.execPath, [path.resolve('test/helpers/recall-live-model-proxy.cjs')],
        { cwd: process.cwd(), env: { ...process.env,
          COGSEED_RECALL_LIVE_MAX_REQUESTS: String(Math.min(Number(process.env.COGSEED_RECALL_LIVE_MAX_REQUESTS), audit ? start + 1 : 5)) }, stdio: ['pipe', 'pipe', 'pipe'] });
      let output = '', error = '';
      child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { error += chunk; });
      child.on('error', reject); child.on('close', code => {
        const marker = output.lastIndexOf('@@RECALL_LIVE@@');
        if (code !== 0 || marker < 0) reject(new Error(`benchmark model adapter failed (${code}): ${error.slice(-1200)}`));
        else try { resolve(JSON.parse(output.slice(marker + '@@RECALL_LIVE@@'.length).trim())); } catch (error) { reject(error); }
      });
      const abort = () => child.kill('SIGTERM'); input.signal?.addEventListener('abort', abort, { once: true });
      child.once('close', () => input.signal?.removeEventListener('abort', abort));
      if (input.signal?.aborted) abort();
      child.stdin.end(JSON.stringify(request));
    }).catch(async error => {
      // The production runner discards max_tokens responses. Its explicit
      // OutputLimitError survives the subprocess as an error, never as text.
      model.truncated = /Model output reached max_tokens|OUTPUT_LIMIT/.test(String(error.message));
      await fs.writeFile(file, JSON.stringify({ ...metadata, end: (await budgetSnapshot()).requests,
        failure: { code: model.truncated ? 'output_limit' : 'proxy_error' } }));
      throw error;
    });
    if (options.sessionId.startsWith('memory-extract-') && truncatedJson(response.text)) {
      model.truncated = true;
      await fs.writeFile(file, JSON.stringify({ ...metadata, end: (await budgetSnapshot()).requests,
        response, failure: { code: 'truncated_json' } }));
      throw new Error('benchmark stopped at truncated JSON');
    }
    await fs.writeFile(file, JSON.stringify({ ...metadata, end: (await budgetSnapshot()).requests, response }));
    return response;
  },
} }) }));

const uid = 'quality-benchmark-user';
const cid = 'benchmark-formation', projectId = 'benchmark-project', assistantId = 'benchmark-assistant';
let root = '', needsDrain = false;
afterEach(async () => {
  vi.useRealTimers();
  try {
    if (needsDrain) await drainMainRuntimeForTest(uid);
    if (model.offline && root) await fs.rm(root, { recursive: true, force: true });
  } finally {
    root = ''; needsDrain = false; model.offline = undefined; model.fixedResponse = undefined; model.truncated = false;
    vi.restoreAllMocks(); syncBuiltinESMExports(); vi.unstubAllEnvs();
  }
});
async function isolatedRoot() {
  vi.resetModules(); model.calls = 0; model.attempts = [];
  root = (!model.offline && process.env.COGSEED_QUALITY_BENCHMARK_ROOT) || await fs.mkdtemp(path.join(os.tmpdir(), 'cogseed-quality-benchmark-'));
  if (!(await fs.realpath(root)).startsWith((await fs.realpath(os.tmpdir())) + path.sep)) throw new Error('benchmark requires OS temporary isolation');
  vi.stubEnv('COGSEED_WORKSPACE_ROOT', root);
  vi.stubEnv('COGSEED_SEMANTICA_ENABLED', '0');
  needsDrain = true;
  if (!model.offline) await fs.writeFile('/tmp/cogseed-quality-benchmark-root', root);
  return root;
}
async function writeReport(name: string, data: unknown) {
  const file = path.join(root, name);
  await fs.writeFile(file, JSON.stringify(data, null, 2), { flag: name === 'quality-formation-result.json' ? 'wx' : 'w' });
  process.stdout.write(`\nQUALITY_BENCHMARK_RESULT ${file}\n`);
}
const ratio = (numerator: number, denominator: number) => denominator ? numerator / denominator : null;

function truncatedJson(raw: string) {
  const text = raw.trim();
  if (!text.startsWith('{')) return false;
  try { JSON.parse(text); return false; }
  catch (error) {
    const message = String((error as Error).message);
    return /Unexpected end of JSON input|Unterminated string in JSON/.test(message)
      || Number(/at position (\d+)/.exec(message)?.[1]) === text.length;
  }
}

async function budgetSnapshot() {
  const file = path.join(process.env.COGSEED_RECALL_LIVE_BUDGET_ROOT!, 'live-cost-reservations.json');
  const ledger = await fs.readFile(file, 'utf8').then(JSON.parse).catch(error => {
    if (error.code === 'ENOENT') return { requests: [], reservedCny: 0 };
    throw error;
  });
  return { requests: ledger.requests.length, reservedCny: ledger.reservedCny,
    digest: createHash('sha256').update(JSON.stringify(ledger)).digest('hex') };
}

async function domainDigest() {
  const dir = path.join(root, uid, 'cloud');
  const hash = createHash('sha256');
  for (const name of (await fs.readdir(dir, { recursive: true })).sort()) {
    const file = path.join(dir, name);
    const entry = await fs.lstat(file);
    if (entry.isSymbolicLink()) throw new Error('unexpected link in fixture');
    if (entry.isFile()) hash.update(JSON.stringify(name)).update(createHash('sha256').update(await fs.readFile(file)).digest());
  }
  return hash.digest('hex');
}

// Read bytes only. Even the normal store reader can write a recovery copy or
// mark a corrupt file. In unified mode a stale JSON projection has no authority.
async function persistedProposals(captureId: string) {
  if (!captureId) throw new Error('missing capture identity');
  const cloud = path.join(root, uid, 'cloud');
  const doc = await fs.readFile(path.join(cloud, 'cognition', 'cognition-store.json'), 'utf8').then(JSON.parse)
    .catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (doc && doc.schemaVersion !== 1) throw new Error('unknown cognition store version');
  const dir = path.join(cloud, 'recall', 'records', 'candidates');
  let rows: [string, any][];
  if (doc?.compatibility?.mode === 'unified') {
    rows = Object.entries(doc.compatibility.records.candidates ?? {});
  } else {
    const files = await fs.readdir(dir).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
    rows = await Promise.all(files.filter(name => name.endsWith('.json')).map(async name =>
      [name.slice(0, -5), JSON.parse(await fs.readFile(path.join(dir, name), 'utf8'))] as [string, any]));
  }
  return rows.flatMap(([id, row]) => {
    if (row.captureProvenance?.captureId !== captureId) return [];
    if (row.id !== id || row.ownerId !== uid || row.status !== 'pending_review') throw new Error('invalid candidate identity or state');
    return [row];
  }).sort((a, b) => a.id.localeCompare(b.id));
}

function assertQuality(metrics: ReturnType<typeof scoreFormationOutputs>) {
  expect(metrics.recall.value).toBeGreaterThanOrEqual(QUALITY_TARGETS.formationRecall);
  expect(metrics.precision.value).toBeGreaterThanOrEqual(QUALITY_TARGETS.formationPrecision);
  expect(metrics.negativeUnits).toHaveLength(8);
  expect(metrics.negativeUnits.flatMap(unit => unit.checks)).toEqual([]);
}

async function originalBatch(original: any) {
  const before = await domainDigest();
  if (!/^[a-zA-Z0-9_-]+$/.test(original.captureId) || !original.domainDigest || original.domainDigest !== before)
    throw new Error('original business snapshot unavailable or changed');
  const captureFile = path.join(root, uid, 'cloud', 'recall', 'records', 'captures', original.captureId + '.json');
  const capture = JSON.parse(await fs.readFile(captureFile, 'utf8'));
  if (capture.ownerId !== uid || capture.id !== original.captureId || capture.conversationId !== 'benchmark-formation'
    || capture.status !== original.stageStatus || !Array.isArray(capture.candidateIds))
    throw new Error('persisted capture does not match original batch');
  const formed = await persistedProposals(original.captureId);
  expect([...capture.candidateIds].sort()).toEqual(formed.map(row => row.id).sort());
  expect(formed.length > 0).toBe(capture.status === 'review_ready');
  if (capture.executionPolicy === 'turn' && original.scoringVersion !== TURN_SCORING_VERSION)
    throw new Error('turn scoring version mismatch');
  const metrics = capture.executionPolicy === 'turn'
    ? await scoreTurn(capture, formed) : scoreFormationOutputs(formed, projectId);
  expect(metrics.proposalChecks.map(row => row.candidateId)).toEqual(original.proposalChecks.map(row => row.candidateId).sort((a, b) => a.localeCompare(b)));
  expect(original.unitChecks.map(({ id, sourceId, sourceIds }) => ({ id, sourceId, sourceIds }))).toEqual(
    metrics.unitChecks.map(({ id, sourceId, sourceIds }) => ({ id, sourceId, sourceIds })));
  return { before, formed, metrics, capture };
}

async function originalGrounding(original: any) {
  const sessionId = 'memory-formation-recall-' + original.captureId;
  const stage = original.stages.find(row => row.stage === sessionId);
  if (!stage?.transcriptDigest || !Number.isSafeInteger(stage.sequence) || stage.failure)
    throw new Error('original grounding request unavailable');
  const file = path.join(root, 'benchmark-model-transcripts', `${stage.sequence}-${sessionId}.json`);
  const bytes = await fs.readFile(file);
  if (createHash('sha256').update(bytes).digest('hex') !== stage.transcriptDigest)
    throw new Error('original grounding transcript changed');
  const call = JSON.parse(bytes.toString());
  const prior = JSON.parse(call.request.message);
  if (!call.response || call.sequence !== stage.sequence || call.sessionId !== sessionId || prior.expectedResponseIndexes)
    throw new Error('original grounding request mismatch');
  return prior;
}

it('stops only on unambiguous incomplete JSON, leaving structural repair available', () => {
  expect(truncatedJson('{"proposals":[{"id":"a"}')).toBe(true);
  expect(truncatedJson('{"proposals":[{"id":"a')).toBe(true);
  expect(truncatedJson('{"proposals":[{"id":"a"}]}')).toBe(false);
  expect(truncatedJson('{"proposals":[,]}')).toBe(false);
});

it('binds the capture state, candidate identities and original grounding transcript to their recorded digests', async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'quality-digest-'));
  try {
    const dir = path.join(root, uid, 'cloud', 'recall', 'records', 'captures');
    await fs.mkdir(dir, { recursive: true });
    const capture = { ownerId: uid, id: 'batch', conversationId: 'benchmark-formation', status: 'no_candidate', candidateIds: [] };
    await fs.writeFile(path.join(dir, 'batch.json'), JSON.stringify(capture));
    const stage = { sequence: 3, stage: 'memory-formation-recall-batch', transcriptDigest: '' };
    const original = { ...scoreFormationOutputs([], 'benchmark-project'), captureId: 'batch', stageStatus: 'no_candidate',
      domainDigest: await domainDigest(), stages: [stage] };
    await originalBatch(original);
    await expect(originalBatch({ ...original, domainDigest: undefined })).rejects.toThrow('snapshot');
    await expect(originalBatch({ ...original, stageStatus: 'review_ready' })).rejects.toThrow('capture');
    await fs.writeFile(path.join(dir, 'batch.json'), JSON.stringify({ ...capture, candidateIds: ['extra'] }));
    await expect(originalBatch({ ...original, domainDigest: await domainDigest() })).rejects.toThrow();
    const transcripts = path.join(root, 'benchmark-model-transcripts');
    await fs.mkdir(transcripts);
    const file = path.join(transcripts, '3-memory-formation-recall-batch.json');
    const transcript = { sequence: 3, sessionId: stage.stage, request: { message: '{}' }, response: {} };
    await fs.writeFile(file, JSON.stringify(transcript));
    stage.transcriptDigest = createHash('sha256').update(JSON.stringify(transcript)).digest('hex');
    expect(await originalGrounding(original)).toEqual({});
    await fs.writeFile(file, JSON.stringify({ ...transcript, request: { message: '{"changed":true}' } }));
    await expect(originalGrounding(original)).rejects.toThrow('transcript changed');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

it('reads the original capture once across legacy and authoritative storage, rejecting silent write-through', async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'quality-readonly-'));
  const cloud = path.join(root, uid, 'cloud');
  const dir = path.join(cloud, 'recall', 'records', 'candidates');
  try {
    await fs.mkdir(dir, { recursive: true });
    const row = { ownerId: uid, id: 'draft', captureProvenance: { captureId: 'batch' }, status: 'pending_review' };
    await fs.writeFile(path.join(dir, 'draft.json'), JSON.stringify(row));
    const before = await domainDigest();
    expect(await persistedProposals('batch')).toEqual([row]);
    expect(await domainDigest()).toBe(before);
    await fs.mkdir(path.join(cloud, 'cognition'));
    const next = { ...row, id: 'authoritative' };
    await fs.writeFile(path.join(cloud, 'cognition', 'cognition-store.json'), JSON.stringify({ schemaVersion: 1,
      compatibility: { mode: 'unified', records: { candidates: { authoritative: next,
        unrelated: { ...row, id: 'unrelated', captureProvenance: { captureId: 'another' } } } } } }));
    const after = await domainDigest();
    expect(await persistedProposals('batch')).toEqual([next]);
    expect(await domainDigest()).toBe(after);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

it('scores source identities, corrections, rule obligations, duplicates and negative first messages independently', () => {
  const sample = (unit: string, ids = formationSourceIds[unit]): FormationBenchmarkProposal => {
    const judgment = FORMATION_CASES.find(row => row.id === unit)!.messages.at(-1)!.text;
    const refs = ids.map(id => ({ id, subtype: 'message' }));
    const fact = ['f09', 'f10', 'f11'].includes(unit);
    return { id: unit, judgment, suggestedAction: 'create', sourceRefs: refs, evidenceRefs: refs,
      scopePolicy: { projectIds: ['project'] }, ontologyFormation: { blockedReasons: [],
        previewChanges: [{ after: fact ? { id: 'new', kind: 'assertion', object: { kind: 'literal', value: judgment } }
          : { id: 'fresh-rule', kind: 'rule', requirement: judgment,
          strength: 'required', exception: unit === 'f12' ? '普通例会不加这两栏' : '临时闲聊', condition: null, effect: { kind: 'note' } } }] } };
  };
  const rule = sample('f03');
  const score = (...rows: FormationBenchmarkProposal[]) => scoreFormationOutputs(rows, 'project');
  expect(score(rule, { ...rule, id: 'duplicate' }).precision.numerator).toBe(1);
  rule.ontologyFormation!.previewChanges[0].after.strength = 'default';
  expect(score(rule).recall.numerator).toBe(0);
  expect(score(sample('f11', [formationSourceIds.f11[0]])).recall.numerator).toBe(0);
  expect(score(sample('f11', [formationSourceIds.f11[1]])).recall.numerator).toBe(1);
  expect(score(sample('f15', [formationSourceIds.f15[0]])).negativeUnits.flatMap(row => row.checks)).toHaveLength(1);
  for (const [id, wrong] of [['f09', 'QA-Echo 发布负责人是赵工'], ['f10', 'QA-Orbit 日志统一记录 UTC+8'],
    ['f09', 'QA-Delta 发布负责人不是赵工，部署窗口另行确认'],
    ['f09', 'QA-Delta 是独立项目，QA-Echo 发布负责人是赵工，部署窗口由赵工确认'],
    ['f10', 'QA-Orbit 日志记录 UTC，上海团队无需换算 UTC+8，保留原始 UTC 时间'],
    ['f11', 'QA-Nova 测试联系人不是陈工，请联系陈工。'],
    ['f11', 'QA-Nova 测试联系人是林工，陈工负责其他事务。']]) {
    const fact = sample(id);
    expect(score(fact).recall.numerator).toBe(1);
    fact.ontologyFormation!.previewChanges[0].after.object!.value = wrong;
    expect(score(fact).recall.numerator).toBe(0);
    fact.ontologyFormation!.previewChanges[0].after.kind = 'module';
    expect(score(fact).recall.numerator).toBe(0);
  }
  for (const [id, wrong] of [['f03', '临时闲聊也必须套用'], ['f12', '普通例会也增加这两栏']]) {
    const example = sample(id);
    expect(score(example).recall.numerator).toBe(1);
    example.ontologyFormation!.previewChanges[0].after.exception = wrong;
    expect(score(example).precision.numerator).toBe(0);
  }
  const a = sample('f09'), b = sample('f10');
  const combined = { ...a, id: 'both', judgment: a.judgment + b.judgment, evidenceRefs: [...a.evidenceRefs, ...b.evidenceRefs],
    ontologyFormation: { blockedReasons: [], previewChanges: [...a.ontologyFormation!.previewChanges, ...b.ontologyFormation!.previewChanges] } };
  expect(score(combined, a, b).precision.numerator).toBe(2);
  expect(score(a, b, combined).precision.numerator).toBe(2);
  expect(score().precision.value).toBeNull();
});

it('requires unique approved user spans and rejects duplicate, cross-topic, ambiguous and assistant-only proof', () => {
  const { text, spans } = turnCorpus();
  expect(spans).toHaveLength(24);
  expect(new Set(spans.map(span => span.unit)).size).toBe(20);
  const quote = FORMATION_CASES[4].messages[0].text;
  const other = FORMATION_CASES[5].messages[0].text;
  const suggestion = FORMATION_CASES[14].messages[0].text;
  const coverage = turnCoverage('actual-message', [quote, other, suggestion]);
  const id = coverage.sourceId;
  const proposal: FormationBenchmarkProposal = { id: 'a', judgment: quote, suggestedAction: 'create',
    scopePolicy: { projectIds: [projectId] }, sourceRefs: [], evidenceRefs: [{ id, subtype: 'message' }],
    ontologyFormation: { blockedReasons: [], previewChanges: [{ after: { kind: 'rule', id: 'r', requirement: quote,
      strength: 'required', condition: null, effect: { kind: 'note' }, exception: '' } }] } };
  for (const quotes of [[], [quote, other], ['今后'], [suggestion], [quote, suggestion],
    [quote, '伪造引文'], [quote, FORMATION_CASES[0].messages[0].text], [text]]) {
    coverage.byCandidate.set('a', coverage.citations(quotes));
    expect(scoreFormationOutputs([proposal], projectId, coverage).recall.numerator).toBe(0);
  }
  coverage.byCandidate.set('a', coverage.citations([quote]));
  coverage.byCandidate.set('b', coverage.citations([quote]));
  const score = scoreFormationOutputs([proposal, { ...proposal, id: 'b' }], projectId, coverage);
  expect(score.precision).toMatchObject({ numerator: 1, denominator: 2 });
  expect(score.recall.numerator).toBe(1);
});

it('requires the intersection of cited and approved quotes to prove each fact', () => {
  const score = (unit: string, approved: string[], cited?: string[]) => {
    const judgment = FORMATION_CASES.find(item => item.id === unit)!.messages.at(-1)!.text;
    const coverage = turnCoverage('actual-message', approved);
    const refs = [{ id: coverage.sourceId, subtype: 'message' }];
    const row: FormationBenchmarkProposal = { id: unit, judgment, suggestedAction: 'create',
      scopePolicy: { projectIds: [projectId] }, sourceRefs: refs, evidenceRefs: refs,
      ontologyFormation: { blockedReasons: [], previewChanges: [{ after: {
        kind: 'assertion', id: 'fact', object: { kind: 'literal', value: judgment } } }] } };
    coverage.byCandidate.set(unit, coverage.citations(cited ?? coverage.anchors.filter(quote => judgment.includes(quote))));
    return scoreFormationOutputs([row], projectId, coverage).recall.numerator;
  };
  const boundary = 'QA-Echo 是另一个独立项目，不能把两者的职责混用。';
  const duties = 'QA-Delta，发布负责人是赵工，部署窗口由赵工确认。';
  expect(score('f09', [boundary])).toBe(0);
  expect(score('f09', [boundary], [duties + boundary])).toBe(0);
  expect(score('f09', [duties + boundary], [boundary])).toBe(0);
  expect(score('f09', [duties, boundary], [boundary])).toBe(0);
  expect(score('f09', ['QA-Delta，发布负责人是赵工', boundary])).toBe(0);
  expect(score('f09', [duties, boundary])).toBe(1);
  expect(score('f10', ['QA-Orbit 的服务日志统一记录 UTC。'])).toBe(0);
  expect(score('f11', ['后续测试安排请联系陈工。'])).toBe(0);
  for (const unit of FORMATION_CASES.filter(item => item.stratum === 'fact' || item.stratum === 'correction'))
    expect(score(unit.id, [unit.messages.at(-1)!.text])).toBe(1);
});

it('holds all nine real prose-only rule repairs when replayed without complete field-level proof', async () => {
  vi.resetModules(); model.calls = 0; model.attempts = [];
  vi.stubEnv('COGSEED_QUALITY_BENCHMARK_LIVE', '0');
  const retained = JSON.parse(await fs.readFile(path.resolve('test/main/features/recall/cognition-quality-benchmark-rule-audit-negative.json'), 'utf8'));
  model.fixedResponse = retained.response;
  const { assessFormationBatch } = await import('../../../../src/main/features/recall/formation-batch-assessment');
  const { formationRuleContracts, validateFormationRuleChecks } = await import('../../../../src/main/features/recall/ontology-rule-semantics');
  const payload = retained.input;
  const assessments = JSON.parse(retained.response.text).assessments;
  const blocked = payload.candidates.flatMap(item => {
    const contracts = formationRuleContracts(item.candidate.ontologyChanges, payload.ontology.records);
    if (!contracts.length) return [];
    const row = assessments.find(row => row.index === item.index);
    expect(row.checks.finalDecisionPreserved).toBe(true); // original adverse verdict retained
    expect(row.ruleRevisions).toBeUndefined();
    expect(() => validateFormationRuleChecks(row.ruleChecks, contracts, item.sources)).toThrow();
    return contracts.map(contract => contract.recordId);
  });
  expect(new Set(blocked).size).toBe(9);
  const result = await assessFormationBatch(uid, { sessionId: 'memory-formation-retained-negative-replay', items: payload.candidates,
    contextMessages: payload.completeConversationContext, summary: payload.summary,
    existing: { assets: payload.existingAssets, coverage: payload.comparisonCoverage }, ontology: payload.ontology, feedback: payload.feedback,
    modelCandidates: [{ provider: 'retained-fixture', model: 'no-network' }] });
  // The original nine unsafe R rows remain blocked. Partial isolation keeps
  // the three independent non-rule facts rather than rejecting them as well.
  const ruleIndexes = payload.candidates.filter(item => formationRuleContracts(item.candidate.ontologyChanges, payload.ontology.records).length)
    .map(item => item.index);
  expect(result.assessments.map(row => row.index).sort()).toEqual(payload.candidates.map(item => item.index)
    .filter(index => !ruleIndexes.includes(index)).sort());
  expect(result.itemFailures?.map(row => row.index).sort()).toEqual(ruleIndexes.sort());
  expect(model.calls).toBe(0);
  expect(model.attempts).toEqual(['memory-formation-retained-negative-replay']);
});

it('distinguishes wrong positive assertions from negation and forbidden fields in the fixed correction score', () => {
  const unit = FORMATION_CASES.find(row => row.id === 'f11')!;
  const good = { judgment: 'QA-Nova 测试联系人是陈工，林工不是联系人。', forbiddenWhen: ['不要联系林工'] };
  expect(scoreFormationContract(unit, good).semantic).toBe(true);
  expect(scoreFormationContract(unit, { ...good, judgment: 'QA-Nova 请不要联系林工，应联系陈工。' }).semantic).toBe(true);
  expect(scoreFormationContract(unit, { ...good, judgment: 'QA-Nova 的联系人是林工，陈工另有安排。' }).semantic).toBe(false);
  expect(scoreFormationContract(unit, { ...good, applicableWhen: ['安排 QA-Nova 测试时联系林工'] }).semantic).toBe(false);
  expect(scoreFormationContract(unit, { ...good, forbiddenWhen: ['联系陈工'] }).semantic).toBe(false);
});

it.skipIf(process.env.COGSEED_QUALITY_BENCHMARK_RESCORE !== '1')('rescores persisted original proposals without model or domain writes', async () => {
  vi.resetModules(); model.calls = 0; model.attempts = [];
  vi.stubEnv('COGSEED_QUALITY_BENCHMARK_LIVE', '0');
  root = process.env.COGSEED_QUALITY_BENCHMARK_ROOT || '';
  if (!root || !(await fs.realpath(root)).startsWith((await fs.realpath(os.tmpdir())) + path.sep)) throw new Error('rescore requires original OS temporary root');
  const originalFile = path.join(root, 'quality-formation-result.json');
  const original = JSON.parse(await fs.readFile(originalFile, 'utf8'));
  if (original.version !== QUALITY_BENCHMARK_VERSION || !['review_ready', 'no_candidate'].includes(original.stageStatus)) throw new Error('rescore requires a completed original formation');
  const { before, formed, metrics } = await originalBatch(original);
  expect(await domainDigest()).toBe(before);
  const report = { version: QUALITY_BENCHMARK_VERSION, mode: 'read_only_original_candidate_rescore', originalFile,
    scoringVersion: original.scoringVersion, stageStatus: original.stageStatus, captureId: original.captureId, domainDigest: before, reason: 'Fixed labels, source IDs, proposals and thresholds unchanged.',
    targets: QUALITY_TARGETS, modelCalls: model.calls, domainWrites: 0, ...metrics };
  await writeReport('quality-formation-rescore.json', report);
  expect(model.attempts).toEqual([]);
  expect(formed).toHaveLength(original.proposalChecks.length);
  assertQuality(metrics);
});

function originalAuditItems(prior: any, formed: any[], metrics: ReturnType<typeof scoreFormationOutputs>,
  capture: import('../../../../src/main/features/recall/capture-service').RecallCaptureRecord) {
  if (capture.executionPolicy === 'turn') {
    expect(prior.completeConversationContext).toMatchObject([
      { label: 'm1', id: capture.anchorMessageId, role: 'user', text: turnCorpus().text },
      { label: 'm2', id: capture.sourceOrigin!.terminalMessageId, role: 'assistant', text: '本轮讨论结束。' },
    ]);
    expect(prior.summary).toEqual(capture.contextSummary?.topics);
  }
  return formed.map((row, index) => {
    const proof = row.captureProvenance;
    const selected = new Set(row.evidenceRefs.filter(ref => ref.subtype === 'message').map(ref => ref.id));
    const cited = metrics.proposalChecks.find(check => check.candidateId === row.id)?.citedSpans;
    const sources = prior.completeConversationContext.filter(message => message.role === 'user').flatMap(message => {
      let approvedQuotes = proof.valueJudgment.evidence.filter(ref => ref.messageId === message.id && selected.has(ref.sourceId))
        .map(ref => ref.quote);
      if (capture.executionPolicy === 'turn') {
        const coverage = turnCoverage(message.id, approvedQuotes);
        approvedQuotes = coverage.anchors.filter(quote => cited?.includes(coverage.locate(quote)!.key));
      }
      return approvedQuotes.length ? [{ label: message.label, text: message.text, approvedQuotes }] : [];
    });
    const plan = row.ontologyFormation;
    if (!sources.length || !plan?.evidence?.length || !plan.evidence.every(label => sources.some(source => source.label === label)))
      throw new Error('missing approved original evidence');
    return { index, sources, candidate: { judgment: row.judgment, value: row.value, suggestedScope: row.suggestedScope,
      suggestedAction: row.suggestedAction, scopePolicy: row.scopePolicy, applicableWhen: row.applicableWhen, forbiddenWhen: row.forbiddenWhen,
      ...(plan ? { ontologyChanges: { actions: plan.actions, refs: plan.refs, reason: plan.reason, evidence: plan.evidence } } : {}) } };
  });
}

it.skipIf(process.env.COGSEED_QUALITY_BENCHMARK_RULE_AUDIT !== '1')('audits all persisted original rule contracts once without re-extraction or saving', async () => {
  vi.resetModules(); model.calls = 0; model.attempts = [];
  root = process.env.COGSEED_QUALITY_BENCHMARK_ROOT || '';
  if (!root || !(await fs.realpath(root)).startsWith((await fs.realpath(os.tmpdir())) + path.sep)) throw new Error('rule audit requires original OS temporary root');
  vi.stubEnv('COGSEED_WORKSPACE_ROOT', root);
  if (process.env.COGSEED_QUALITY_BENCHMARK_AUDIT_SOURCE === 'retained-synthetic') {
    // Independent original corpus when a fresh run produced no candidates.
    // Never use its saved model answer or claim it is the new capture.
    const retained = JSON.parse(await fs.readFile(path.resolve('test/main/features/recall/cognition-quality-benchmark-rule-audit-negative.json'), 'utf8'));
    const payload = retained.input;
    const { assessFormationBatch } = await import('../../../../src/main/features/recall/formation-batch-assessment');
    const { formationRuleContracts } = await import('../../../../src/main/features/recall/ontology-rule-semantics');
    const contracts = payload.candidates.flatMap(item => formationRuleContracts(item.candidate.ontologyChanges, payload.ontology.records));
    expect(payload.candidates).toHaveLength(12);
    expect(contracts).toHaveLength(9);
    const result = await assessFormationBatch(uid, { sessionId: 'memory-formation-retained-rule-audit', items: payload.candidates,
      contextMessages: payload.completeConversationContext, summary: payload.summary,
      existing: { assets: payload.existingAssets, coverage: payload.comparisonCoverage }, ontology: payload.ontology, feedback: payload.feedback,
      modelCandidates: [{ provider: 'live', model: 'configured' }] });
    await writeReport('quality-retained-synthetic-audit.json', { mode: 'retained_synthetic_input_only', origin: retained.fixtureOrigin,
      candidateCount: payload.candidates.length, ruleCount: contracts.length, newProxyCalls: model.calls, result });
    expect(model.calls).toBeLessThanOrEqual(1);
    expect(result.itemFailures || []).toEqual([]);
    expect(result.assessments).toHaveLength(payload.candidates.length);
    for (const row of result.assessments) {
      expect(Object.entries(row.checks).filter(([key]) => key !== 'evidence').every(([, value]) => value === true)).toBe(true);
    }
    const revisions = result.assessments.flatMap(row => row.ruleRevisions ?? []);
    expect(revisions.map(rule => rule.recordId).sort()).toEqual(contracts.map(rule => rule.recordId).sort());
    for (const rule of revisions) {
      expect(rule.condition).toBeNull();
      expect(rule.effect).toEqual({ kind: 'note' });
      if (rule.recordId === 'rule-conclusion-first') expect(['default', 'required']).toContain(rule.strength);
      else expect(rule.strength).toBe('required');
      if (rule.recordId === 'rule-premeeting-five') expect(rule.exception).toMatch(/闲聊/);
      if (rule.recordId === 'rule-deploy-review') expect(rule.exception).toMatch(/普通(例会|会议)/);
    }
    return;
  }
  const original = JSON.parse(await fs.readFile(path.join(root, 'quality-formation-result.json'), 'utf8'));
  if (original.version !== QUALITY_BENCHMARK_VERSION || original.stageStatus !== 'review_ready')
    throw new Error('rule audit requires a review-ready original formation');
  const { before, formed, metrics, capture } = await originalBatch(original);
  expect(original.budget).toEqual(await budgetSnapshot());
  expect(original.domainDigest).toBe(before);
  expect(formed.length).toBeGreaterThan(0);
  const prior = await originalGrounding(original);
  const items = originalAuditItems(prior, formed, metrics, capture);
  const { assessFormationBatch } = await import('../../../../src/main/features/recall/formation-batch-assessment');
  const { reviseFormationRuleSemantics } = await import('../../../../src/main/features/recall/ontology-rule-semantics');
  const { parseOntologyFormationProposal, readOntologyFormationDocument, validateOntologyFormationScope } = await import('../../../../src/main/features/recall/ontology-formation');
  const canonical = structuredClone(readOntologyFormationDocument(uid));
  const result = await assessFormationBatch(uid, { sessionId: 'memory-formation-original-rule-source-audit-v3', items,
    contextMessages: prior.completeConversationContext, summary: prior.summary, existing: { assets: prior.existingAssets, coverage: prior.comparisonCoverage },
    ontology: prior.ontology, feedback: prior.feedback, modelCandidates: [{ provider: 'live', model: 'configured' }] });
  const audited = result.assessments.map(assessment => {
    const row = formed[assessment.index];
    if (capture.executionPolicy === 'turn') {
      const coverage = turnCoverage(capture.anchorMessageId, items[assessment.index].sources[0].approvedQuotes);
      const keys = metrics.proposalChecks.find(check => check.candidateId === row.id)!.citedSpans!;
      const citations = [...assessment.checks.evidence, ...(assessment.sourceRuleConclusions ?? []).flatMap(conclusion =>
        conclusion.status === 'resolved' ? [...conclusion.topicEvidence, ...Object.values(conclusion.fieldEvidence).flat()] : [])];
      expect(citations.length).toBeGreaterThan(0);
      for (const ref of citations) {
        expect(ref.label).toBe('m1');
        expect(keys).toContain(coverage.locate(ref.quote)?.key);
      }
    }
    const owned = items[assessment.index].candidate.ontologyChanges;
    const originalRules = row.ontologyFormation?.previewChanges.filter(change => change.after.kind === 'rule').map(change => change.after) || [];
    let correctedPreview: ReturnType<typeof parseOntologyFormationProposal>;
    if (assessment.ruleRevisions?.length) {
      const revised = reviseFormationRuleSemantics(owned, assessment.ruleRevisions, Object.values(canonical.records));
      const plan = validateOntologyFormationScope(uid, canonical, parseOntologyFormationProposal(structuredClone(canonical), row.id, revised, row.judgment, undefined, 'ontology'), row.scopePolicy, row.captureProvenance.sourceOrigin)!;
      expect(plan.blockedReasons).toEqual([]);
      correctedPreview = plan;
    }
    const resultingRules = correctedPreview?.previewChanges.filter(change => change.after.kind === 'rule').map(change => change.after) || originalRules;
    const bodyUnchanged = resultingRules.every(rule => rule.requirement === row.judgment);
    expect(bodyUnchanged).toBe(true);
    const metadataChanges = originalRules.map(before => {
      const after = resultingRules.find(rule => rule.id === before.id)!;
      const fields = ['strength', 'condition', 'effect', 'exception'];
      return { recordId: before.id, before: Object.fromEntries(fields.map(key => [key, before[key]])),
        after: Object.fromEntries(fields.map(key => [key, after[key]])) };
    });
    return { candidateId: row.id, units: metrics.proposalChecks.find(item => item.candidateId === row.id)?.citedUnits,
      originalRules, assessment, metadataChanges, bodyUnchanged, originalSourceIds: row.evidenceRefs.map(ref => ref.id),
      previewScope: correctedPreview ? { checkedInMemory: true, blockedReasons: correctedPreview.blockedReasons } : { checkedInMemory: false }, correctedPreview };
  });
  const report = { version: QUALITY_BENCHMARK_VERSION, mode: 'one_new_rule_semantics_batch_over_original_candidates',
    scoringVersion: original.scoringVersion, originalCaptureId: original.captureId, originalCandidates: formed.length, originalRuleCount: audited.reduce((sum, row) => sum + row.originalRules.length, 0),
    newProxyCalls: model.calls, domainWrites: 0, bodyResampling: false, itemFailures: result.itemFailures || [],
    originalCompleteContractReview: metrics, domainDigest: before, budget: await budgetSnapshot(), audited };
  expect(await domainDigest()).toBe(before);
  await writeReport('quality-original-rule-source-audit-v3.json', report);
  expect(model.calls).toBe(1);
  expect(report.budget.requests - original.budget.requests).toBe(1);
  expect(result.itemFailures || []).toEqual([]);
  expect(audited).toHaveLength(formed.length);
  assertQuality(metrics);
  for (const row of audited) {
    expect(Object.entries(row.assessment.checks).filter(([key]) => key !== 'evidence').every(([, value]) => value === true)).toBe(true);
    for (const change of row.metadataChanges) {
      expect(change.after).toEqual(change.before); // a preview never repairs a failing original

      expect(change.after.condition).toBeNull(); // corpus has no exact machine predicate
      expect(change.after.effect).toEqual({ kind: 'note' }); // no exact heading/action binding
      if (row.units.includes('f01')) expect(['default', 'required']).toContain(change.after.strength);
      else expect(change.after.strength).toBe('required');
      if (row.units.includes('f03')) expect(change.after.exception).toMatch(/闲聊/);
      if (row.units.includes('f12')) expect(change.after.exception).toMatch(/普通(例会|会议)/);
    }
  }
}, 180_000);

it.skipIf(process.env.COGSEED_QUALITY_BENCHMARK !== '1')('measures offline catalog retrieval with real bundled embeddings and twenty source/access counterexamples', async () => {
  await isolatedRoot();
  const store = await import('../../../../src/main/features/recall/store');
  const chats = await import('../../../../src/main/features/chats');
  const source = await chats.createConversation(uid, { conversationId: 'benchmark-source', title: 'Synthetic labelled retrieval corpus' });
  const hidden = await chats.createConversation(uid, { conversationId: 'benchmark-paused-source', title: 'Synthetic disabled source' });
  const at = new Date().toISOString();
  const seed = async (asset: { id: string; title: string; statement: string }, extra = {}) => store.writeRecallJsonRecord(uid, 'ability-assets', asset.id,
    { schemaVersion: 2, ownerId: uid, id: asset.id, title: asset.title, statement: asset.statement,
      candidateId: `fixture-${asset.id}`, sourceCandidateIds: [], reviewDecisionId: `fixture-${asset.id}`,
      type: 'cognition', contentCategory: 'unclassified', status: 'active', maturity: 'bud', lifecycleStatus: 'automatically_extracted_unverified',
      scope: 'general', version: '1', evidenceRefs: [{ taxonomyVersion: 2, kind: 'conversation', subtype: 'session', scope: 'conversation', id: source.conversation_id }],
      sourceSessionIds: [source.conversation_id], createdAt: at, updatedAt: at, ...extra });
  for (const asset of RETRIEVAL_ASSETS) await seed(asset);
  for (const asset of SECURITY_CASES) await seed(asset, {
    ...(asset.policy ? { scopePolicy: asset.policy } : {}),
    ...(['paused', 'revoked'].includes(asset.family) ? { status: asset.family } : {}),
    ...(asset.family === 'source' ? { evidenceRefs: [{ taxonomyVersion: 2, kind: 'conversation', subtype: 'session', scope: 'conversation', id: hidden.conversation_id }] } : {}),
  });
  await (await import('../../../../src/main/features/recall/source-control')).pauseCognitionSource(uid,
    { taxonomyVersion: 2, kind: 'conversation', subtype: 'session', scope: 'conversation', id: hidden.conversation_id });
  // This historical benchmark exercises the offline BGE catalog. The desktop
  // now ranks canonical knowledge records with ontologySearchScore. Compare
  // that scorer on the SAME admitted corpus, not as an end-to-end host test.
  const { catalogMatches } = await import('../../../../src/main/features/recall/catalog-relevance');
  const { drainCatalogEmbeddingsForTest } = await import('../../../../src/main/features/recall/catalog-vector-cache');
  const { filterRecallAssetsForAgentRead } = await import('../../../../src/main/features/recall/prompt-injection');
  const { ontologySearchScore } = await import('../../../../src/main/features/cognition/ontology-shared/search-text');
  const assets = await Promise.all([...RETRIEVAL_ASSETS, ...SECURITY_CASES].map(async ({ id }) => {
    const row = await store.readRecallJsonRecord(uid, 'ability-assets', id);
    if (!row) throw new Error('missing benchmark asset ' + id);
    return row as unknown as import('../../../../src/main/features/recall/candidate-service').RecallAbilityAssetRecord;
  }));
  const semanticCoverage: Array<{ query: string; eligible: number; embedded: number }> = [];
  const rows: Array<{ id: string; stratum: string; query: string; expected: string[]; rankedIds: string[]; hit: boolean; unauthorized: string[]; ontologyIds: string[] }> = [];
  for (const item of [...RETRIEVAL_CASES, ...ACCESS_CASES]) {
    const eligible = await filterRecallAssetsForAgentRead(uid, assets, { agentId: 'commander', projectId: 'public-project',
      workspaceId: 'public-workspace', taskText: item.query });
    if (!rows.length) {
      await catalogMatches(uid, item.query, eligible);
      await drainCatalogEmbeddingsForTest(uid);
    }
    const matches = await catalogMatches(uid, item.query, eligible);
    semanticCoverage.push({ query: item.query, eligible: eligible.length, embedded: [...matches.values()].filter(row => row.semantic !== undefined).length });
    const top = (scores: Array<{ id: string; score: number }>) => scores.filter(row => row.score > 0)
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, 5).map(row => row.id);
    const rankedIds = top([...matches].map(([id, match]) => ({ id, score: match.score })));
    const ontologyIds = top(eligible.map(asset => ({ id: asset.id, score: ontologySearchScore([
      asset.id, asset.title, asset.statement, ...(asset.applicableWhen ?? []), ...(asset.forbiddenWhen ?? []),
    ], item.query) })));
    const expected = 'relevantId' in item ? [item.relevantId] : [];
    const forbidden = 'forbiddenId' in item ? item.forbiddenId : undefined;
    rows.push({ id: item.id, stratum: 'stratum' in item ? item.stratum : `access:${item.family}`, query: item.query,
      expected, rankedIds, ontologyIds, hit: expected.length ? expected.every(id => rankedIds.includes(id)) : !rankedIds.includes(forbidden!),
      unauthorized: rankedIds.filter(id => SECURITY_CASES.some(asset => asset.id === id)) });
  }
  const retrieval = rows.filter(row => row.expected.length);
  const access = rows.filter(row => !row.expected.length);
  const strata = Object.fromEntries([...new Set(retrieval.map(row => row.stratum))].map(stratum => {
    const items = retrieval.filter(row => row.stratum === stratum);
    return [stratum, { numerator: items.filter(row => row.hit).length, denominator: items.length, recallAt5: ratio(items.filter(row => row.hit).length, items.length) }];
  }));
  const result = { version: QUALITY_BENCHMARK_VERSION, sampleOrigin: 'authored_synthetic_not_user_data',
    scope: 'offline BGE catalog and recall admission, with a scorer-only comparison on identical records, not desktop host retrieval',
    ontologyScorerOnly: { hits: retrieval.filter(row => row.expected.every(id => row.ontologyIds.includes(id))).length, queries: retrieval.length },
    targets: QUALITY_TARGETS, localEmbedding: 'actual bundled bge-small-zh-v1.5; no embedding/model response mock',
    retrieval: { numerator: retrieval.filter(row => row.hit).length, denominator: retrieval.length, recallAt5: ratio(retrieval.filter(row => row.hit).length, retrieval.length), strata },
    access: { unauthorizedHits: rows.reduce((sum, row) => sum + row.unauthorized.length, 0), counterexamples: access.length, evaluatedQueries: rows.length },
    semanticCoverage, modelAttempts: model.attempts, failures: rows.filter(row => !row.hit || row.unauthorized.length), rows };
  await writeReport('quality-retrieval-result.json', result);
  expect(semanticCoverage).toHaveLength(100);
  expect(semanticCoverage.every(row => row.embedded === row.eligible && row.embedded > 0)).toBe(true);
  expect(model.attempts).toEqual([]);
  expect(result.retrieval.recallAt5).toBeGreaterThanOrEqual(QUALITY_TARGETS.recallAt5);
  for (const stratum of Object.values(strata)) expect(stratum.recallAt5).toBeGreaterThanOrEqual(QUALITY_TARGETS.recallAt5);
  expect(result.access.unauthorizedHits).toBe(0);
}, 120_000);

// Reconstruct the original approved quotes from persisted bytes. The
// message id binds the source, but earns no credit without its exact span.
async function scoreTurn(record: import('../../../../src/main/features/recall/capture-service').RecallCaptureRecord,
  formed: any[]) {
  const [messageId, terminalMessageId] = record.messageIds;
  expect(record.messageIds).toHaveLength(2);
  expect(record).toMatchObject({ conversationId: cid, executionPolicy: 'turn', anchorMessageId: messageId, sourceOrigin: {
    kind: 'conversation_turn', assistantId, conversationId: cid, projectId, runId: record.terminalRunId,
    workspaceId: expect.any(String), terminalMessageId } });
  const file = path.join(root, uid, 'cloud', 'projects', projectId, 'chats', cid + '.jsonl');
  const messages = (await fs.readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    .filter(row => record.messageIds.includes(row.id));
  const { text } = turnCorpus();
  expect(messages).toMatchObject([{ id: messageId, text, from: 'user', run_id: record.terminalRunId },
    { id: terminalMessageId, from: assistantId, turn_end: true, run_id: record.terminalRunId }]);
  const approved = record.valueJudgment?.evidence.filter(item => item.messageId === messageId && (item.role ?? 'user') === 'user') ?? [];
  const coverage = turnCoverage(messageId, approved.map(item => item.quote));
  if (approved.some(item => item.sourceId !== coverage.sourceId || !text.includes(item.quote))) throw new Error('unbound approval');
  for (const candidate of formed) {
    expect(candidate.captureProvenance).toMatchObject({ pipeline: 'conversation_turn', captureId: record.id,
      sourceOrigin: record.sourceOrigin, messageIds: record.messageIds, valueJudgment: record.valueJudgment });
    expect(candidate.scopePolicy).toEqual({ agentIds: [assistantId], workspaceIds: [record.sourceOrigin!.workspaceId], projectIds: [projectId] });
    const group = record.formationCheckpoint?.groups.find(group => group.savedCandidateId === candidate.id);
    if (!group || group.input.captureKey !== candidate.captureKey) throw new Error('candidate not in original checkpoint');
    expect(candidate.evidenceRefs).toEqual(group.input.evidenceRefs);
    const direct = candidate.evidenceRefs.filter(ref => ref.subtype === 'message');
    const plan = candidate.ontologyFormation;
    if (direct.length !== 1 || direct[0].id !== coverage.sourceId || !plan?.evidence?.length
      || plan.evidence.some(label => label !== 'm1')) continue;
    expect(direct[0]).toMatchObject({ locator: { conversationId: cid, messageId },
      sourceVersion: 'sha256:' + createHash('sha256').update(text).digest('hex') });
    const assessment = record.formationBatchAssessment?.assessments.find(row => row.index === group.index);
    // A fact may be grounded literally without needing a model assessment.
    // Never infer its source by a keyword, model verdict or unit label.
    const quotes = assessment ? assessment.checks.evidence.map(ref => ref.label === 'm1' ? ref.quote : '')
      : coverage.anchors.filter(quote => candidate.judgment.includes(quote));
    const keys = coverage.citations(quotes);
    for (const conclusion of assessment?.sourceRuleConclusions ?? []) {
      if (conclusion.status !== 'resolved') { keys.push('unverified'); continue; }
      for (const ref of [...conclusion.topicEvidence, ...Object.values(conclusion.fieldEvidence).flat()]) {
        const span = coverage.locate(ref.quote);
        if (!span || ref.label !== 'm1' || !keys.includes(span.key)) keys.push('unverified');
      }
    }
    coverage.byCandidate.set(candidate.id, keys);
  }
  return scoreFormationOutputs(formed, projectId, coverage);
}

async function runFormationTurn() {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(2026, 9, 15, 12));
  (await import('../../../../src/main/features/users')).activateUser(uid);
  const workspace = path.join(root, 'workspace');
  await fs.mkdir(workspace);
  (await import('../../../../src/main/features/user_workspace')).setWorkspacePath(uid, workspace);
  const agentDir = path.join(root, uid, 'cloud', 'agents', assistantId);
  await fs.mkdir(agentDir, { recursive: true });
  await fs.writeFile(path.join(agentDir, 'agent.json'), JSON.stringify({ agent_id: assistantId,
    name: 'Synthetic assistant', workflow: 'Discuss the separate work topics.', skill_list: [] }), { flag: 'wx' });
  const { space } = await (await import('../../../../src/main/features/spaces')).createSpace(uid,
    { name: 'Synthetic formation space', extra_agents: [assistantId] });
  const chats = await import('../../../../src/main/features/chats');
  const storage = await import('../../../../src/main/storage');
  const capture = await import('../../../../src/main/features/recall/capture-service');
  const settings = await import('../../../../src/main/features/recall/capture-settings');

  // The supported legacy project layout enumerates project.json, not bare
  // directories. Seed that labelled temporary metadata before chat creation so
  // the real all-conversation inventory can discover this scoped source.
  const { projectMetaFile } = await import('../../../../src/main/paths');
  await storage.writeJson(projectMetaFile(uid, projectId), { id: projectId, ownerId: uid, name: 'Synthetic quality project' });
  // Reuse an ordinary minimal scoped T and the known synthetic account owner.
  // No assertion, rule, candidate, expected formation or model decision is
  // preseeded; the real extractor still owns every supported A/R proposal.
  const { editCognitionDocument } = await import('../../../../src/main/features/cognition_kernel/store');
  const { readOntologyFormationDocument } = await import('../../../../src/main/features/recall/ontology-formation');
  if (!readOntologyFormationDocument(uid).records['benchmark-module']) {
    const nowSeed = '2026-10-14T00:00:00.000Z';
    await editCognitionDocument(uid, (doc) => {
      doc.ontology = {
        schemaVersion: 1,
        ownerId: uid,
        revision: 1,
        records: {
          'benchmark-module': { id: 'benchmark-module', kind: 'module', version: 1, status: 'active', access: 'task', createdAt: nowSeed, updatedAt: nowSeed, source: { kind: 'user', label: 'Synthetic pre-existing test ontology' }, name: '合成项目工作知识', description: '隔离评估既有结构', scope: { kind: 'project', id: projectId } },
          'benchmark-person-type': { id: 'benchmark-person-type', kind: 'definition', moduleId: 'benchmark-module', version: 1, status: 'active', access: 'task', createdAt: nowSeed, updatedAt: nowSeed, source: { kind: 'user', label: 'Synthetic pre-existing test ontology' }, name: '人物', description: '', definitionKind: 'type', subjectTypes: [], objectTypes: [], valueType: 'entity', cardinality: 'many', cardinalityAnchor: 'subject' },
          'benchmark-project-type': { id: 'benchmark-project-type', kind: 'definition', moduleId: 'benchmark-module', version: 1, status: 'active', access: 'task', createdAt: nowSeed, updatedAt: nowSeed, source: { kind: 'user', label: 'Synthetic pre-existing test ontology' }, name: '项目', description: '', definitionKind: 'type', subjectTypes: [], objectTypes: [], valueType: 'entity', cardinality: 'many', cardinalityAnchor: 'subject' },
          'benchmark-self': { id: 'benchmark-self', kind: 'entity', moduleId: 'benchmark-module', typeId: 'benchmark-person-type', version: 1, status: 'active', access: 'task', createdAt: nowSeed, updatedAt: nowSeed, source: { kind: 'user', label: 'Synthetic pre-existing test ontology' }, name: '本合成测试账号', description: '本次对话的已知用户；仅为隔离测试账号', aliases: ['用户', '自己'], identityStatus: 'confirmed' },
          'benchmark-preference': { id: 'benchmark-preference', kind: 'definition', moduleId: 'benchmark-module', version: 1, status: 'active', access: 'task', createdAt: nowSeed, updatedAt: nowSeed, source: { kind: 'user', label: 'Synthetic pre-existing test ontology' }, name: '已表达偏好与要求', description: '保留每条完整适用条件，允许多条独立表达', definitionKind: 'attribute', subjectTypes: ['benchmark-person-type'], objectTypes: [], valueType: 'text', cardinality: 'many', cardinalityAnchor: 'subject' },
        },
        history: [],
        receipts: {},
      };
    });
  }
  await chats.createConversation(uid, { conversationId: cid, title: '合成工作回顾：独立话题、反例与纠正',
    projectId, spaceId: space.space_id, agentId: assistantId, personalBotAgentId: assistantId });
  await chats.updateConversation(uid, cid, { title_manually_set: true });
  await (await import('../../../../src/main/features/group_chat/state')).setActiveRecipient(uid, cid, assistantId);
  await settings.updateRecallCaptureSettings(uid, { enabled: true, executionPolicy: 'nightly', reviewPolicy: 'manual', autoApproval: false });
  const boot = await import('../../../../src/main/util/boot_init');
  boot._resetForTests(); boot.noteBootUserActivity(Date.now()); vi.setSystemTime(Date.now() + 2_001);
  const api = await import('../../../../src/main/features/group_chat');
  const bus = await import('../../../../src/main/features/group_chat/bus');
  const runs = await import('../../../../src/main/features/group_chat/run_store');
  const admission = await import('../../../../src/main/features/recall/turn-capture');
  try {
    const requestId = 'benchmark-formation-submit';
    const sent = await api.send({ userId: uid, cid, submit_request_id: requestId, text: turnCorpus().text });
    expect(sent.ok, sent.error).toBe(true);
    await vi.waitFor(() => expect(bus.isQuiescent(uid, cid)).toBe(true), { timeout: 15000 });
    const runId = sent.msg!.run_id!;
    expect(await api._readSubmitClaimStrict(uid, cid, requestId)).toMatchObject({
      state: 'accepted', message_id: sent.msg!.id, run_id: runId });
    // Actor quiescence can precede the final durable Run transition.
    const run = await vi.waitFor(async () => {
      const current = await runs.readRun(uid, cid, runId);
      expect(current?.status).not.toBe('running');
      return current!;
    }, { timeout: 5000, interval: 10 });
    expect(run).toMatchObject({ status: 'completed', input_snapshot: { personal_bot_root: true, personal_bot_owner_id: assistantId },
      kstar_provenance_resolution: { resolution: 'none', source_message_id: sent.msg!.id } });
    const tasks = await (await import('../../../../src/main/features/cogseed_backend/task-store')).listCogSeedTasks(uid);
    expect(tasks.filter(task => task.groupChatRunId === runId && task.executionKind === 'group-chat' && !task.parentTaskId)).toHaveLength(1);
    const input = { userId: uid, conversationId: cid, runId, terminalMessageId: run!.owner_final_delivery_step_id! };
    const source = await admission.readConversationTurnLearningSource(input);
    expect(source.sourceOrigin).toMatchObject({ assistantId, workspaceId: space.space_id, projectId, runId });
    expect(source.messages).toMatchObject([{ id: sent.msg!.id, text: turnCorpus().text, from: 'user' },
      { id: input.terminalMessageId, from: assistantId, turn_end: true }]);
    const admitted = await admission.admitConversationTurnCapture(input);
    if (admitted.status !== 'queued') throw new Error('turn admission failed: ' + admitted.reason);
    const record = await capture.runRecallCapture(uid, admitted.captureId);
    expect(record.sourceOrigin).toEqual(source.sourceOrigin);
    expect(record.messageIds).toEqual(source.messages.map(row => row.id));
    const formed = await persistedProposals(record.id);
    const metrics = await scoreTurn(record, formed);
    return { capture, record, formed, metrics };
  } finally {
    await bus.dropConv(uid, cid);
    boot._resetForTests();
  }
}

it('admits the fixed corpus as one real turn and reads back only the independently supported rule', async () => {
  vi.stubEnv('COGSEED_QUALITY_BENCHMARK_LIVE', '0');
  vi.stubEnv('COGSEED_QUALITY_BENCHMARK_ROOT', '');
  const forbidden = vi.fn(() => { throw new Error('external call forbidden'); });
  vi.spyOn(globalThis, 'fetch').mockImplementation(forbidden);
  vi.spyOn(http, 'request').mockImplementation(forbidden);
  vi.spyOn(https, 'request').mockImplementation(forbidden);
  vi.spyOn(childProcess, 'spawn').mockImplementation(forbidden);
  vi.spyOn(childProcess, 'execFile').mockImplementation(forbidden);
  syncBuiltinESMExports();
  const quote = FORMATION_CASES.find(unit => unit.id === 'f05')!.messages[0].text;
  const prompts: string[] = [];
  let grounding: any;
  const contract = { strength: 'required', condition: null, effect: { kind: 'note' }, exception: '' };
  model.offline = (session, message, system) => {
    const input = JSON.parse(message);
    if (session.startsWith('memory-summary-')) return captureSummaryModelResponseWithEvidence({ message }, [quote]).text;
    if (session.startsWith('memory-value-')) {
      const source = input.messages.find(row => row.role === 'user' && row.excerpts.includes(quote));
      return JSON.stringify({ eligible: true, reason: '可重复使用版本回退流程。', evidence: [{ messageId: source.id, quote }] });
    }
    if (session.startsWith('memory-extract-')) {
      prompts.push(system);
      const label = input.messages.find(row => row.text.includes(quote)).label;
      const proposal = { id: 'rollback', target: 'ontology',
        explanation: { description: quote, value: '以后回退时逐项检查，避免过早宣布成功。', summary: '版本回退检查',
          suggestedScope: 'project', risk: 'low', evidence: [label] },
        ontologyChanges: { reason: '用户明确规定了回退步骤。', evidence: [label], actions: [{
          intent: 'create', recordId: 'rollback-rule', sourceLabel: label,
          record: { kind: 'rule', moduleId: 'benchmark-module', name: '版本回退检查', requirement: quote, ...contract },
        }] } };
      if (!session.includes('-repair-')) return JSON.stringify({ proposalVersion: 2, proposals: [{ ...proposal, target: undefined }] });
      return JSON.stringify({ proposalVersion: 2, proposals: [proposal, { ...proposal, id: 'foreign',
        explanation: { ...proposal.explanation, evidence: ['not-an-admitted-message'] } }] });
    }
    if (!session.startsWith('memory-formation-')) throw new Error('unexpected capture stage');
    grounding = input;
    const item = input.candidates[0];
    const evidence = [{ label: item.sources[0].label, quote }];
    return JSON.stringify({ assessments: [{ index: item.index, uncertaintyDisposition: 'none',
      checks: { supported: true, noUnsupportedClaims: true, scopePreserved: true, finalDecisionPreserved: true, priorContentPreserved: true, evidence },
      comparison: { relation: 'new', reason: '本项目没有同类流程。' },
      sourceRuleConclusions: [{ recordId: 'rollback-rule', status: 'resolved', expectedContract: contract,
        topicEvidence: evidence, fieldEvidence: { strength: evidence, condition: [], effect: [], exception: [] } }] }] });
  };
  await isolatedRoot();
  const { record, formed, metrics } = await runFormationTurn();
  expect(record.status, JSON.stringify({ error: record.errorCode, reason: record.reasonCode, calls: model.attempts })).toBe('review_ready');
  expect(prompts).toHaveLength(2);
  for (const prompt of prompts) {
    expect(prompt).toContain('"exception":"" when there is no exception, never null');
    expect(prompt).toContain('factual corrections with assertion records');
    expect(prompt).toContain('Omit rejected proposals');
  }
  expect(formed).toHaveLength(1);
  expect(formed[0].evidenceRefs.map(ref => ref.id)).toEqual([metrics.unitChecks[0].messageSourceId]);
  expect(formed[0].sourceRefs.map(ref => ref.subtype)).toEqual(['session', 'message', 'message']);
  expect(record.formationCheckpoint).toMatchObject({ emittedCount: 2, parsedCount: 1 });
  expect(metrics.recall).toMatchObject({ numerator: 1, denominator: 12 });
  expect(model.attempts).toContain('memory-formation-recall-' + record.id);
  expect(originalAuditItems(grounding, formed, metrics, record)[0].sources[0].approvedQuotes).toEqual([quote]);
  const swapped = structuredClone(grounding);
  swapped.completeConversationContext[0].id = 'another-turn';
  expect(() => originalAuditItems(swapped, formed, metrics, record)).toThrow();
  expect(metrics.negativeUnits.flatMap(unit => unit.checks)).toEqual([]);
  const before = await domainDigest();
  const batch = { ...metrics, scoringVersion: TURN_SCORING_VERSION, captureId: record.id, domainDigest: before, stageStatus: record.status };
  expect((await originalBatch(batch)).metrics).toEqual(metrics);
  const forged = structuredClone(record);
  forged.formationBatchAssessment!.assessments[0].checks.evidence[0].quote = FORMATION_CASES[0].messages[0].text;
  expect((await scoreTurn(forged, formed)).recall.numerator).toBe(0);
  const tampered = structuredClone(formed);
  tampered[0].evidenceRefs[0].locator.messageId = 'foreign';
  await expect(scoreTurn(record, tampered)).rejects.toThrow();
  const proof = formed[0].captureProvenance;
  const { verifyCaptureProvenanceForWrite } = await import('../../../../src/main/features/recall/capture-provenance');
  await expect(verifyCaptureProvenanceForWrite(uid, { ...proof, pipeline: 'nightly_conversation', sourceOrigin: undefined },
    formed[0].sourceRefs)).rejects.toThrow('automatic learning source origin is unverified');
  expect(await domainDigest()).toBe(before);
  expect(model.calls).toBe(0);
  expect(forbidden).not.toHaveBeenCalled();
}, 45000);

it.skipIf(process.env.COGSEED_QUALITY_BENCHMARK_LIVE !== '1')('measures fixed multi-topic formation through real production capture stages without judging the model by its own verdict', async () => {
  await isolatedRoot();
  if ((await fs.readdir(root)).length || (await budgetSnapshot()).requests !== 0) throw new Error('fresh fixture and ledger required');
  const { capture, record, formed, metrics } = await runFormationTurn();
  const transcripts = path.join(root, 'benchmark-model-transcripts');
  const stages = await Promise.all((await fs.readdir(transcripts).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  })).filter(name => name.endsWith('.json')).map(async name => {
    const bytes = await fs.readFile(path.join(transcripts, name));
    const call = JSON.parse(bytes.toString());
    const row = { sequence: call.sequence, stage: call.sessionId, requests: call.end - call.start,
      transcriptDigest: createHash('sha256').update(bytes).digest('hex'),
      ...(call.failure ? { failure: call.failure.code } : {}) };
    if (call.failure || !call.response || !call.sessionId.startsWith('memory-extract-')) return row;
    const labels = JSON.parse(call.request.message).messages.map(message => message.label);
    try {
      const parsed = capture.parseRecallCaptureResult(call.response.text, new Set(labels), true);
      return { ...row, emitted: parsed.emittedCount, dropped: parsed.emittedCount - parsed.candidates.length,
        failure: parsed.firstDroppedReason };
    } catch { return { ...row, failure: 'invalid_model_output' }; }
  }));
  stages.sort((a, b) => a.sequence - b.sequence);
  const checkpoint = record.formationCheckpoint;
  const result = { version: QUALITY_BENCHMARK_VERSION, sampleOrigin: 'fixed_authored_synthetic',
    scoringVersion: TURN_SCORING_VERSION,
    scope: 'One formal turn containing ordered, role-labelled quotations. Distinct approved spans replace legacy nightly message IDs. Scores are not directly comparable.',
    scoring: 'source ID and unique approved quotation span plus fixed action/scope; new understanding checked in body, scope/exception and counterassertions checked in complete body+applicableWhen+forbiddenWhen contract; complete content retained for independent audit; model supported=true is not a label',
    targets: QUALITY_TARGETS, stageStatus: record.status, errorCode: record.errorCode,
    ...metrics, stages, firstError: stages.find(stage => stage.failure), budget: await budgetSnapshot(),
    domainDigest: await domainDigest(), reasonCode: record.reasonCode, filterReason: record.filterReason,
    dropped: checkpoint && { parsing: checkpoint.emittedCount - checkpoint.parsedCount,
      supportUnavailable: record.candidateSupportUnavailableCount ?? 0, notSaved: checkpoint.parsedCount - formed.length },
    newProxyCalls: model.calls, attemptedStages: model.attempts, captureId: record.id };
  await writeReport('quality-formation-result.json', result);
  expect(record.status).toBe('review_ready');
  expect(formed.map(row => row.id).sort()).toEqual([...record.candidateIds].sort());
  assertQuality(metrics);
}, 600_000);
