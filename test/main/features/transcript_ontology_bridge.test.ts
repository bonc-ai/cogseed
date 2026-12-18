/**
 * transcript_ontology_bridge — 词表 ↔ 个人本体/长期记忆的最小接线（P1）
 *
 * 重点覆盖（对齐 AGENTS「测业务不变量、恢复路径、文本陷阱」）：
 *   - 概念聚合不依赖本体：本体为空时也必须能把散词条收成概念组（今天就能用的价值）；
 *   - 空来源必须"什么都不做"，如实返回 0，**绝不造占位数据**；
 *   - 挂 `ontologyRef` 只改这一个字段，不动 wrong/correct/风险/频次（审计要求）；
 *   - 反哺候选的幂等键：同一纠错对重复同步只投一次；
 *   - "待补错形"采纳走 ontology_seed 来源（未验证语义）。
 */

import { describe, it, expect, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  adoptMissingSuggestion,
  applyAlignment,
  collectAllCanonicalNames,
  type CanonicalName,
  collectCanonicalNames,
  conceptKeyOf,
  groupByConcept,
  linkOntologyRefs,
  suggestAlignments,
  suggestMissing,
  syncOntology,
} from '../../../src/main/features/transcript_ontology_bridge';
import { loadGlossary, recordReplacement, upsertEntry } from '../../../src/main/features/transcript_glossary';
import { listCandidates } from '../../../src/main/features/personal_ontology_candidates';
import {
  userMemoryFile,
  userOntologyGroupsDir,
  userProfileFile,
  userTranscriptGlossaryFile,
} from '../../../src/main/paths';

