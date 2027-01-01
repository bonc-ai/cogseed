import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  cleanOntologyInlineLine,
  decodeUtf8Hex,
  encodeUtf8Hex,
  replaceInlineRefPlaceholders,
} from '../../src/renderer-next/src/components/OntologyMarkdown';
import { inlineFormat } from '../../src/renderer-next/src/components/markdown';
import { deepLink } from '../../src/renderer-next/src/components/CognitionOntology';
import { initialProposalEditValues } from '../../src/renderer-next/src/components/CognitionGrowth';
import type { InboxItem } from '../../src/renderer-next/src/api/cognitionWorkspace';

describe('OntologyMarkdown UTF-8 hex inline refs & CognitionOntology deepLink', () => {
  it('encodes and renders CJK, space, #anchor, %, *, _, ~, and : inline links cleanly', () => {
    const line = [
      '遵循 [[ontology:personal#规则名]]',
      '与 [[ontology:工作 空间#100% *核对*_~规则:甲|自定义别名]]',
      '及 [[skill:demo skill#步骤一|执行技能]]',
      '（行内代码 `[[ontology:personal#不应替换]]` 保持原样）',
    ].join(' ');

    const cleaned = cleanOntologyInlineLine(line, true);
    expect(cleaned).not.toContain('%23');
    expect(cleaned).toContain('`[[ontology:personal#不应替换]]`');

    const formatted = inlineFormat(cleaned);
    const rendered = replaceInlineRefPlaceholders(formatted);

    expect(rendered).not.toContain('%%ONTMD_REF:');
    expect(rendered).toContain('data-cognition-inline-kind="ontology" data-cognition-inline-target="personal#规则名">personal#规则名</a>');
    expect(rendered).toContain('data-cognition-inline-kind="ontology" data-cognition-inline-target="工作 空间#100% *核对*_~规则:甲">自定义别名</a>');
    expect(rendered).toContain('data-cognition-inline-kind="skill" data-cognition-inline-target="demo skill#步骤一">执行技能</a>');
    expect(rendered).toContain('`[[ontology:personal#不应替换]]`');
  });

  it('round-trips UTF-8 hex safely and rejects invalid hex input', () => {
    const sample = 'personal#中文规则 100% *a*_b~c:d';
    expect(decodeUtf8Hex(encodeUtf8Hex(sample))).toBe(sample);
    expect(() => decodeUtf8Hex('zz')).toThrow();
    expect(() => decodeUtf8Hex('abc')).toThrow();
  });

  it('parses anchored ontology deep-links including ontology: prefix and md: prefix', () => {
    expect(deepLink('personal#规则名')).toEqual({ id: 'personal', anchor: '规则名', markdown: false });
    expect(deepLink('ontology:personal#规则名')).toEqual({ id: 'personal', anchor: '规则名', markdown: false });
    expect(deepLink('md:personal#规则名')).toEqual({ id: 'personal', anchor: '规则名', markdown: true });
    expect(deepLink('md-rule:personal:规则名')).toEqual({ id: 'personal', anchor: '规则名', concept: false, markdown: true });
    expect(deepLink('mod-personal')).toEqual({ id: 'personal', markdown: false });
  });
});

describe('InboxProposalEditor initial values for skillPatch and createRecord.body', () => {
  it('hides title on text skillPatch proposals while populating body', () => {
    const item: InboxItem = {
      id: 'scan:sp-1',
      kind: 'scan_adjustment',
      title: '更新技能正文',
      detail: '补充检查步骤',
      actions: ['approve', 'reject'],
      scan: {
        action: 'modify',
        target: { kind: 'skill', title: 'Release Skill', version: 2 },
        skillPatch: { file: 'SKILL.md', find: 'old', replace: 'new step' },
      },
    };
    const values = initialProposalEditValues(item);
    expect(values.showTitle).toBe(false);
    expect(values.hasBody).toBe(true);
    expect(values.body).toBe('new step');
  });

  it('keeps title visible and preserves multi-line createRecord.body for create proposals', () => {
    const body = '# New Skill\n\n## Steps\n1. Verify inputs\n2. Produce output';
    const item: InboxItem = {
      id: 'scan:cr-1',
      kind: 'skill_creation_suggested',
      title: '新增技能',
      detail: '沉淀可复用步骤',
      actions: ['approve', 'reject'],
      scan: {
        action: 'create',
        patch: [{ key: 'description', value: '简短描述' }],
        createRecord: {
          kind: 'skill',
          name: 'Release Checker',
          description: '简短描述',
          body,
        },
      },
    };
    const values = initialProposalEditValues(item);
    expect(values.showTitle).toBe(true);
    expect(values.title).toBe('Release Checker');
    expect(values.hasBody).toBe(true);
    expect(values.body).toBe(body);
  });
});

describe('Cognition & skill evolution locale keys across zh/en/ja/pt', () => {
  const localesDir = join(__dirname, '../../src/renderer/locales');
  const requiredKeys = [
    'cognition.nightly_filter_focus',
    'cognition.nightly_filter_skipped',
    'skills.evolution.status_rolled_back',
    'cognition.nightly_reason_already_evaluated',
    'cognition.nightly_reason_provider_error',
  ];

  it.each(['zh', 'en', 'ja', 'pt'])('has all required keys with non-empty strings in %s.json', lang => {
    const table = JSON.parse(readFileSync(join(localesDir, `${lang}.json`), 'utf8')) as Record<string, string>;
    for (const key of requiredKeys) {
      expect(typeof table[key], `${lang}.${key}`).toBe('string');
      expect(table[key].trim().length, `${lang}.${key}`).toBeGreaterThan(0);
    }
  });
});
