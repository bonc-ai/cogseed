import { z } from 'zod';
import { invokeContract } from './bridge';
import type { KbLibraryScope } from './kbCommon';

export type QuizQuestion = {
  id: number; type: 'single' | 'short'; question: string; options: string[];
  answer: string; explain: string; source?: string; hint?: string; excerpt?: string; file?: string;
};
export type QuizPhase = 'answering' | 'results';
export type QuizDraftState = {
  scopeKey: string; quizKey: string;
  answers: Record<number, string>; skipped: Record<number, boolean>;
  selfMark: Record<number, 'right' | 'wrong'>;
  practice?: number[]; index: number; instant: boolean; phase: QuizPhase;
};
export type QuizHint = { level: 1 | 2; text?: string; snippet?: string; source: string; reason?: string };

const question = z.object({
  id: z.number().int(), type: z.enum(['single', 'short']), question: z.string().min(1),
  options: z.array(z.string()), answer: z.string(), explain: z.string(), source: z.string().optional(),
});
const generation = z.object({ source: z.enum(['generated', 'cached', 'degraded']), reason: z.string().optional() });
const quizResult = generation.extend({ questions: z.array(question), sources: z.array(z.string()).optional() });
const hintContract = z.object({
  hint: z.string().optional(), snippet: z.string().optional(), covered: z.boolean().optional(),
  source: z.enum(['generated', 'material', 'degraded']), reason: z.string().optional(),
});
const exportResult = z.object({ ok: z.boolean(), canceled: z.boolean().optional(), filePath: z.string().optional() });

export function quizStorageKey(input: { accountKey: string; scope: KbLibraryScope; quizKey: string }): string {
  const scopeKey = [input.accountKey, input.scope.kind, input.scope.spaceId ?? '', input.scope.dir].join(':');
  return ['kb-quiz-progress', encodeURIComponent(scopeKey), encodeURIComponent(input.quizKey)].join('/');
}

export function loadQuizProgress<T extends QuizDraftState>(key: string, fallback: T): T {
  try {
    const raw = JSON.parse(localStorage.getItem(key) || 'null') as Partial<QuizDraftState> | null;
    if (!raw || raw.scopeKey !== fallback.scopeKey || raw.quizKey !== fallback.quizKey) return fallback;
    return {
      ...fallback,
      practice: Array.isArray(raw.practice) ? raw.practice.filter(Number.isInteger) : undefined,
      answers: raw.answers && typeof raw.answers === 'object' ? raw.answers : {},
      skipped: raw.skipped && typeof raw.skipped === 'object' ? raw.skipped : {},
      selfMark: raw.selfMark && typeof raw.selfMark === 'object' ? raw.selfMark : {},
      index: Number.isInteger(raw.index) ? Math.max(0, raw.index!) : 0,
      instant: raw.instant === true,
      phase: raw.phase === 'results' ? 'results' : 'answering',
    };
  } catch { return fallback; }
}

export function saveQuizProgress(key: string, state: QuizDraftState): void {
  localStorage.setItem(key, JSON.stringify(state));
}

export function scoreQuiz(questions: QuizQuestion[], state: QuizDraftState) {
  const items = questions.map(item => {
    const answer = state.answers[item.id] ?? '';
    if (item.type === 'single') {
      const status = state.skipped[item.id] || !answer
        ? 'skipped' as const
        : normalizeAnswer(answer) === normalizeAnswer(item.answer) ? 'right' as const : 'wrong' as const;
      return { id: item.id, status };
    }
    const mark = state.selfMark[item.id];
    const status = state.skipped[item.id] || !answer.trim() || !mark
      ? 'skipped' as const : mark;
    return { id: item.id, status };
  });
  const count = (status: string) => items.filter(item => item.status === status).length;
  const right = count('right'), wrong = count('wrong'), skipped = count('skipped');
  return { items, right, wrong, skipped, total: questions.length,
    percent: questions.length ? Math.round(right / questions.length * 100) : 0 };
}

function normalizeAnswer(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/^[\sA-Da-d][.、．:：\s]+/, '').replace(/[\s，,。.]+$/g, '');
}

export function quizMarkdown(title: string, questions: QuizQuestion[], state: QuizDraftState): string {
  return `# ${title}\n\n` + questions.map((item, index) => {
    const status = scoreQuiz([item], state).items[0].status;
    return `## ${index + 1}. ${item.question}\n\n- Answer: ${item.answer}\n- 解析: ${item.explain}\n- 来源: ${item.source || '（无来源）'}\n- 你的答案: ${state.answers[item.id] || '（跳过）'}\n- 结果: ${status}\n`;
  }).join('\n');
}

export function generateQuiz(scope: KbLibraryScope) {
  const contract = { channel: 'kb.quiz', result: quizResult };
  return invokeContract(contract, { dir: scope.dir || null, spaceId: scope.kind === 'workspace' ? scope.spaceId : null });
}

export function quizHint(scope: KbLibraryScope, input: {
  question: QuizQuestion; fingerprint: string; level: 1 | 2;
}) {
  return invokeContract({ channel: 'kb.quiz.hint', result: hintContract }, {
    level: input.level, question: input.question.question, answer: input.question.answer,
    options: input.question.options, type: input.question.type,
    source: input.question.source ?? null, dir: scope.dir || null,
    spaceId: scope.kind === 'workspace' ? scope.spaceId : null,
    fingerprint: input.fingerprint, qid: input.question.id,
  });
}

export function sendQuizFeedback(input: { fingerprint: string; question: QuizQuestion; verdict: 'good' | 'bad'; status: string }) {
  return invokeContract({ channel: 'kb.quiz.feedback', result: z.object({ ok: z.boolean() }) }, {
    fingerprint: input.fingerprint, qid: input.question.id, verdict: input.verdict,
    type: input.question.type, source: input.question.source ?? null,
    correct: input.status === 'right',
  });
}

export function exportQuizMarkdown(text: string, title: string) {
  return invokeContract({ channel: 'kb.quiz.exportMarkdown', result: exportResult }, { text, title });
}
export function exportQuizPdf(html: string, title: string) {
  return invokeContract({ channel: 'kb.quiz.exportPdf', result: exportResult }, { html, title });
}

/** Stable enough for local progress/hint correlation; not a security token. */
export function quizIdentity(scope: KbLibraryScope, questions: QuizQuestion[]): { fingerprint: string; quizKey: string } {
  const canonical = JSON.stringify([scope.kind, scope.spaceId, scope.dir, questions.map(({ id, question, answer }) => [id, question, answer])]);
  let hash = 2166136261;
  for (let index = 0; index < canonical.length; index++) {
    hash ^= canonical.charCodeAt(index);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return { fingerprint: hash.toString(16), quizKey: hash.toString(16) };
}
