import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import { safeId } from '../../storage';
import { prompts } from '../../prompts/loader';
import { userSkillsDir, userLocalRoot } from '../../paths';
import { createReadInputProof } from '../../util/read-input-proof';
import * as path from 'node:path';

import type { Agent, AgentRuntime } from '../agents';
import { isAgentEnabled } from '../component_enabled';
import { assertCogSeedAgentId, assertCogSeedConversationId, assertCogSeedUserId } from './paths';
import type { RuntimeTextContext } from '../cogseed_runtime/protocol';

const MAX_AGENT_CONTEXT_CHARS = 24_000;
const COGSEED_EXECUTABLE_CLI_RUNTIMES = new Set([
  'claude',
  'codex',
  'openclaw',
  'opencode',
  'hermes',
  'workbuddy',
]);

export function isCogSeedAgentRuntimeSupported(runtime: AgentRuntime | null | undefined): boolean {
  return !runtime || runtime.kind === 'in_process' || COGSEED_EXECUTABLE_CLI_RUNTIMES.has(runtime.cli);
}

export interface CogSeedAgentExecutionContext {
  agentId: string;
  agentName: string;
  workflow: string;
  skillList?: string[];
  skillInstructions?: RuntimeTextContext[];
  /** Host-only source fence; carry through the original final prompt admission. */
  assertSkillInstructionsCurrent?: () => void;
  /** Workspace-local AGENTS.md / CLAUDE.md, already clipped and trusted by selection. */
  workspaceInstructions?: RuntimeTextContext[];
  interactive: true;
  runtime: AgentRuntime;
  description?: string;
  role?: string;
  knowhow: string[];
  standards: string[];
}

export interface ResolveCogSeedAgentExecutionContextDeps {
  getAgentForChatDispatch?: (userId: string, agentId: string) => Promise<Agent | null>;
  isAgentEnabled?: (userId: string, agentId: string) => boolean;
  getWorkspacePath?: (userId: string, conversationId: string) => Promise<string>;
}

const WORKSPACE_INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md'] as const;
const MAX_WORKSPACE_INSTRUCTION_CHARS = 16_000;

async function readWorkspaceInstructions(workspaceRoot: string): Promise<RuntimeTextContext[]> {
  const out: RuntimeTextContext[] = [];
  for (const name of WORKSPACE_INSTRUCTION_FILES) {
    const file = path.join(workspaceRoot, name);
    try {
      const content = await fs.readFile(file, 'utf8');
      const trimmed = content.trim();
      if (!trimmed) continue;
      out.push({
        type: 'text',
        label: `Workspace instructions: ${name}`,
        content: clip(trimmed, MAX_WORKSPACE_INSTRUCTION_CHARS),
      });
    } catch {
      // Missing/unreadable instruction files are normal.
    }
  }
  return out;
}

function cleanList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return Array.from(new Set(value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean)));
}