let uid = '';
beforeEach(() => {
  uid = `u_bridge_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
});

/** 写一个"模板组文件"（分节式）：本体规范名的真实来源。 */
function writeTemplateGroup(groupId: string, fields: Record<string, string[]>): void {
  const dir = userOntologyGroupsDir(uid);
  fs.mkdirSync(dir, { recursive: true });
  const sections = Object.entries(fields)
    .map(([name, values]) => `## 分节\n### ${name}\n${values.map((v) => `- ${v} [user]`).join('\n')}`)
    .join('\n');
  fs.writeFileSync(
    path.join(dir, `${groupId}.md`),
    `> 模板: role_template@1.0.0 | 已安装: 2026-09-15\n\n${sections}\n`,
    'utf8',
  );
}

/** 写长期记忆文件：应用用 `\n§\n` 分隔条目。 */
function writeMemory(file: string, texts: string[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, texts.join('\n§\n'), 'utf8');
}

const seed = (wrong: string, correct: string, kind: 'term' | 'person' = 'term') =>
  upsertEntry(uid, { wrong, correct, kind });

describe('概念聚合（不依赖本体）', () => {
  it('概念键按 correct 折叠（大小写/全角/空白/连字符都等价）', () => {
    expect(conceptKeyOf('KSTAR')).toBe('kstar');
    expect(conceptKeyOf('K star')).toBe('kstar');
    expect(conceptKeyOf('K-STAR')).toBe('kstar');
    expect(conceptKeyOf('Ｃｏｇｓｅｅｄ')).toBe('cogseed');
    // 不同概念不得合并
    expect(conceptKeyOf('K2')).not.toBe(conceptKeyOf('KSTAR'));
  });

  it('同意概念的多条错形收成一组，展示名取出现最多的写法', () => {
    seed('coxy', 'Cogseed');
    seed('cog seed', 'Cogseed');
    seed('coseed', 'CogSeed');
    const groups = groupByConcept(loadGlossary(uid).entries);
    expect(groups).toHaveLength(1);
    expect(groups[0].conceptKey).toBe('cogseed');
    expect(groups[0].display).toBe('Cogseed');
    expect(groups[0].entryCount).toBe(3);
    expect(groups[0].entryIds).toHaveLength(3);
  });

  it('多概念组按词条数降序（面板靠前的就是最需要看的）', () => {
    seed('a1', 'Alpha');
    seed('a2', 'Alpha');
    seed('b1', 'Beta');
    const groups = groupByConcept(loadGlossary(uid).entries);
    expect(groups.map((g) => g.display)).toEqual(['Alpha', 'Beta']);
  });
});

describe('规范名来源读取（空来源不造数据）', () => {
  it('本体与记忆都不存在 → 返回空数组', () => {
    expect(collectCanonicalNames(uid)).toEqual([]);
  });

  it('模板组文件 → 字段值算规范名并带 ontologyRef；字段名只是结构标签，不入册', () => {
    writeTemplateGroup('g_team', { 团队成员: ['SpeakerA', '示例人物'], 产品名: ['Moodle'] });
    const names = collectCanonicalNames(uid);
    const byName = new Map(names.map((n) => [n.name, n]));
    expect(byName.get('团队成员')).toBeUndefined();
    expect(byName.get('产品名')).toBeUndefined();
    expect(byName.get('SpeakerA')?.source).toBe('ontology');
    expect(byName.get('SpeakerA')?.ontologyRef).toEqual({ groupId: 'g_team', fieldId: '团队成员' });
    expect(byName.get('Moodle')?.ontologyRef).toEqual({ groupId: 'g_team', fieldId: '产品名' });
  });

  it('长期记忆 → 条目文本进候选名，来源标记为 memory 且不带 ontologyRef', () => {
    writeMemory(userProfileFile(uid), ['用户偏好中文回复']);
    const names = collectCanonicalNames(uid).filter((n) => n.source === 'memory');
    expect(names.map((n) => n.name)).toContain('用户偏好中文回复');
    expect(names[0].ontologyRef).toBeUndefined();
  });

  it('长文本（>60 字）不当规范名，避免整段记忆被当成术语', () => {
    writeMemory(userMemoryFile(uid), ['这是一段非常长的记忆内容'.repeat(10)]);
    expect(collectCanonicalNames(uid)).toEqual([]);
  });
});

describe('对齐建议与待补建议', () => {
  it('同概念但书写不同 → 报对齐建议；纯全角/半角差异不打扰', () => {
    const entry = seed('kstar', 'KSTAR').entry!;
    // 全角 `ＫＳＴＡＲ` 是编码差异，fold 后与 `KSTAR` 相等 → 不报
    expect(suggestAlignments([entry], [{ name: 'ＫＳＴＡＲ', source: 'ontology' }])).toEqual([]);
    // 精确相同 → 不报
    expect(suggestAlignments([entry], [{ name: 'KSTAR', source: 'ontology' }])).toEqual([]);

    // `K star`（空格）与 `KSTAR` 折叠后仍不同 → 是真实书写选择，报建议
    const align = suggestAlignments([entry], [{ name: 'K star', source: 'ontology' }]);
    expect(align).toHaveLength(1);
    expect(align[0]).toMatchObject({
      kind: 'canonical_spelling',
      entryId: entry.id,
      currentCorrect: 'KSTAR',
      suggestedCorrect: 'K star',
    });
  });

  it('连字符/空格差异算同一概念的写法分歧 → 报对齐建议（本体是规范名来源）', () => {
    const entry = seed('kstar', 'KSTAR').entry!;
    const align = suggestAlignments([entry], [{ name: 'K-STAR', source: 'ontology' }]);
    expect(align).toHaveLength(1);
    expect(align[0]).toMatchObject({ entryId: entry.id, currentCorrect: 'KSTAR', suggestedCorrect: 'K-STAR' });
  });

  it('词表里没有的规范名 → 待补错形建议（每个概念只报一条）', () => {
    const entry = seed('coxy', 'Cogseed').entry!;
    const missing = suggestMissing([entry], [
      { name: 'Cogseed', source: 'ontology' },
      { name: 'SpeakerA', source: 'ontology' },
      { name: 'speakera', source: 'memory' },
    ]);
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatchObject({ kind: 'missing_entry', correct: 'SpeakerA', source: 'ontology' });
  });

  it('记忆来源不参与"待补错形"：散文补词条会造出永远匹配不到的假术语', () => {
    const entry = seed('coxy', 'Cogseed').entry!;
    expect(suggestMissing([entry], [{ name: '用户偏好中文回复', source: 'memory' }])).toEqual([]);
  });

  it('采纳待补建议 → ontology_seed 来源 + 带 ontologyRef', () => {
    const entry = adoptMissingSuggestion(uid, {
      wrong: '示例人物',
      correct: 'SpeakerA',
      kind: 'person',
      ontologyRef: { groupId: 'g_team', fieldId: '团队成员' },
    });
    expect(entry).not.toBeNull();
    expect(entry!.source).toBe('ontology_seed');
    expect(entry!.ontologyRef).toEqual({ groupId: 'g_team', fieldId: '团队成员' });
    // 来源未验证：lastVerifiedAt 留 0，等真实替换发生才置位
    expect(entry!.lastVerifiedAt).toBe(0);
  });

  it('采纳对齐建议 → 改写法（不改错形、不伪造新确认）', () => {
    const entry = seed('kstar', 'K star').entry!;
    const after = applyAlignment(uid, entry.id, 'KSTAR')!;
    expect(after.correct).toBe('KSTAR');
    expect(after.wrong).toBe('kstar');
    expect(after.freq).toBe(entry.freq);
    expect(() => applyAlignment(uid, '', 'X')).toThrow();
    expect(() => applyAlignment(uid, entry.id, '   ')).toThrow();
  });

  it('采纳时空值 → 报错而不是写脏数据', () => {
    expect(() => adoptMissingSuggestion(uid, { wrong: '  ', correct: 'X' })).toThrow();
    expect(() => adoptMissingSuggestion(uid, { wrong: 'X', correct: '' })).toThrow();
  });
});

describe('挂 ontologyRef（只改一个字段）', () => {
  it('命中本体的词条挂上引用，其它字段一字不改', () => {
    const before = seed('coxy', 'Cogseed').entry!;
    const changed = linkOntologyRefs(uid, loadGlossary(uid).entries, [
      { name: 'Cogseed', source: 'ontology', ontologyRef: { groupId: 'g_team', fieldId: '产品名' } },
    ]);
    expect(changed).toBe(1);
    const after = loadGlossary(uid).entries.find((e) => e.id === before.id)!;
    expect(after.ontologyRef).toEqual({ groupId: 'g_team', fieldId: '产品名' });
    expect({ ...after, ontologyRef: undefined, updatedAt: undefined })
      .toEqual({ ...before, ontologyRef: undefined, updatedAt: undefined });
  });

  it('来源为空 → 0 次改动且不产生写入（词表内容不变）', () => {
    seed('coxy', 'Cogseed');
    const file = userTranscriptGlossaryFile(uid);
    const snapshot = fs.readFileSync(file, 'utf8');
    expect(linkOntologyRefs(uid, loadGlossary(uid).entries, [])).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe(snapshot);
  });

  it('记忆来源不挂引用（记忆不是本体结构，不给假定位）', () => {
    seed('coxy', 'Cogseed');
    const changed = linkOntologyRefs(uid, loadGlossary(uid).entries, [{ name: 'Cogseed', source: 'memory' }]);
    expect(changed).toBe(0);
    expect(loadGlossary(uid).entries[0].ontologyRef).toBeUndefined();
  });
});

describe('纠错词表不再派生旧认知候选', () => {
  it('高频真实纠错仍保留词表原文与频次，旧candidate写入函数不再导出', async () => {
    const entry = seed('coxy', 'Cogseed').entry!;
    for (const runId of ['r1', 'r2', 'r3']) recordReplacement(uid, [entry.id], { docId: 'd1', runId });
    const before = loadGlossary(uid).entries;
    const bridge = await import('../../../src/main/features/transcript_ontology_bridge');
    for (const name of ['candidateIdFor', 'buildCandidateInput', 'contributeCandidates']) expect(bridge).not.toHaveProperty(name);
    await syncOntology(uid);
    const after = loadGlossary(uid).entries;
    expect(after).toEqual(before);
    expect(after[0].replacedIn).toHaveLength(3);
    expect((await listCandidates(uid)).candidate_updates).toEqual([]);
  });
});

describe('recall/ontology-taxonomy 作为结构标签来源（方案 §五 P1-4）', () => {
  it('只有结构标签（分组标题/字段名）时不产生"待补词条"建议——那是结构不是术语', () => {
    const names: CanonicalName[] = [
      { name: '团队成员', source: 'ontology', seedKind: 'field', ontologyRef: { groupId: 'g1', fieldId: '团队成员' } },
      { name: 'P1验证', source: 'ontology', seedKind: 'group', ontologyRef: { groupId: 'g1', fieldId: '' } },
    ];
    expect(suggestMissing([], names)).toEqual([]);
  });

  it('字段值仍然可以提待补；字段名只用于挂引用', () => {
    const entry = seed('coxy', 'Cogseed').entry!;
    const names: CanonicalName[] = [
      { name: 'Cogseed', source: 'ontology', seedKind: 'value', ontologyRef: { groupId: 'g1', fieldId: '产品名' } },
      { name: 'OpenMAIC', source: 'ontology', seedKind: 'value', ontologyRef: { groupId: 'g1', fieldId: '项目名' } },
    ];
    expect(suggestMissing([entry], names).map((m) => (m as { correct: string }).correct)).toEqual(['OpenMAIC']);
    // 字段名 `产品名` 挂引用成功（哪怕值里没有它）
    expect(linkOntologyRefs(uid, loadGlossary(uid).entries, [
      { name: '产品名', source: 'ontology', seedKind: 'field', ontologyRef: { groupId: 'g2', fieldId: '产品名' } },
    ])).toBe(0); // 词表里没有"产品名"这个概念 → 0 是正确结果，不是失败
  });

  it('collectAllCanonicalNames 给出三档来源计数（taxonomy 为空时不炸）', async () => {
    seed('coxy', 'Cogseed');
    const { names, stats } = await collectAllCanonicalNames(uid);
    expect(Array.isArray(names)).toBe(true);
    expect(stats.memoryEntries).toBe(0);
    expect(stats.ontologyValues).toBe(0);
    expect(typeof stats.ontologyFields).toBe('number');
  });
});

describe('syncOntology 组合动作', () => {
  it('本体/记忆为空：仍出概念组，linked/canonicalNames 如实为 0', async () => {
    seed('coxy', 'Cogseed');
    seed('coseed', 'Cogseed');
    const result = await syncOntology(uid);
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0].entryCount).toBe(2);
    expect(result.linked).toBe(0);
    expect(result.canonicalNames).toBe(0);
    expect(result.alignments).toEqual([]);
    expect(result.missing).toEqual([]);
    expect(result).not.toHaveProperty('contributed');
    expect((await listCandidates(uid)).candidate_updates).toEqual([]);
  });

  it('有本体时：挂引用 + 出对齐/待补建议，一次调用全给面板', async () => {
    const entry = seed('kstar', 'K star').entry!;
    for (const runId of ['r1', 'r2', 'r3']) recordReplacement(uid, [entry.id], { docId: 'd1', runId });
    writeTemplateGroup('g_team', { 产品名: ['KSTAR', 'SpeakerA'] });
    const result = await syncOntology(uid);
    // 字段名本身也是一种规范名（`产品名`）+ 两个字段值
    // 只有两个字段值入册（`产品名` 字段名不入册）
    expect(result.canonicalNames).toBe(2);
    expect(result.linked).toBe(1);
    expect(result.alignments.map((a) => (a as { suggestedCorrect: string }).suggestedCorrect)).toEqual(['KSTAR']);
    expect(result.missing.map((m) => (m as { correct: string }).correct)).toEqual(['SpeakerA']);
    expect(result).not.toHaveProperty('contributed');
    expect((await listCandidates(uid)).candidate_updates).toEqual([]);
    expect(loadGlossary(uid).entries[0].ontologyRef).toEqual({ groupId: 'g_team', fieldId: '产品名' });
  });

  it('collectCanonicalNames 原生读取 ONTOLOGY.md 个人任务可见实体并隔离 owner_only / 非个人域', async () => {
    const { createOntologyMd, mutateOntologyMd } = await import('../../../src/main/features/cognition/ontology-md/store');
    await createOntologyMd(uid, { id: 'personal', title: '个人本体', scope: 'personal', access: 'task' });
    await mutateOntologyMd(uid, 'personal', { kind: 'upsertEntity', name: 'CogSeed引擎', entityType: '系统' });
    await createOntologyMd(uid, { id: 'secret', title: '私密本体', scope: 'personal', access: 'owner_only' });
    await mutateOntologyMd(uid, 'secret', { kind: 'upsertEntity', name: '私密代号', entityType: '项目' });
    await createOntologyMd(uid, { id: 'proj', title: '某项目', scope: 'project', scopeId: 'p1', access: 'task' });
    await mutateOntologyMd(uid, 'proj', { kind: 'upsertEntity', name: '项目专有名', entityType: '项目' });

    const names = collectCanonicalNames(uid);
    expect(names.some((n) => (
      n.name === 'CogSeed引擎' && /^md-entity:personal:e_[a-f0-9]+$/.test(String(n.ontologyRef?.fieldId || ''))
    ))).toBe(true);
    expect(names.some((n) => n.name === '私密代号')).toBe(false);
    expect(names.some((n) => n.name === '项目专有名')).toBe(false);
  });
});
