import type { OntologyMdDocument, OntologyMdSummary } from './cognitionOntology';

type Summary = Pick<OntologyMdSummary, 'id' | 'version' | 'status'>;

// Each request owns its ordering. IPC reads already in flight cannot be aborted,
// so check the account and view lifetime on both sides of every await.
export async function loadOntologyBatch(
  summaries: readonly Summary[],
  cache: Map<string, OntologyMdDocument>,
  read: (id: string) => Promise<OntologyMdDocument>,
  current: () => boolean,
  force = false,
) {
  const matches = (item: Summary, doc?: OntologyMdDocument): doc is OntologyMdDocument =>
    doc?.id === item.id && doc.parsed.meta.id === item.id &&
    doc.parsed.meta.version === item.version && doc.parsed.meta.status === item.status;
  const ordered: (OntologyMdDocument | undefined)[] = [];
  const failed: string[] = [];
  let cursor = 0;
  const worker = async () => {
    while (current() && cursor < summaries.length) {
      const index = cursor++;
      const item = summaries[index];
      const before = cache.get(item.id);
      if (!force && matches(item, before)) {
        ordered[index] = before;
        continue;
      }
      try {
        const doc = await read(item.id);
        if (!current()) return;
        // A newer read, edit or archive may have replaced the cache entry.
        const latest = cache.get(item.id);
        const result = latest === before ? doc : latest;
        if (matches(item, result)) {
          ordered[index] = result;
          cache.set(item.id, result);
          continue;
        }
      } catch {
        if (!current()) return;
      }
      failed.push(item.id);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, summaries.length) }, worker));
  if (!current()) return;
  return { docs: ordered.filter((d): d is OntologyMdDocument => Boolean(d)), failed };
}
