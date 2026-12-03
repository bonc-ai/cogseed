/**
 * Deterministic full skill-package builder. Keeps the required Level-A shape
 * in one place for new-skill proposals; generated files are still subject to
 * the existing structure/security/eval gates.
 */
import { createHash } from 'node:crypto';
import { validateSkillDir } from '../../quality';

export interface SkillPackageFile {
  path: string;
  content: string;
  contentHash?: string;
}

export interface SkillEvalCaseV2 {
  id: string;
  kind: 'prompt' | 'script';
  input?: string;
  expected?: string;
  script?: string;
  args?: string[];
  expectFile?: { path: string; minBytes?: number };
}

export interface SkillPackageSeed {
  skillId: string;
  title: string;
  description: string;
  body: string;
  references?: Record<string, string>;
  scripts?: Record<string, string>;
  evalCases?: SkillEvalCaseV2[];
}

export const REQUIRED_PACKAGE_FILES = [
  'SKILL.md',
  'agents/openai.yaml',
  'evals/evals.json',
  'references/input-contract.md',
  'references/output-contract.md',
  'references/skill-spec.yaml',
  'references/ontology-mapping.md',
  'references/validation-contract.md',
  'references/governance-boundaries.md',
  'references/eval-cases.yaml',
  'references/failure-modes.md',
] as const;

function hash(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function file(path: string, content: string): SkillPackageFile {
  return { path, content, contentHash: hash(content) };
}

function frontmatter(name: string, description: string): string {
  return `---\nname: "${name}"\ndescription: "${description.replace(/"/g, "'")}"\n---\n\n`;
}

export function buildSkillPackageFiles(seed: SkillPackageSeed): SkillPackageFile[] {
  const body = seed.body.trim();
  const outline = [
    frontmatter(seed.skillId, seed.description),
    `# ${seed.title}`,
    '',
    body,
    '',
  ].join('\n');
  const refs = seed.references || {};
  const readme = (title: string, text: string) => `# ${title}\n\n${text.trim()}\n`;
  const files: SkillPackageFile[] = [
    file('SKILL.md', outline),
    file('agents/openai.yaml', `name: ${seed.skillId}\ndescription: ${JSON.stringify(seed.description)}\n`),
    file('evals/evals.json', JSON.stringify({ schema_version: 2, cases: seed.evalCases || [] }, null, 2) + '\n'),
    file('references/input-contract.md', readme('Input contract', refs['input-contract'] || 'Receive task_id, owner_context and the task payload; never guess missing inputs.')),
    file('references/output-contract.md', readme('Output contract', refs['output-contract'] || 'Return a success or failure result with paths, checks and audit refs.')),
    file('references/skill-spec.yaml', refs['skill-spec'] || 'promotion_ceiling: staged\nproduction_release_allowed: false\nlifecycle_state: draft\n'),
    file('references/ontology-mapping.md', readme('Ontology mapping', refs['ontology-mapping'] || 'Map the procedure to the relevant ontology rules and source refs.')),
    file('references/validation-contract.md', readme('Validation contract', refs['validation-contract'] || 'Record the checks that prove the output is usable.')),
    file('references/governance-boundaries.md', readme('Governance boundaries', refs['governance-boundaries'] || 'Stay inside the user workspace and the declared file boundaries.')),
    file('references/eval-cases.yaml', refs['eval-cases'] || 'cases: []\n'),
    file('references/failure-modes.md', readme('Failure modes', refs['failure-modes'] || 'Missing input, unsupported renderer, stale version or failed verification must be reported, not hidden.')),
  ];
  for (const [rel, content] of Object.entries(seed.scripts || {})) {
    if (!/^scripts\/[A-Za-z0-9_.-]+$/.test(rel) || rel.includes('..')) continue;
    files.push(file(rel, content));
  }
  return files;
}

export function validateSkillPackageFiles(files: readonly SkillPackageFile[]): { ok: boolean; issues: string[] } {
  const issues: string[] = [];
  const paths = new Set(files.map((row) => row.path));
  for (const required of REQUIRED_PACKAGE_FILES) if (!paths.has(required)) issues.push(`missing ${required}`);
  if (files.length > 64) issues.push('too many files');
  let total = 0;
  for (const row of files) {
    if (!row.path || row.path.startsWith('/') || row.path.includes('..')) issues.push(`invalid path ${row.path}`);
    if (typeof row.content !== 'string') issues.push(`invalid content ${row.path}`);
    total += row.content.length;
  }
  if (total > 8 * 1024 * 1024) issues.push('package exceeds 8MB');
  const evals = files.find((row) => row.path === 'evals/evals.json');
  if (evals) {
    try {
      const parsed = JSON.parse(evals.content) as { cases?: unknown };
      if (!Array.isArray(parsed.cases) || !parsed.cases.length) issues.push('evals/evals.json needs at least one case');
    } catch {
      issues.push('evals/evals.json is not valid JSON');
    }
  }
  return { ok: issues.length === 0, issues };
}

/** Structure gate on a materialized package directory. */
export function validateMaterializedSkillPackage(dir: string): { ok: boolean; issues: string[] } {
  const quality = validateSkillDir(dir);
  return { ok: quality.ok, issues: quality.violations.filter((row) => row.level === 'EXTREME').map((row) => row.rule) };
}