function clip(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

/** Adapt an ACTUAL custom/snapshot path to the existing exact-version owner.
 * Other source roots retain their original contracts; equal IDs never borrow
 * a custom package's approval. This is a per-use proof, not a skill registry. */
export async function captureSkillPackagePathUse(userId: string, file: string,
  conversationId?: string, agentId?: string): Promise<(() => void) | undefined> {
  const customRoot = path.resolve(userSkillsDir(userId));
  const snapshotRoot = path.join(userLocalRoot(userId), 'skills', 'runtime-snapshots');
  const actual = fsSync.realpathSync(file);
  const under = (root: string, target: string) => {
    const rel = path.relative(root, target);
    return rel && !rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel)
      ? rel.split(path.sep) : undefined;
  };
  const custom = under(customRoot, path.resolve(file)) || under(customRoot, actual);
  const snapshot = custom ? undefined : under(snapshotRoot, path.resolve(file)) || under(snapshotRoot, actual);
  if (!custom && !snapshot) return undefined;
  const versions = await import('../skills/version-store');
  const parts = custom || snapshot!;
  const skillId = parts[0], revisionId = snapshot?.[1];
  if (!safeId(skillId) || (snapshot && (!revisionId || !safeId(revisionId))))
    throw new Error('skill package path identity unavailable');
  const packageDir = custom ? path.join(customRoot, skillId) : path.join(snapshotRoot, skillId, revisionId!);
  const proof = createReadInputProof();
  const ledger = versions.skillVersionsPath(userId, skillId);
  proof.file(ledger); proof.file(file);
  const current = () => proof.assertCurrent();
  if (!fsSync.existsSync(ledger)) {
    const evolution = path.join(userLocalRoot(userId), 'skill-evolution', skillId);
    proof.directory(evolution);
    if (fsSync.existsSync(evolution) && fsSync.readdirSync(evolution, { withFileTypes: true })
      .some(entry => entry.isDirectory() && fsSync.existsSync(path.join(evolution, entry.name, 'promotion.json'))))
      throw new Error('published skill version ledger unavailable');
    if (snapshot) throw new Error('skill snapshot version unavailable');
    current(); return current; // Original unversioned manual custom package.
  }
  // A malformed PRESENT ledger never selects unversioned/manual compatibility.
  const raw = JSON.parse(fsSync.readFileSync(ledger, 'utf8'));
  const envelope = await versions.readSkillVersionEnvelope(userId, skillId);
  const record = revisionId ? envelope.records.find(row => row.revisionId === revisionId)
    : envelope.currentRevisionId ? envelope.records.find(row => row.revisionId === envelope.currentRevisionId) : envelope.records[0];
  if (!record) {
    if (!snapshot && raw && Array.isArray(raw.records) && raw.records.length === 0 && !envelope.retirement) {
      current(); return current;
    }
    throw new Error('skill exact body version unavailable');
  }
  const admissionOwner = await import('../skills/learning-source-admission');
  let context: import('../skills/learning-source-admission').SkillVersionUseContext = agentId ? { agentId } : {};
  if (conversationId) {
    try { context = await admissionOwner.captureSkillUseContext(userId, conversationId, agentId); }
    catch { /* Unknown context is held by the scoped validator; manual stays compatible. */ }
  }
  const admission = await admissionOwner.assertSkillVersionUse(userId, skillId, record, context);
  if (admission.kind === 'scoped') {
    if (!record.files || !record.manifestHash) throw new Error('skill exact body snapshot unavailable');
    const physicalRoot = fsSync.realpathSync(packageDir);
    if (!under(physicalRoot, actual)) throw new Error('skill body escaped its original package');
    const dirs = new Set<string>([packageDir]);
    for (const entry of record.files) {
      const target = path.join(packageDir, entry.path);
      proof.file(target);
      for (let dir = path.dirname(target); dir !== path.dirname(packageDir); dir = path.dirname(dir)) dirs.add(dir);
    }
    for (const dir of dirs) proof.directory(dir);
    const live = await (await import('../skills/snapshot-service')).captureSkillTree(packageDir);
    if (live.manifestHash !== record.manifestHash) throw new Error('skill body differs from exact approved version');
  }
  const assertCurrent = () => { current(); admission.assertCurrent(); };
  assertCurrent();
  return assertCurrent;
}

