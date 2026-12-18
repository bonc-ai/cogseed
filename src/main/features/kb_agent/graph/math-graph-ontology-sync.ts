import { createHash } from 'node:crypto';
import { listOntologiesMd, readOntologyMd, saveOntologyMd } from '../../cognition/ontology-md/store';
import { upsertEntityInMarkdown, upsertRuleInMarkdown } from '../../cognition/ontology-md/model';
import { localMathGraphStore } from './math-graph-review-service';

const domain = 'math-calculus';
const ruleKinds = new Set(['theorem', 'formula', 'method', 'mistake-rule']);

export function listMathGraphSyncTargets(userId: string) {
  return listOntologiesMd(userId).filter(item => item.scope === 'personal')
    .map(({ id, title }) => ({ id, title }));
}

function plain(value: string, limit: number) {
  return value.replace(/[\r\n<>\[\]]/g, ' ').trim().slice(0, limit);
}

export async function syncApprovedMathGraph(userId: string, ontologyId: string, assertCurrent: () => void) {
  const destination = readOntologyMd(userId, ontologyId);
  if (!destination || destination.parsed.meta.scope !== 'personal' || destination.parsed.meta.status !== 'active') {
    throw new Error('math_graph_sync_target_unavailable');
  }

  const store = localMathGraphStore(userId);
  let markdown = destination.raw;
  let synced = 0;
  try {
    const approved = store.listNodes({ userId, domain, status: 'approved', limit: 5_000 });
    const ruleTitles = new Set(destination.parsed.rules.map(row => row.title));
    const entityNames = new Set(destination.parsed.entities.map(row => row.name));
    for (const node of approved) {
      if (!node.domainKind) continue;
      const anchorId = 'math-' + createHash('sha256').update(domain + ':' + node.nodeId).digest('hex').slice(0, 24);
      if (markdown.includes('<!-- id: ' + anchorId + ' -->')) continue;
      const name = plain(node.name, 200);
      const statement = plain(node.statement || node.name, 2_000);
      if (!name || !statement) continue;
      const source = 'math-graph:' + domain + '/' + node.nodeId;
      if (ruleKinds.has(node.domainKind)) {
        if (ruleTitles.has(name)) continue;
        markdown = upsertRuleInMarkdown(markdown, {
          anchorId, title: name, body: statement, sources: [source],
        }, ontologyId);
        ruleTitles.add(name);
      } else {
        if (entityNames.has(name)) continue;
        markdown = upsertEntityInMarkdown(markdown, {
          anchorId, name, entityType: node.domainKind,
          facts: [{ key: '说明', value: statement, sources: [source] }],
        }, ontologyId);
        entityNames.add(name);
      }
      synced += 1;
    }
  } finally {
    store.close();
  }

  assertCurrent();
  if (synced) await saveOntologyMd(userId, ontologyId, markdown, {
    expectedRaw: destination.raw, preserveAuthority: true, preserveStatus: true,
    actor: 'user', summary: '同步已审核的数学图谱', sourceRef: 'math-graph:' + domain, assertCurrent,
  });
  return { synced };
}
