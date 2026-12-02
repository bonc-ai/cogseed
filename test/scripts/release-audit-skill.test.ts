import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

const skillId = '39fc950a4b2e';
const userId = 'release-audit-test';
const repository = process.cwd();
const feature = (id: string, requiredQa: string[], dependsOn: string[] = [], target = 'v2.3.0') =>
  ({ id, title: id, target, requiredQa, dependsOn, source: 'scope.md#' + id });
const check = (id: string, key: string, at: string, status: string) =>
  ({ id, key, at, status, source: 'qa.md#' + id });
const incident = (at: string, status: string) =>
  ({ id: 'BUG-7', featureId: 'F-A', at, status, severity: 'BLOCKER', source: 'issues.md#BUG-7' });
const time = (clock: string) => '2026-11-23T' + clock + ':00+08:00';
const hash = (content: string) => 'sha256:' + createHash('sha256').update(content).digest('hex');

function evidence() {
  return {
    release: 'v2.3.0',
    features: [feature('F-D', [], [], 'v2.4.0'), feature('F-C', ['scope'], ['F-B']), feature('F-B', [], ['F-A']), feature('F-A', ['reload'])],
    merges: ['F-A', 'F-B', 'F-C'].map(featureId => ({ featureId, status: 'MERGED', source: 'merges.md#' + featureId })),
    checks: [
      check('QA-1', 'reload', time('09:00'), 'PASS'),
      check('QA-2', 'reload', time('14:00'), 'FAIL'),
      check('QA-3', 'scope', time('11:00'), 'PASS'),
      check('QA-4', 'scope', '2026-11-23T04:00:00Z', 'UNKNOWN'),
    ],
    incidents: [incident(time('15:00'), 'RESOLVED'), incident(time('10:00'), 'OPEN')],
  };
}

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-release-audit-'));
  const bundled = path.join(repository, 'resources', 'builtin', 'marketplace', 'skills', skillId);
  const installed = path.join(root, userId, 'local', 'marketplace', 'skills', skillId);
  fs.mkdirSync(path.dirname(installed), { recursive: true });
  fs.cpSync(bundled, installed, { recursive: true });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function run(mode: string, input: unknown, hashes?: unknown) {
  const args = [path.join(repository, 'bin', 'run-skill.cjs'), skillId, 'audit', '--', mode, JSON.stringify(input)];
  if (hashes !== undefined) args.push(JSON.stringify(hashes));
  return JSON.parse(execFileSync(process.env.COGSEED_TEST_NODE || process.execPath, args, {
    encoding: 'utf8',
    env: {
      ...process.env, COGSEED_WORKSPACE_ROOT: root, COGSEED_UID: userId, COGSEED_PC_DIR: repository,
      COGSEED_RUN_SKILL_DIR: '',
    },
  }));
}

function render(mode: string, source: unknown) {
  const artifact = run(mode, source).artifact;
  let offset = artifact.nextOffset;
  let content = artifact.content;
  while (offset !== undefined) {
    const page = run(mode, source, offset).artifact;
    expect(page.offset).toBe(offset);
    expect(page.hash).toBe(artifact.hash);
    content += page.content;
    offset = page.nextOffset;
  }
  return { ...artifact, content };
}

it('renders both formats from the same dated evidence and blocked dependency graph', () => {
  const json = render('json', evidence());
  const markdown = render('markdown', evidence());
  expect(json.hash).toBe(hash(json.content));
  expect(markdown.hash).toBe(hash(markdown.content));
  const parsed = JSON.parse(json.content);
  expect(parsed.counts).toEqual({ READY: 0, HOLD: 3, DEFER: 1 });
  expect(parsed.items.map(({ id, decision, reasons }: { id: string; decision: string; reasons: string[] }) => ({ id, decision, reasons }))).toEqual([
    { id: 'F-A', decision: 'HOLD', reasons: ['QA_FAIL:reload'] },
    { id: 'F-B', decision: 'HOLD', reasons: ['DEPENDENCY_HOLD:F-A'] },
    { id: 'F-C', decision: 'HOLD', reasons: ['QA_UNKNOWN:scope', 'DEPENDENCY_HOLD:F-B'] },
    { id: 'F-D', decision: 'DEFER', reasons: ['OUT_OF_SCOPE'] },
  ]);
  expect(markdown.content).toContain('QA-2');
  expect(markdown.content).toContain('QA-1');
  expect(markdown.content).toContain('RESOLVED');
  expect(markdown.content).toContain('| F-B | F-B | HOLD | DEPENDENCY\\_HOLD:F-A |');
  expect(run('verify', evidence(), { json: json.hash, markdown: markdown.hash })).toMatchObject({ ok: true, mismatches: [] });
});