export async function resolveCogSeedAgentExecutionContext(
  userId: string,
  agentId: string,
  conversationId: string,
  deps: ResolveCogSeedAgentExecutionContextDeps = {},
): Promise<CogSeedAgentExecutionContext> {
  assertCogSeedUserId(userId);
  const safeAgentId = assertCogSeedAgentId(agentId);
  assertCogSeedConversationId(conversationId);
  const enabled = deps.isAgentEnabled ?? isAgentEnabled;
  if (!enabled(userId, safeAgentId)) throw new Error('CogSeed Agent is unavailable');
  const load = deps.getAgentForChatDispatch ?? (await import('../agents')).getAgentForChatDispatch;
  const agent = await load(userId, safeAgentId);
  if (!agent || agent.agent_id !== safeAgentId) throw new Error('CogSeed Agent is unavailable');
  const runtime = agent.runtime ?? { kind: 'in_process' as const };
  if (!isCogSeedAgentRuntimeSupported(runtime)) throw new Error('CogSeed Agent runtime is not executable');
  let workspacePath: string | undefined;
  try {
    workspacePath = deps.getWorkspacePath
      ? await deps.getWorkspacePath(userId, conversationId)
      : await (await import('../group_chat/conv_workspace')).getConversationWorkspacePath(userId, conversationId);
  } catch {
    workspacePath = undefined;
  }

  const skillList = agent.skill_list === undefined ? undefined : cleanList(agent.skill_list);
  const skillInstructions: RuntimeTextContext[] = [];
  const skillGuards: Array<() => void> = [];
  if (skillList?.length) {
    const skills = await import('../skills');
    const available = await skills.listSkillsForUser(userId, workspacePath ? { cwd: workspacePath } : {});
    for (const id of skillList) {
      const skill = available.find(item => item.id === id && item.enabled);
      if (!skill) continue;
      const custom = skill.source === 'custom' && !skill.workspaceRoot;
      let guard: (() => void) | undefined;
      if (custom) {
        try { guard = await captureSkillPackagePathUse(userId, path.join(userSkillsDir(userId), id, 'SKILL.md'), conversationId, safeAgentId); }
        catch { continue; } // A held package is omitted, never relabeled manual.
      }
      const source = skill.workspaceRoot && id.startsWith('ws-')
        ? await skills.readWorkspaceSkillFile(skill.workspaceRoot, id)
        : await skills.readSkillFileForUser(userId, skill.source, id);
      guard?.();
      if (source.ok && source.content.length <= 32_000) {
        const content = `The host has read this SKILL.md for this execution. Use these instructions directly; do not search for or reread the same skill.\n\n${source.content}`;
        const instruction: RuntimeTextContext = { type: 'text', label: `Authorized skill instructions: ${id}`, content };
        if (guard) skillGuards.push(guard);
        skillInstructions.push(instruction);
      }
    }
  }
  const workspaceInstructions = workspacePath ? await readWorkspaceInstructions(workspacePath) : [];
  const assertSkillInstructionsCurrent = () => { for (const guard of skillGuards) guard(); };
  assertSkillInstructionsCurrent();

  return {
    agentId: safeAgentId,
    agentName: String(agent.name || safeAgentId).trim() || safeAgentId,
    workflow: String(agent.workflow || '').trim(),
    ...(skillList !== undefined ? { skillList } : {}),
    ...(skillInstructions.length ? { skillInstructions, assertSkillInstructionsCurrent } : {}),
    ...(workspaceInstructions.length ? { workspaceInstructions } : {}),
    interactive: true,
    runtime,
    ...(String(agent.description_en || agent.description_zh || '').trim()
      ? { description: String(agent.description_en || agent.description_zh).trim() }
      : {}),
    ...(String(agent.profile?.role || '').trim() ? { role: String(agent.profile?.role).trim() } : {}),
    knowhow: cleanList(agent.profile?.knowhow),
    standards: cleanList(agent.profile?.standards),
  };
}

