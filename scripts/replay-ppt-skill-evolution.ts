/**
 * One-time replay: install ppt-visual-design v1, then record the two real
 * iterations as v2 (light default) and v3 (preview-safe delivery).
 *
 * Usage:
 *   npx tsx scripts/replay-ppt-skill-evolution.ts --uid <uid> [--dry-run] [--rollback]
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { activateUser } from '../src/main/features/users';
import {
  proposeSkillCreation,
  proposeSkillEvolution,
  confirmSkillEvolution,
  promoteConfirmedSkillEvolution,
  listSkillEvolutionProposals,
  rollbackSkillEvolutionForKstar,
} from '../src/main/features/skill_evolution/service';

const SKILL_ID = 'ppt-visual-design';
const templateDir = path.join(__dirname, '../src/main/features/skill_evolution/templates', SKILL_ID);

function readTemplateFiles(): Array<{ path: string; content: string }> {
  const out: Array<{ path: string; content: string }> = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const rel = path.relative(templateDir, full).split(path.sep).join('/');
        out.push({ path: rel, content: fs.readFileSync(full, 'utf8') });
      }
    }
  };
  walk(templateDir);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const uid = args[args.indexOf('--uid') + 1];
  if (!uid || uid.startsWith('--')) throw new Error('missing --uid');
  activateUser(uid);
  const dryRun = args.includes('--dry-run');
  const doRollback = args.includes('--rollback');

  if (doRollback) {
    const promoted = listSkillEvolutionProposals(uid, { skillId: SKILL_ID })
      .filter((row) => row.status === 'promoted' && row.mode !== 'create');
    const last = promoted[0];
    if (!last) throw new Error('no promoted patch to roll back');
    const result = last.mode === 'create'
      ? await rollbackSkillEvolutionForKstar(uid, SKILL_ID, last.id, 'replay rollback')
      : await rollbackSkillEvolutionForKstar(uid, SKILL_ID, last.id, 'replay rollback');
    console.log('rollback', last.id, result);
    return;
  }

  const existing = listSkillEvolutionProposals(uid, { skillId: SKILL_ID });
  let v1 = existing.find((row) => row.mode === 'create' && row.status === 'promoted');
  if (!v1) {
    const files = readTemplateFiles();
    const staged = await proposeSkillCreation(uid, {
      skillId: SKILL_ID,
      title: 'PPT visual design',
      rationale: 'PPT task ksreq-97e584549879 produced a reusable build/verify/deliver pipeline.',
      evidenceRefs: ['ksreq-97e584549879', 'ksreq-4f1f9339756a', 'ksreq-cbbb3def9c1a'],
      files,
    });
    console.log('v1 proposal', staged.proposalId, staged.status, staged.reasons);
    if (dryRun || staged.status !== 'staged') return;
    await confirmSkillEvolution(uid, SKILL_ID, staged.proposalId, { userId: uid }, {
      rendererAcknowledgement: { acknowledgedAt: new Date().toISOString() },
    });
    const promoted = await promoteConfirmedSkillEvolution(uid, SKILL_ID, staged.proposalId,
      { acknowledgedAt: new Date().toISOString() });
    console.log('v1 promote', promoted);
    v1 = listSkillEvolutionProposals(uid, { skillId: SKILL_ID }).find((row) => row.id === staged.proposalId);
  } else {
    console.log('v1 already promoted', v1.id);
  }

  const patch = async (id: string, file: string, find: string, replace: string, rationale: string) => {
    const proposals = listSkillEvolutionProposals(uid, { skillId: SKILL_ID });
    if (proposals.some((row) => row.rationale.includes(rationale))) {
      console.log('patch already present', rationale);
      return;
    }
    const staged = await proposeSkillEvolution(uid, {
      skillId: SKILL_ID, rationale, evidenceRefs: ['ksreq-4f1f9339756a'], patch: { file, find, replace },
    });
    console.log('patch proposal', id, staged.proposalId, staged.status, staged.reasons);
    if (dryRun || staged.status !== 'staged') return;
    await confirmSkillEvolution(uid, SKILL_ID, staged.proposalId, { userId: uid }, {
      rendererAcknowledgement: { acknowledgedAt: new Date().toISOString() },
    });
    const promoted = await promoteConfirmedSkillEvolution(uid, SKILL_ID, staged.proposalId,
      { acknowledgedAt: new Date().toISOString() });
    console.log('patch promote', staged.proposalId, promoted);
  };

  await patch('v2', 'references/design-system.md',
    '- Default light. Dark only on explicit request.',
    '- Default light. Dark only on explicit request. Rebuild with a measured contrast check (body ≥ 4.5; large text ≥ 3.0) when the user says “too dark”.',
    'v2: task ksreq-4f1f9339756a — light theme and measured contrast');
  await patch('v3', 'references/output-contract.md',
    'Deliver PPTX + PDF + page PNGs. The three files must describe the same deck.',
    'Deliver PPTX + PDF + page PNGs. The three files must describe the same deck. If the in-app preview only reads text, diagnose the preview and deliver the PDF/PNG instead of rebuilding.',
    'v3: task ksreq-cbbb3def9c1a — preview text-only diagnosis and PDF/PNG delivery');
  console.log('versions', listSkillEvolutionProposals(uid, { skillId: SKILL_ID })
    .filter((row) => row.status === 'promoted')
    .map((row) => ({ id: row.id, mode: row.mode || 'patch', version: row.promotedVersion })));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