it('rejects a swapped decision even when the two artifacts still report the correct counts', () => {
  const source = evidence();
  source.checks[1].status = 'PASS';
  const json = render('json', source);
  const markdown = render('markdown', source);
  const swapped = JSON.parse(json.content);
  [swapped.items[0].decision, swapped.items[2].decision] = [swapped.items[2].decision, swapped.items[0].decision];
  expect(swapped.counts).toEqual({ READY: 2, HOLD: 1, DEFER: 1 });
  expect(run('verify', source, { json: hash(JSON.stringify(swapped, null, 2) + '\n'), markdown: markdown.hash }))
    .toMatchObject({ ok: false, mismatches: ['release-audit.json'] });
});

it('checks the hashes observed from native write and verified read of both deliverables', async () => {
  const { DEFAULT_RUNTIME_TOOL_POLICY } = await import('../../src/main/features/cogseed_runtime/kernel/config');
  const { runRuntimeFileTool } = await import('../../src/main/features/cogseed_runtime/kernel/tools/file-tools');
  const workspace = fs.realpathSync(root);
  const context = {
    userId, runtimeSessionId: 'mruntime-release-audit', workspaceRoot: workspace,
    allowedRoots: [workspace], writableRoots: [workspace], pcDir: repository,
    toolPolicy: { ...DEFAULT_RUNTIME_TOOL_POLICY, fileRead: 'explicit_roots' as const, fileWrite: 'explicit_writable_roots' as const },
    beforeAction: async () => undefined,
  };
  const source = evidence();
  const output = { json: render('json', source), markdown: render('markdown', source) };
  const hashes: Record<string, string> = {};
  for (const [format, artifact] of Object.entries(output)) {
    const target = path.join(workspace, artifact.name);
    const result = await runRuntimeFileTool('write_file', { path: target, content: artifact.content }, context, context);
    expect(result.isError, result.content).not.toBe(true);
    const receipt = await runRuntimeFileTool('read_file', { path: target, freshness: 'verify' }, context, context);
    hashes[format] = /file_hash="(sha256:[a-f0-9]{64})"/.exec(receipt.content)?.[1] ?? '';
  }
  expect(run('verify', source, hashes)).toMatchObject({ ok: true, mismatches: [] });
  const target = path.join(workspace, output.markdown.name);
  fs.appendFileSync(target, '\nWrong conclusion\n');
  const changed = await runRuntimeFileTool('read_file', { path: target, freshness: 'verify' }, context, context);
  hashes.markdown = /file_hash="(sha256:[a-f0-9]{64})"/.exec(changed.content)?.[1] ?? '';
  expect(run('verify', source, hashes)).toMatchObject({ ok: false, mismatches: ['release-audit.md'] });
});

it('rejects ambiguous or invalid input and a missing readback', () => {
  const source = evidence();
  expect(run('verify', source, {})).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
  source.features.find(row => row.id === 'F-A')!.dependsOn.push('F-C');
  expect(run('json', source)).toMatchObject({ ok: false, code: 'INVALID_INPUT', error: expect.stringContaining('cycle') });
  source.features.find(row => row.id === 'F-A')!.dependsOn = [];
  source.checks.push(check('QA-5', 'reload', time('14:00'), 'PASS'));
  expect(run('json', source)).toMatchObject({ ok: false, code: 'INVALID_INPUT', error: expect.stringContaining('same timestamp') });
  source.checks.pop();
  source.checks[0].at = '2026-02-30T10:00:00+08:00';
  expect(run('json', source)).toMatchObject({ ok: false, code: 'INVALID_INPUT', error: expect.stringContaining('timestamp') });
});

it('pages long reports without turning the successful response into a result-store preview', () => {
  const source = evidence();
  const chunks: string[] = [];
  let offset: number | undefined = 0;
  let expectedHash = '';
  while (offset !== undefined) {
    const before: number = offset;
    const response = run('json', source, before);
    expect(response.ok).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(1500);
    expect(response.artifact.offset).toBe(before);
    expect(response.artifact.content.length).toBeGreaterThan(0);
    chunks.push(response.artifact.content);
    expectedHash ||= response.artifact.hash;
    expect(response.artifact.hash).toBe(expectedHash);
    offset = response.artifact.nextOffset;
    if (offset !== undefined) expect(offset).toBeGreaterThan(before);
  }
  const content = chunks.join('');
  expect(chunks.length).toBeGreaterThan(1);
  expect(hash(content)).toBe(expectedHash);
  expect(JSON.parse(content).items).toHaveLength(4);
  expect(run('json', source, 999999)).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
});