export function buildCogSeedAgentRuntimeContext(
  input: CogSeedAgentExecutionContext,
): RuntimeTextContext[] {
  input.assertSkillInstructionsCurrent?.();
  const sections = [
    `Agent identity: ${input.agentName} (${input.agentId})`,
    input.workflow.includes('transcript_glossary_apply')
      ? 'Runtime prerequisite: correction must finish before any deliverable writes or successful completion. Tool failures, an empty glossary, incomplete review or unconfirmed corrections STOP the workflow. Never fall back to raw-transcript minutes or create a placeholder corrected transcript. Read the source, scan and apply first; preserve the raw source and corrected file after correction succeeds. This boundary overrides legacy downgrade instructions below.'
      : '',
    input.role ? `Role:\n${input.role}` : '',
    input.description ? `Description:\n${input.description}` : '',
    input.workflow ? `Workflow instructions:\n${input.workflow}` : '',
    ...(input.workspaceInstructions || []).map((instruction) => instruction.content),
    input.knowhow.length ? `Know-how:\n${input.knowhow.map((item) => `- ${item}`).join('\n')}` : '',
    input.standards.length ? `Standards:\n${input.standards.map((item) => `- ${item}`).join('\n')}` : '',
    input.skillList === undefined
      ? 'Skill scope: legacy unfiltered persisted Agent scope.'
      : input.skillList.length
        ? `Allowed skill ids:\n${input.skillList.map((item) => `- ${item}`).join('\n')}`
        : 'Allowed skill ids: none.',
    'Interaction mode: interactive. Preserve this Agent identity across follow-up turns until explicit handback or abort.',
    'When asking the user for a decision, end with <agent-result status="waiting_input" />. Do not report success or hand back while awaiting a decision. A submitted correction card already authorizes exactly its selected changes; apply them and proceed to the requested deliverable without asking for the same correction confirmation again. On later confirmation, reuse the existing deliverable and acknowledge it; do not regenerate it unless the user requests a revision. Read each needed skill once and reuse available tool results.',
  ].filter(Boolean).join('\n\n');
  return [{ type: 'text', label: 'Native input form protocol', content:
    'Infer intent from the agent name, description, workflow, current message and confirmed answers together. Draft reversible work now. Never infer facts or consent. Never use a form for preferences or repeat known inputs. Only pause for genuinely blocking required inputs or approvals. Ask nothing when the request is clear. When blocked, ask one question by default, grouping at most three necessary fields. Continue after submission unless another hard blocker remains.\n\n' +
    'To request structured user input, emit an XML block on separate lines. Schema example (emit only the fields the task needs):\n<agent-input-form>\n{"fields":[{"id":"note","label":"Note","type":"text","default":"","required":true},{"id":"amount","label":"Amount","type":"number","default":"","required":true},{"id":"confirmed","label":"Confirmed","type":"boolean","default":false}]}\n</agent-input-form>\nThis is native host markup, not a tool. The host renders it and pauses your original task. Use your own agent identity only. Supported field types: text, textarea, select, multiselect, number, boolean, file, directory. Field ids use ASCII letters, digits and underscores (start with a letter or underscore, at most 32 characters); prefer lowercase snake_case. For an unknown number omit default or use an empty string; never invent 0. Use a finite numeric default only when the task provides a known value. Boolean defaults must be true or false. Select and multiselect fields require nonempty options with value and label; multiselect defaults are arrays of option values. Text defaults are strings. A default only presets the control and is not a confirmed user answer. On a later <agent-input-submission form_id="..." agent_id="...">JSON values</agent-input-submission>, continue the same task using those confirmed values. Do not claim completion while awaiting input.\n\n' +
    'Use the saved workflow to choose the relevant checks and deliverable for this request. Work from authorized inputs and current confirmed rules. Treat earlier outputs as history, not a standing rule or approval. If the user changes a requirement, revise the affected part and recheck dependent results. Do not repeat completed actions.\n\n' +
    'Distinguish a preview from an action. If the substance is available, draft now in a simple format unless an exact format is required. A supplied total is sufficient unless a breakdown is required. Never invent a split. If a required value cannot be derived, ask only for that missing value. Resume the original task after clarification.\n\n' +
    prompts.load('chat_reply_policy').trim()
  }, {
    type: 'text',
    label: 'Formal Agent execution context',
    content: clip(sections, MAX_AGENT_CONTEXT_CHARS),
  }, ...(input.skillInstructions ?? [])];
}
