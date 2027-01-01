import { describe, it, expect } from 'vitest';
import { createElement } from '../../src/renderer-next/node_modules/react';
import { renderToStaticMarkup } from '../../src/renderer-next/node_modules/react-dom/server';
import { KnowledgeAssistantDock, type AssistantView } from '../../src/renderer-next/src/components/KnowledgeAssistantDock';

const accountGeneration = { current: 1 };
const scope = { kind: 'personal' as const, spaceId: null, dir: 'notes' };
const translate = (key: string, fallback?: string, vars?: Record<string, string | number>) =>
  (fallback || key).replace(/\{(\w+)\}/g, (match, name: string) => vars?.[name] != null ? String(vars[name]) : match);
const base = {
  t: translate,
  scope, accountGeneration, accountKey: 'account-a', documents: [], contentCount: undefined, checked: [], focusedDoc: undefined,
  libraryName: 'Notes', open: true, view: 'qa' as AssistantView,
  onOpenChange: () => {}, onViewChange: () => {},
};

describe('KnowledgeAssistantDock', () => {
  it('renders the persistent dock shell, current library and local inference notice', () => {
    const html = renderToStaticMarkup(createElement(KnowledgeAssistantDock, base));
    expect(html).toContain('data-kb-assistant-dock');
    expect(html).toContain('Notes');
    expect(html).toContain('本地推理 · 资料不上云');
    expect(html).toContain('aria-label="关闭 AI 解析与问答"');
    expect(html).toContain('data-kb-workflow-question');
  });

  it('restores the legacy analysis card without starting generation', () => {
    const html = renderToStaticMarkup(createElement(KnowledgeAssistantDock, { ...base, documents: [
      { path: 'notes/a.md', type: 'file' },
      { path: 'notes/b.md', type: 'file' },
    ] as any, contentCount: 7 }));
    expect(html).toContain('data-kb-assistant-legacy-card');
    expect(html).toContain('AI 解析本知识库');
    expect(html).toContain('当前库：Notes · 7 个内容');
    expect(html).toContain('data-kb-assistant-generate="mindmap"');
    expect(html).toContain('data-kb-assistant-generate="quiz"');
    expect(html).toContain('data-kb-assistant-generate="analysis"');
    expect(html.match(/data-kb-assistant-generate/g)).toHaveLength(3);
    expect(html).not.toContain('data-kb-workflow-progress');
  });

  it('keeps mounted workflow state while the dock is visually closed', () => {
    const html = renderToStaticMarkup(createElement(KnowledgeAssistantDock, { ...base, open: false }));
    expect(html).toContain('data-kb-assistant-dock');
    expect(html).toContain('hidden=""');
    expect(html).toContain('data-kb-qa-panel');
    expect(html).toContain('data-kb-workflow-question');
  });

  it('keeps QA mounted while quiz or mindmap views are active', () => {
    const quiz = renderToStaticMarkup(createElement(KnowledgeAssistantDock, { ...base, view: 'quiz' }));
    const mindmap = renderToStaticMarkup(createElement(KnowledgeAssistantDock, { ...base, view: 'mindmap' }));
    expect(quiz).toContain('data-kb-workflow-result="quiz"');
    expect(quiz).toContain('data-kb-qa-panel');
    expect(quiz).not.toContain('<dialog');
    expect(mindmap).toContain('data-kb-workflow-result="mindmap"');
    expect(mindmap).toContain('当前目录没有可用的索引');
    expect(mindmap).toContain('data-kb-qa-panel');
    expect(mindmap).not.toContain('<dialog');
  });

  it('keeps quiz and mindmap result components available for generated workflow state', async () => {
    const fs = await import('node:fs');
    const source = fs.readFileSync('src/renderer-next/src/components/KnowledgeAssistantDock.tsx', 'utf8');
    expect(source).toContain('<KnowledgeQuizDialog');
    expect(source).toContain('<KnowledgeMindmapDialog');
    expect(source).toContain('data-kb-workflow-regenerate');
    expect(source).toContain('data-kb-workflow-cancel');
    expect(source).toContain('const cancelWorkflow = () => {');
    expect(source).toMatch(/revision\.current \+= 1;\n    setBusy\(false\)/);
  });

  it('uses a dialog drawer only below 1024px and supports Escape markup', () => {
    const html = renderToStaticMarkup(createElement(KnowledgeAssistantDock, { ...base, breakpoint: 'narrow' }));
    expect(html).toContain('data-kb-assistant-drawer');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('data-kb-assistant-escape="true"');
    expect(html).not.toContain('<dialog');
  });
});


describe('KnowledgeAssistantDock analysis flow', () => {
  it('appends the analysis result slot to the mounted QA message flow', () => {
    const html = renderToStaticMarkup(createElement(KnowledgeAssistantDock, { ...base, view: 'analysis' }));
    expect(html).toContain('data-kb-qa-panel');
    expect(html).toContain('data-kb-analysis-message');
    expect(html).toContain('data-kb-workflow-result="analysis"');
    expect(html).not.toContain('hidden="" data-kb-workflow-result="analysis"');
  });
});

describe('KnowledgeAssistantDock legacy locale contract', () => {
  it('uses the restored legacy wording in all four locale tables', async () => {
    const fs = await import('node:fs');
    const source = fs.readFileSync('src/renderer-next/src/components/KnowledgeAssistantDock.tsx', 'utf8');
    const keys = [
      'kb.workbench.right_local', 'kb.workbench.analysis_title', 'kb.workbench.gen_mindmap',
      'kb.workbench.gen_quiz', 'kb.workbench.right_lib_summary', 'kb.workbench.analysis_generate',
    ];
    for (const key of keys) expect(source).toContain(`t('${key}'`);
    for (const lang of ['zh', 'en', 'ja', 'pt']) {
      const table = JSON.parse(fs.readFileSync(`src/renderer/locales/${lang}.json`, 'utf8'));
      for (const key of keys) expect(table[key], `${lang}: ${key}`).toBeTruthy();
      expect(table['rendererNext.kb.assistantClose']).not.toContain('workspace');
    }
  });
});
