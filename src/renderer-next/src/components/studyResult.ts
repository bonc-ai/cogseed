import { MINDMAP_ARCHIVE_MAX_NODES } from '../../../shared/mindmap-view';
import { z } from 'zod';
import type { useI18n } from '../i18n';

const text = z.string().trim().min(1).max(600);
const detail = z.object({label:text, points:z.array(text).min(1).max(8)});
const branch = z.object({ label: text, points: z.array(z.union([text,detail])).min(1).max(12) });
const map = z.object({ kind: z.literal('study-map'), title: text, branches: z.array(branch).min(1).max(16) });
const question = z
  .object({
    question: text, hint: text.optional(), excerpt: text.optional(), file: text.optional(),
    type: z.literal('single').optional(), options: z.array(text).min(2).max(4),
    correct: z.number().int().nonnegative(),
    explain: text,
  })
  .refine((q) => q.correct < q.options.length && new Set(q.options).size === q.options.length);
const short = z.object({ type: z.literal('short'), question: text, answer: text, explain: text,
  hint: text.optional(), excerpt: text.optional(), file: text.optional(), options: z.never().optional(), correct: z.never().optional() });
const quiz = z.object({ kind: z.literal('study-quiz'), questions: z.array(z.union([question, short])).min(1).max(20) });
const result = z.discriminatedUnion('kind', [map, quiz]);
export type Study = z.infer<typeof result>;

export function parseStudy(body: string): Study | null {
  if (body.length > 50000 || !body.includes('"study-')) return null;
  try {
    const data = body.trim().match(/^```(?:json)?\s*([\s\S]+?)\s*```$/i)?.[1] ?? body;
    const parsed = result.safeParse(JSON.parse(data));
    // The schema bounds preview depth and fan-out. Archive limits apply only in the editor.
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function buildPrompt(kind: string, t: ReturnType<typeof useI18n>['t'], legacy = false) {
  if (kind === 'analysis') return t('libraryBot.analyzePrompt');
  const schema =
    kind === 'map'
      ? '{"kind":"study-map","title":"…","branches":[{"label":"…","points":[{"label":"…","points":["…"]}]}]}'
      : '{"kind":"study-quiz","questions":[{"question":"…","options":["…","…","…","…"],"correct":0,"explain":"…","hint":"…","file":"…","excerpt":"…"},{"type":"short","question":"…","answer":"…","explain":"…","hint":"…","file":"…","excerpt":"…"}]}';
  const guidance = kind === 'map' && !legacy
    ? t('libraryBot.mapLimits', undefined, { limit: MINDMAP_ARCHIVE_MAX_NODES }) + ' ' : '';
  return t('libraryBot.' + kind) + '。' + guidance + t('libraryBot.prompt') + (kind === 'quiz' ? ' ' + t('libraryBot.mixed') : '') + ' ' + schema;
}

export function studyPrompt(kind: string, t: ReturnType<typeof useI18n>['t']) {
  return buildPrompt(kind, t);
}

export function studyTaskForPrompt(raw: string, t: ReturnType<typeof useI18n>['t']) {
  if (raw === buildPrompt('map', t) || raw === buildPrompt('map', t, true)) return 'map';
  if (raw === buildPrompt('quiz', t)) return 'quiz';
}
