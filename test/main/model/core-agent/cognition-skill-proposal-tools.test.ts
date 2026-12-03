import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const uid = 'skill-proposal-tools-user';
let root: string;
let previousRoot: string | undefined;

beforeEach(async () => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-skill-proposal-tools-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  const users = await import('../../../../src/main/features/users');
  users.activateUser(uid);
});

afterEach(() => {
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function seedSkill(skillId: string): string {
  const dir = path.join(root, uid, 'cloud', 'skills', skillId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: "${skillId}"\ndescription: "seed"\n---\n\n# ${skillId}\n\n旧正文\n`);
  fs.mkdirSync(path.join(dir, 'references'), { recursive: true });
  for (const rel of ['input-contract.md', 'output-contract.md', 'skill-spec.yaml', 'ontology-mapping.md', 'validation-contract.md', 'governance-boundaries.md', 'eval-cases.yaml', 'failure-modes.md']) {
    fs.writeFileSync(path.join(dir, 'references', rel), `# ${rel}\n`);
  }
  fs.mkdirSync(path.join(dir, 'evals'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'evals', 'evals.json'), JSON.stringify({ schema_version: 2, cases: [{ id: 'smoke', kind: 'prompt', input: 'in', expected: 'out' }] }));
  fs.mkdirSync(path.join(dir, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'agents', 'openai.yaml'), 'name: seed\n');
  return dir;
}

describe('propose_skill_tree_update tool', () => {
  it('stages a complete-tree update without touching live', async () => {
    const live = seedSkill('proposal-skill');
    const staging = path.join(root, 'staging', 'proposal-skill');
    fs.cpSync(live, staging, { recursive: true });
    fs.writeFileSync(path.join(staging, 'SKILL.md'), `---\nname: "proposal-skill"\ndescription: "seed"\n---\n\n# proposal-skill\n\n新正文\n`);
    const factory = await import('../../../../src/main/model/core-agent/cognition-skill-proposal-tools');
    const [tool] = factory.createCognitionSkillProposalTools({ userId: uid, extraRoots: [path.join(root, 'staging')] });
    const result = await tool.execute({ skillId: 'proposal-skill', sourceDir: staging, rationale: 'update body' }, {} as never);
    const parsed = JSON.parse(String(result.content)) as { status: string; proposalId: string; reasons?: string[] };
    expect(parsed.status).toBe('staged');
    expect(parsed.proposalId).toBeTruthy();
    expect(fs.readFileSync(path.join(live, 'SKILL.md'), 'utf8')).toContain('旧正文');
    const service = await import('../../../../src/main/features/skill_evolution/service');
    const proposal = service.readSkillEvolutionProposal(uid, 'proposal-skill', parsed.proposalId);
    expect(proposal?.mode).toBe('patch');
  });

  it('rejects a staging directory outside the visible roots', async () => {
    seedSkill('proposal-skill');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'));
    const factory = await import('../../../../src/main/model/core-agent/cognition-skill-proposal-tools');
    const [tool] = factory.createCognitionSkillProposalTools({ userId: uid });
    const result = await tool.execute({ skillId: 'proposal-skill', sourceDir: outside, rationale: 'x' }, {} as never);
    expect(result.isError).toBe(true);
    expect(String(result.content)).toContain('outside');
  });
});
