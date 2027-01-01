import { describe, it, expect, beforeEach } from 'vitest';
import { createElement } from '../../src/renderer-next/node_modules/react';
import { renderToStaticMarkup } from '../../src/renderer-next/node_modules/react-dom/server';
import { KnowledgeQuizDialog } from '../../src/renderer-next/src/components/KnowledgeQuizDialog';
import { loadQuizProgress, saveQuizProgress, quizMarkdown, quizStorageKey, scoreQuiz,
  type QuizDraftState, type QuizQuestion } from '../../src/renderer-next/src/api/kbQuizFlow';

const questions: QuizQuestion[] = [
  { id: 1, type: 'single', question: 'Single?', options: ['First', 'Second'], answer: 'First', explain: 'Because' },
  { id: 2, type: 'short', question: 'Short?', options: [], answer: 'key point', explain: 'Because' },
];
const state = (over: Partial<QuizDraftState> = {}): QuizDraftState => ({
  scopeKey: 'account:personal::', quizKey: 'quiz-1', answers: {}, skipped: {}, selfMark: {},
  index: 0, instant: false, phase: 'answering', ...over,
});

const store = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  clear: () => store.clear(),
};

beforeEach(() => localStorage.clear());

describe('quiz flow state', () => {
  it('builds an account, kind, space, directory and quiz-specific restore key', () => {
    const key = quizStorageKey({ accountKey: 'account', scope: { kind: 'workspace', spaceId: 'space-a', dir: 'notes' }, quizKey: 'quiz 1' });
    expect(key).toContain(encodeURIComponent('quiz 1'));
    expect(key).toContain(encodeURIComponent('space-a'));
  });

  it('grades singles, requires self grading for shorts and counts skipped mutually exclusively', () => {
    const summary = scoreQuiz(questions, state({
      answers: { 1: 'Ｆｉｒｓｔ。', 2: 'I said the key point' }, selfMark: { 2: 'right' },
    }));
    expect(summary).toMatchObject({ right: 2, wrong: 0, skipped: 0, percent: 100 });
    const mixed = scoreQuiz(questions, state({ answers: { 1: 'Second', 2: 'attempt' }, selfMark: { 2: 'wrong' } }));
    expect(mixed.items.map(item => item.status)).toEqual(['wrong', 'wrong']);
    const skipped = scoreQuiz(questions, state({ answers: { 1: 'First', 2: 'attempt' }, skipped: { 1: true } }));
    expect(skipped).toMatchObject({ right: 0, wrong: 0, skipped: 2 });
  });

  it('restores only state addressed to the same quiz and scope', () => {
    const fallback = state({ answers: { 1: 'old' }, index: 2, phase: 'results' });
    const key = quizStorageKey({ accountKey: 'account', scope: { kind: 'personal', spaceId: null, dir: 'notes' }, quizKey: 'quiz-1' });
    saveQuizProgress(key, fallback);
    const restored = loadQuizProgress(key, state());
    expect(restored).toMatchObject({ answers: { 1: 'old' }, index: 2, phase: 'results' });
    const foreign = quizStorageKey({ accountKey: 'other', scope: { kind: 'personal', spaceId: null, dir: 'notes' }, quizKey: 'quiz-1' });
    expect(loadQuizProgress(foreign, state())).toEqual(state());
  });

  it('uses a monotonic hint token so stale responses cannot replace newer ones', async () => {
    const source = await import('node:fs').then(fs => fs.readFileSync(
      'src/renderer-next/src/components/KnowledgeQuizDialog.tsx', 'utf8'));
    expect(source).toContain('const hintRequest = useRef(0);');
    expect(source).toContain('const token = ++hintRequest.current;');
    expect(source).toMatch(/if \(token !== hintRequest\.current\) return;/);
    expect(source).not.toContain('const token = Date.now();');
  });

  it('exports a readable transcript including source and current responses', () => {
    const text = quizMarkdown('Library quiz', questions, state({ answers: { 1: 'First', 2: 'attempt' }, selfMark: { 2: 'wrong' } }));
    expect(text).toContain('# Library quiz');
    expect(text).toContain('Answer: First');
    expect(text).toContain('来源: （无来源）');
    expect(text).toContain('结果: wrong');
  });
});


describe('quiz dock container', () => {
  it('keeps result review, source guard and export tools in a dock card', () => {
    const quizQuestions: QuizQuestion[] = [{ id: 1, type: 'single', question: 'Q?', options: ['A', 'B'], answer: 'A', explain: 'Because', source: 'notes/a.md' }];
    const html = renderToStaticMarkup(createElement(KnowledgeQuizDialog, {
      t: (key: string, fallback?: string) => fallback || key,
      scope: { kind: 'personal', spaceId: null, dir: 'notes' }, accountKey: 'account-a',
      fingerprint: 'fp', quizKey: 'quiz', questions: quizQuestions, onSource: () => {}, onClose: () => {},
    }));
    expect(html).toContain('data-kb-quiz-flow');
    expect(html).toContain('data-kb-quiz-result-card');
    expect(html).toContain('原文片段');
    expect(html).toContain('导出 Markdown');
    expect(html).not.toContain('role="dialog"');
  });
});
