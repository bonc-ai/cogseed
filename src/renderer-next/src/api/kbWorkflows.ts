import { z } from 'zod';
import { invokeContract, streamChannel } from './bridge';

const sources = z.array(z.string());
const generation = z.object({ source: z.enum(['generated', 'cached', 'degraded']), reason: z.string().optional() });
export type MindNode = { label: string; source?: string; children: MindNode[] };
const mindNode: z.ZodType<MindNode> = z.lazy(() => z.object({
  label: z.string(), source: z.string().optional(), children: z.array(mindNode),
}));
const mindmap = generation.extend({ root: mindNode, scope: z.string(), files: sources });
const summary = generation.extend({ oneLiner: z.string(),
  docs: z.array(z.object({ name: z.string(), file: z.string(), text: z.string() })),
});
const question = z.object({ id: z.number(), type: z.enum(['single', 'short']), question: z.string(),
  options: sources, answer: z.string(), explain: z.string(), source: z.string().optional(),
});
const quiz = generation.extend({ questions: z.array(question), sources: sources.optional() });
const metadata = z.object({ ok: z.literal(true), description: z.string().optional(), cover: z.string().optional() });
const success = z.object({ ok: z.literal(true) });
export type LibraryMeta = { description?: string; cover?: string };
export type LibraryScope = { dir: string | null; spaceId: string | null };

export function generateMindmap(scope: LibraryScope, selection?: { doc: string } | { docs: string[] }) {
  return invokeContract({ channel: 'kb.mindmap', result: mindmap }, { ...scope, ...selection });
}

export function generateSummary(scope: LibraryScope) {
  return invokeContract({ channel: 'kb.summary', result: summary }, scope);
}

export function generateQuiz(scope: LibraryScope) {
  return invokeContract({ channel: 'kb.quiz', result: quiz }, scope);
}

const evidence = z.object({
  source: z.literal('library'), scope: z.enum(['global', 'space']), spaceId: z.string().optional(),
  path: z.string().min(1), chunkIdx: z.number().int().nonnegative(), snippet: z.string(),
  version: z.object({ bytes: z.number(), mtime: z.number() }).optional(),
});
export type Evidence = z.infer<typeof evidence>;
export type LibraryMessage = { role: 'user' | 'assistant'; content: string };
export type LibraryAnswerEvent = {
  type: 'delta' | 'final' | 'error'; text: string;
  citations?: Array<{ start: number; end: number; ref: Evidence }>;
  materials?: Evidence[];
  overview?: boolean;
};
const answerEvent = z.object({
  type: z.enum(['delta', 'final', 'error']), text: z.string(),
  evidence: z.array(z.unknown()).optional(),
  evidenceKind: z.enum(['cited', 'retrieved', 'overview']).optional(),
  citations: z.array(z.object({
    start: z.number().int().nonnegative(), end: z.number().int().positive(),
    evidenceIndex: z.number().int().nonnegative(),
  })).optional(),
});

export function askLibrary({ dir, spaceId }: LibraryScope, question: string, history: LibraryMessage[],
  onEvent: (event: LibraryAnswerEvent) => void) {
  return streamChannel('kbqa.askStream', { dir, space_id: spaceId, question, history }, raw => {
    const parsed = answerEvent.safeParse(raw);
    if (!parsed.success) return onEvent({ type: 'error', text: '' });
    const { type, text, evidenceKind, citations } = parsed.data;
    if (type !== 'final') return onEvent({ type, text });

    // Preserve indices until every citation has been resolved. Removing a bad
    // row first could silently redirect the following link to another file.
    const refs = parsed.data.evidence?.map(item => {
      const ref = evidence.safeParse(item).data;
      if (!ref || /[\\:\0]/.test(ref.path) || ref.path.split('/').some(p => !p || p === '..' || p === '.') ||
          (dir && !ref.path.startsWith(dir + '/'))) return;
      if (spaceId ? ref.scope !== 'space' || ref.spaceId !== spaceId : ref.scope !== 'global' || ref.spaceId) return;
      return ref;
    }) ?? [];
    const verified: LibraryAnswerEvent['citations'] = [];
    if (evidenceKind === 'cited') {
      for (const { start, end, evidenceIndex } of citations ?? []) {
        const ref = refs[evidenceIndex];
        if (ref?.version && ref.snippet.trim() && start >= (verified.at(-1)?.end ?? 0) && start < end && end <= text.length) {
          const anchor = text.slice(start, end).replace(/#chunk[ \t]+(?=\d+$)/, '#chunk ');
          if ([ref.path, ref.path.split('/').at(-1)].some(path => anchor === path + '#chunk ' + ref.chunkIdx)) {
            verified.push({ start, end, ref });
          }
        }
      }
    }
    onEvent({ type, text, citations: verified, overview: evidenceKind === 'overview',
      materials: evidenceKind === 'retrieved' || evidenceKind === 'overview'
        ? refs.filter((ref): ref is Evidence => !!ref) : [] });
  });
}

export function readLibraryMeta(name: string) {
  return invokeContract({ channel: 'contexts.getLibMeta', result: metadata }, { name });
}

export function saveLibraryMeta(name: string, patch: LibraryMeta) {
  return invokeContract({ channel: 'contexts.setLibMeta', result: success }, { name, ...patch });
}

const graph = z.object({
  nodes: z.array(z.object({ nodeId: z.string(), name: z.string(), status: z.string(), statement: z.string().optional() })),
  edges: z.array(z.object({ edgeId: z.string(), fromNodeId: z.string(), toNodeId: z.string(), relation: z.string(), status: z.string() })),
});
export type ReviewGraph = z.infer<typeof graph>;
export const readGraphReview = () => invokeContract({
  channel: 'kb.mathGraph.review.list', result: z.object({ graph }),
}, {});
export const reviewGraphRow = (ownerType: 'node' | 'edge', ownerId: string, action: 'approved' | 'rejected') =>
  invokeContract({ channel: 'kb.mathGraph.review.row', result: z.object({ review: z.object({ ownerId: z.string() }) }) },
    { ownerType, ownerId, action });
export const mergeGraphNodes = (sourceNodeId: string, targetNodeId: string) => invokeContract({
  channel: 'kb.mathGraph.review.mergeNodes', result: z.object({ merged: z.object({ merged: z.object({ nodeId: z.string() }) }) }),
}, { sourceNodeId, targetNodeId });
export const listGraphSyncTargets = () => invokeContract({
  channel: 'kb.mathGraph.ontology.targets', result: z.object({ targets: z.array(z.object({ id: z.string(), title: z.string() })) }),
}, {});
export const syncGraphToOntology = (ontologyId: string) => invokeContract({
  channel: 'kb.mathGraph.ontology.sync', result: z.object({ synced: z.number() }),
}, { ontologyId });
