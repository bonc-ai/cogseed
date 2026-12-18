/** Existing ontology records remain readable and manually editable; conversation tools cannot form long-term cognition. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { renderCognition } from '../renderer/helpers/cognition-renderer';
let root: string, oldRoot: string | undefined;
const uid = 'system-meeting-user', cid = 'meeting-lifecycle';
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-meeting-system-')); oldRoot = process.env.COGSEED_WORKSPACE_ROOT; process.env.COGSEED_WORKSPACE_ROOT = root; vi.resetModules(); });
afterEach(() => { if (oldRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT; else process.env.COGSEED_WORKSPACE_ROOT = oldRoot; fs.rmSync(root, { recursive: true, force: true }); });
async function setup() {
 const { createOntologyMd, mutateOntologyMd, readOntologyMd, readOntologyMdVersion } = await import('../../src/main/features/cognition/ontology-md/store');
 await createOntologyMd(uid, { id: 'meeting', title: '9:30站会', description: '例行会议', scope: 'personal', access: 'task' });
 await mutateOntologyMd(uid, 'meeting', {
  kind: 'upsertEntity',
  name: '9:30早会',
  entityType: '会议',
  summary: '例行9:30站会',
  facts: [{ key: '频率', value: '每个工作日9:30' }, { key: 'procedure含义', value: '未确认' }],
 }, { summary: '用户提供的会议材料' });
 await mutateOntologyMd(uid, 'meeting', {
  kind: 'upsertEntity',
  name: '报销智能体',
  entityType: '产品',
 }, { summary: '用户提供的会议材料' });
 await mutateOntologyMd(uid, 'meeting', {
  kind: 'upsertRule',
  title: '站会固定频次',
  body: '9:30站会（9:30早会）固定在每个工作日9:30召开，用于同步报销智能体等产品进展。',
 }, { summary: '用户提供的会议材料' });
 const { createOntologyTools } = await import('../../src/main/model/core-agent/ontology-tools');
 const { createTranscriptMemoryTools } = await import('../../src/main/model/core-agent/transcript-memory-tools');
 return {
  mutateOntologyMd,
  readOntologyMd,
  readOntologyMdVersion,
  tools: createOntologyTools({ userId: uid }),
  correctionTools: createTranscriptMemoryTools({ userId: uid, cid }),
 };
}
const payload = (result: any) => JSON.parse(result.content);
describe('既有会议认知管理与对话只读边界', () => {
 it('本体页面与任务查询继续读取已保存记录，工具不再暴露即时保存入口', async () => {
  const s = await setup();
  expect(s.tools.map(t => t.name)).toEqual(['cognition_ontology_query']);
  expect(s.correctionTools.map(t => t.name)).toEqual(['transcript_corrections_query']);
  const doc = s.readOntologyMd(uid, 'meeting');
  expect(doc).not.toBeNull();
  expect(renderCognition({ name: 'ontology' }, { ontologySnapshot: doc })).toContain('ca-ontology-mount');
  expect(doc!.parsed.meta).toMatchObject({ id: 'meeting', title: '9:30站会' });
  const before = doc!.parsed.meta.version;
  const read = payload(await s.tools[0].execute({ query: '9:30站会' }));
  expect(read).toMatchObject({ mode: 'task', source: 'ontology-md', emptyResult: false });
  expect(read.modules.some((m: any) => m.id === 'meeting' && m.title === '9:30站会')).toBe(true);
  expect(read.entities.some((e: any) => e.name === '9:30早会' && e.facts.some((f: any) => f.value.includes('每个工作日9:30')))).toBe(true);
  expect(read.rules.some((r: any) => r.title === '站会固定频次' && r.body.includes('每个工作日9:30'))).toBe(true);
  expect(s.readOntologyMd(uid, 'meeting')!.parsed.meta.version).toBe(before);
  expect(read).not.toHaveProperty('sourceMessages');
 });
 it('人工修改已有事实保留原记录、后继与历史，冷启动后可读', async () => {
  const s = await setup();
  const beforeDoc = s.readOntologyMd(uid, 'meeting')!;
  const beforeVersion = beforeDoc.parsed.meta.version;
  await s.mutateOntologyMd(uid, 'meeting', {
   kind: 'upsertEntity',
   name: '9:30早会',
   entityType: '会议',
   facts: [{ key: '频率', value: '每周一9:30' }, { key: 'procedure含义', value: '未确认' }],
  }, { expectedVersion: beforeVersion, summary: '人工编辑已保存本体' });
  const edited = s.readOntologyMd(uid, 'meeting')!;
  expect(edited.parsed.meta.version).toBe(beforeVersion + 1);
  expect(edited.parsed.entities.find(e => e.name === '9:30早会')?.facts.find(f => f.key === '频率')?.value).toBe('每周一9:30');
  expect(s.readOntologyMdVersion(uid, 'meeting', beforeVersion)).toContain('每个工作日9:30');
  expect(edited.versions.some(v => v.version === beforeVersion + 1 && v.summary === '人工编辑已保存本体')).toBe(true);
  vi.resetModules();
  const { readOntologyMd, readOntologyMdVersion } = await import('../../src/main/features/cognition/ontology-md/store');
  const reloaded = readOntologyMd(uid, 'meeting')!;
  expect(reloaded.parsed.meta.version).toBe(beforeVersion + 1);
  expect(reloaded.parsed.entities.find(e => e.name === '9:30早会')?.facts.find(f => f.key === '频率')?.value).toBe('每周一9:30');
  expect(readOntologyMdVersion(uid, 'meeting', beforeVersion)).toContain('每个工作日9:30');
 });
 it('归档后冷启动可回读且不再注入', async () => {
  const s = await setup();
  const before = s.readOntologyMd(uid, 'meeting')!;
  const store = await import('../../src/main/features/cognition/ontology-md/store');
  await store.setOntologyMdStatus(uid, 'meeting', 'archived');
  vi.resetModules();
  const reloaded = await import('../../src/main/features/cognition/ontology-md/store');
  expect(reloaded.readOntologyMd(uid, 'meeting')?.parsed.meta.status).toBe('archived');
  expect(reloaded.readOntologyMdVersion(uid, 'meeting', before.parsed.meta.version)).toBe(before.raw);
  const { createOntologyTools } = await import('../../src/main/model/core-agent/ontology-tools');
  const read = payload(await createOntologyTools({ userId: uid })[0].execute({ query: '9:30站会' }));
  expect(read).toMatchObject({ entities: [], rules: [], emptyResult: true });
 });
 it('读取既有纠错词表不改变词表，当前材料应用不改变本体', async () => {
  const s = await setup();
  const beforeVersion = s.readOntologyMd(uid, 'meeting')!.parsed.meta.version;
  const { upsertEntry, loadGlossary } = await import('../../src/main/features/transcript_glossary');
  // Seed previously saved user data; the conversational tool only reads it.
  upsertEntry(uid, { wrong: '包智能体', correct: '报销智能体', source: 'manual', docId: `chat:${cid}` });
  const before = JSON.stringify(loadGlossary(uid));
  const result = payload(await s.correctionTools[0].execute({ moduleId: 'meeting' }));
  expect(result.entries).toHaveLength(1);
  expect(result.canonicalNames.map((n: any) => n.name)).toEqual(expect.arrayContaining(['9:30早会', '报销智能体']));
  expect(JSON.stringify(loadGlossary(uid))).toBe(before);
  const { scanText, applyCorrections } = await import('../../src/main/features/transcript_auto_correct');
  const text = '包智能体进展待讨论。';
  const scan = scanText(text, result.entries, { docId: `chat:${cid}` });
  expect(applyCorrections(text, scan.candidates, { acceptedIds: scan.candidates.map(c => c.entryRef) }).text).toBe('报销智能体进展待讨论。');
  expect(s.readOntologyMd(uid, 'meeting')!.parsed.meta.version).toBe(beforeVersion);
 });
});
