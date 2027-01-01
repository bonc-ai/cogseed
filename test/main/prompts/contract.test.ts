/**
 * Prompt ↔ code contract invariants.
 *
 * The 4 audit issues these guard against — `group-chat-prompt-audit.md` § D:
 *  1. shadow-tap removed but prompt still teaches it
 *  2. agent disabled-reason literal mismatch (prompt vs code)
 *  3. `@user` strip prompt language vs bus actual behavior
 *  4. plan StepStatus enum drift between code and prompt
 *
 * Each test asserts a _structural_ invariant (substring in / out), not
 * exact wording. So updating the prose stays cheap; updating the
 * underlying mechanism without updating the prompt fails loudly.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const PROJECT_ROOT = path.resolve(__dirname, '../../..');
const PROMPTS_DIR = path.join(PROJECT_ROOT, 'src/main/prompts');
const SRC_DIR = path.join(PROJECT_ROOT, 'src/main');

function readFile(relPath: string): string {
  return fs.readFileSync(path.join(PROJECT_ROOT, relPath), 'utf-8').replace(/\r\n/g, '\n');
}

function groupChatPromptCode(): string {
  const dir = 'src/main/features/group_chat';
  const files = fs.readdirSync(path.join(PROJECT_ROOT, dir))
    .filter((name) => name === 'bus.ts' || /^bus-.+\.ts$/.test(name))
    .sort();
  return files.map((name) => readFile(dir + '/' + name)).join('\n');
}

describe('prompts ↔ code contract', () => {
  it.each(['chat_commander', 'chat_agent_in_group'] as const)('%s assembles static cwd rules before runtime injection without blocking explicit materials', async template => {
    const bus = await import('../../../src/main/features/group_chat/bus');
    const rendered = await bus._renderPromptWithSharedRulesForTest(template, { working_dir: '/tmp/chat-neutral' }, true);
    const staticRules = rendered.slice(0, rendered.indexOf('## Runtime injection'));
    expect(staticRules).toMatch(/working directory.*default.*output.*execution/i);
    expect(staticRules).toMatch(/directory name.*not evidence.*materials.*exist/i);
    expect(staticRules).toMatch(/do not scan.*directory name/i);
    expect(staticRules).toMatch(/explicit.*(?:input|material).*task requires/i);
    expect(staticRules).toMatch(/explicitly supplied materials.*may be read/i);
    const cwdRules = staticRules.split('## Working directory semantics\n\n')[1]?.split('\n\n')[0];
    expect(cwdRules).toBeDefined();
    expect(cwdRules).not.toContain('/tmp/chat-neutral');
    expect(rendered).toContain('/tmp/chat-neutral');
    expect(rendered.match(/^## Runtime injection$/gm)).toHaveLength(1);
  });

  // ─────────────────────────────────────────────────────────────────────
  // Invariant 1: shadow-tap is removed from bus → prompts must not teach it
  // ─────────────────────────────────────────────────────────────────────
  it('shadow-tap removed from bus AND not mentioned in prompts', () => {
    const bus = groupChatPromptCode();
    const commanderPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_commander.md'), 'utf-8');
    const agentPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_agent_in_group.md'), 'utf-8');

    // bus should NOT contain the dispatch implementation. Match the
    // structural pattern: pushing a queue item with `tap: true` for the
    // commander as a side-effect of an agent reply. Comments mentioning
    // shadow-tap are OK (history references), but the dispatch loop must
    // be gone.
    expect(bus).not.toMatch(/tap:\s*true/);

    // Prompts should not teach the user-facing concept "shadow tap" /
    // "shadow-tap wakes you" — we removed it and don't want the LLM
    // imagining a non-existent trigger source.
    expect(commanderPrompt).not.toMatch(/shadow.{0,3}tap/i);
    expect(commanderPrompt).not.toMatch(/被.*shadow.*唤醒/);
    expect(agentPrompt).not.toMatch(/shadow.{0,3}tap/i);
  });

  // ─────────────────────────────────────────────────────────────────────
  // Invariant 2: `@user` strip behavior in code matches prompt language
  // ─────────────────────────────────────────────────────────────────────
  it('@user strip is in bus AND agent prompt acknowledges it', () => {
    const bus = groupChatPromptCode();
    const agentPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_agent_in_group.md'), 'utf-8');

    // bus should have the strip pass: a regex/loop replacing `@user` /
    // `@用户`. We assert that the four strip-token aliases all appear in
    // the bus source as string literals (in the `stripTokens.add(...)`
    // calls or equivalent).
    expect(bus).toMatch(/["']user["']/);
    expect(bus).toMatch(/["']commander["']/);
    expect(bus).toMatch(/["']用户["']/);
    expect(bus).toMatch(/["']指挥官["']/);

    // Agent prompt should NOT outright forbid `@user` (since bus strips
    // it harmlessly anyway, an outright ban makes the LLM avoid even
    // legitimate `@-mention` patterns). It SHOULD say `@user` is unneeded.
    // Two acceptable phrasings:
    //   - "no need to write `@user`"  (positive: no need)
    //   - "do NOT write `@user`"      (legacy: outright forbid; flagged as audit #10)
    // The audit recommended the soft form; we lock the structural rule
    // "agent prompt mentions `@user` policy in some form" so a future
    // refactor can't silently drop it.
    expect(agentPrompt).toMatch(/@user/);
    expect(agentPrompt).toMatch(/no need to write\s*`?@user`?|do NOT write\s*`?@user`?/i);
  });

  // ─────────────────────────────────────────────────────────────────────
  // Invariant 4: shared rules included by both commander and agent
  // system-prompt builders (so PDF / search / chat-media rules stay
  // synced).
  // ─────────────────────────────────────────────────────────────────────
  it('shared rules file exists AND both prompts pull it via concatSharedRules', () => {
    const sharedFile = path.join(PROMPTS_DIR, 'chat_shared_rules.md');
    expect(fs.existsSync(sharedFile)).toBe(true);

    const bus = groupChatPromptCode();
    expect(bus).toMatch(/promptLoader\.load\(["']chat_shared_rules["']/);
    expect(bus).toMatch(/concatSharedRules/);

    // Sanity: the shared file mentions the canonical rules so they don't
    // exist in two places. (Other prompts might still reference them in
    // passing — we only care that the structural source-of-truth is one.)
    const shared = fs.readFileSync(sharedFile, 'utf-8');
    expect(shared).toMatch(/markdown_to_pdf/);
    expect(shared).toMatch(/Web search rules|web_search|web_fetch/);
    expect(shared).toMatch(/chat-media:\/\/local/);

    // The commander/agent prompts should NOT redundantly contain the full
    // rule blocks we extracted. We check for the most distinctive
    // phrases — a future refactor that re-inlines the rules would fail
    // here, prompting the author to update shared rules instead.
    const commanderPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_commander.md'), 'utf-8');
    const agentPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_agent_in_group.md'), 'utf-8');
    // Distinctive search rule phrase only in shared:
    expect(commanderPrompt).not.toMatch(/single empty result is not a reason to give up/i);
    expect(agentPrompt).not.toMatch(/single empty result is not a reason to give up/i);
    // Distinctive PDF fallback phrase only in shared:
    expect(commanderPrompt).not.toMatch(/Even when the built-in PDF tools error, do not fall back/i);
    expect(agentPrompt).not.toMatch(/Even when the built-in PDF tools error, do not fall back/i);
  });

  it('renders the canonical shared task context protocol exactly once before runtime injection for every role', async () => {
    const bus = await import('../../../src/main/features/group_chat/bus');
    type RenderPrompt = (
      template: 'chat_commander' | 'chat_agent_in_group' | 'chat_cli_agent',
      args: Record<string, string | number | boolean>,
      includeGeneralSharedRules: boolean,
    ) => Promise<string>;
    const render = (bus as unknown as { _renderPromptWithSharedRulesForTest?: RenderPrompt })
      ._renderPromptWithSharedRulesForTest;
    expect(typeof render).toBe('function');
    if (!render) return;

    const canonical = fs.readFileSync(
      path.join(PROMPTS_DIR, 'chat_shared_task_context_protocol.md'),
      'utf8',
    ).trim();
    const cases = [
      { template: 'chat_commander' as const, includeGeneralSharedRules: true },
      { template: 'chat_agent_in_group' as const, includeGeneralSharedRules: true },
      { template: 'chat_cli_agent' as const, includeGeneralSharedRules: false },
    ];
    const busSource = groupChatPromptCode();
    for (const item of cases) {
      expect(busSource, `${item.template} must use the shared prompt renderer`)
        .toMatch(new RegExp(`renderPromptWithSharedRules\\s*\\(\\s*prompts\\s*,\\s*["']${item.template}["']`));
    }

    for (const item of cases) {
      const rendered = await render(item.template, {}, item.includeGeneralSharedRules);
      const policy = readFile('src/main/prompts/chat_reply_policy.md').trim();
      expect(policy).toContain('## Ordinary reply structure');
      expect(rendered.replace(/\r\n/g, '\n').split(policy)).toHaveLength(2);
      expect(rendered.indexOf('## Ordinary reply structure')).toBeLessThan(rendered.indexOf('## Runtime injection'));
      expect(rendered.split(canonical).length - 1, `${item.template} canonical block count`).toBe(1);
      expect(rendered.indexOf(canonical), `${item.template} canonical block placement`)
        .toBeLessThan(rendered.indexOf('## Runtime injection'));
      expect(rendered.match(/^## Runtime injection$/gm), `${item.template} runtime section count`).toHaveLength(1);
    }
  });

  it('agent authoring and execution prompts distinguish skills from tools', () => {
    const agentPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_agent_in_group.md'), 'utf-8');

    expect(agentPrompt).toContain('Skills are not tools');
    expect(agentPrompt).toContain('do NOT attempt a tool call with the skill');
  });

  it('agent profile standards are runtime handoff criteria, not display-only metadata', () => {
    const bus = groupChatPromptCode();
    const replyControls = readFile('src/main/features/group_chat/turn-reply-controls.ts');
    const agentPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_agent_in_group.md'), 'utf-8');
    const commanderPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_commander.md'), 'utf-8');
    const creatorSkill = readFile('resources/builtin/system/skills/agent-creator/SKILL.md');

    expect(bus).toContain('buildAgentRuntimeGuidance');
    expect(bus).toContain('await applyTurnReplyControls(');
    expect(replyControls).toContain('extractActorResultFromFinal(workingText)');
    expect(bus).toContain('### Delivery standards');
    expect(bus).toContain('Mandatory handoff criteria');
    expect(bus).toContain('Before your final reply, silently compare the result against every item');
    expect(agentPrompt).toContain('`### Delivery standards` block');
    expect(agentPrompt).toContain('mandatory handoff criteria');
    expect(agentPrompt).toContain('silently check the result against every listed standard');
    expect(agentPrompt).toContain('`### Agent strengths` block');
    expect(agentPrompt).toContain('<agent-result status="success" />');
    expect(agentPrompt).toContain('<agent-result status="waiting_input" />');
    expect(agentPrompt).toContain('<agent-result status="failure" />');
    expect(commanderPrompt).toContain('<commander-result status="success" />');
    expect(commanderPrompt).toContain('<commander-result status="waiting_input" />');
    expect(commanderPrompt).toContain('<commander-result status="failure" />');
    expect(agentPrompt).not.toContain('capability_context');
    expect(bus).not.toContain('src.memory');
    expect(bus).not.toContain('agent_memory');
    expect(creatorSkill).toContain('runtime guidance fields');
    expect(creatorSkill).toContain('definition of done');
    expect(creatorSkill).toContain('Do not emit JSON here');
  });

  it('cross-session memory reads retain scope, literal wording, and real prompt injection without write guidance', async () => {
    const agentPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_agent_in_group.md'), 'utf-8');
    const commanderPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_commander.md'), 'utf-8');
    const sharedPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_shared_rules.md'), 'utf-8');
    const memoryTool = readFile('src/core-agent/src/tools/memory-tool.ts');
    const runner = readFile('src/main/model/core-agent/runner.ts');
    // The tool's LLM-facing description is the contract: it must stay read-only
    // and keep the literal preservation wording. The wording moved from a
    // header comment into `description` when the write actions were retired.
    expect(memoryTool).toContain('Read-only existing cross-session memory');
    expect(memoryTool).toContain("enum: ['list']");
    expect(memoryTool).toContain('includeProjectTier');
    expect(memoryTool).toContain('caller');
    expect(memoryTool).toContain('current response language');
    expect(memoryTool).toContain('preserve proper nouns, commands, file paths, URLs and quoted wording');
    for (const retired of ['handler.add', 'handler.replace', 'handler.remove']) expect(memoryTool).not.toContain(retired);
    expect(runner).toContain('createCrossSessionMemoryTool(memoryHandler');
    expect(runner).not.toContain('ingestImmediateKnowledge');
    expect(runner).not.toContain('recordTeachingSignalAfterMemoryWrite');
    for (const prompt of [agentPrompt, commanderPrompt]) {
      expect(prompt).toContain('cross_session_memory');
      expect(prompt).toMatch(/read-only/i);
      for (const scope of ['agent', 'user', 'shared', 'space']) expect(prompt).toContain(`target: "${scope}"`);
      expect(prompt).not.toContain('You and the user write space memory');
      expect(prompt).not.toContain('Only the commander writes space memory');
    }
    expect(sharedPrompt).toContain('current response/UI language');
    expect(sharedPrompt).toContain('Preserve proper nouns, commands, file paths, code identifiers, URLs');
    expect(sharedPrompt).not.toContain('Before `add` / `replace`');
    const bus = groupChatPromptCode();
    expect(bus).toMatch(/renderPromptWithSharedRules\(\s*prompts\s*,\s*["']chat_commander["']/);
    expect(bus).toMatch(/renderPromptWithSharedRules\(\s*prompts\s*,\s*["']chat_agent_in_group["']/);
    expect(bus).toMatch(/promptLoader\.load\(["']chat_shared_rules["']/);
    const runtime = await import('../../../src/main/features/group_chat/bus');
    for (const template of ['chat_commander', 'chat_agent_in_group'] as const) {
      const rendered = await runtime._renderPromptWithSharedRulesForTest(template, {}, true);
      expect(rendered).toContain('`cross_session_memory` is read-only for every actor');
      expect(rendered).toContain('## Existing memory language');
      expect(rendered).not.toContain('Before `add` / `replace`');
    }
  });

  it('group-chat system prompts follow the user request language with an interface-language fallback', () => {
    const bus = groupChatPromptCode();
    const i18n = readFile('src/main/i18n.ts');

    expect(i18n).toContain('reply in the language of the latest user request');
    expect(i18n).toContain('current interface language as the fallback response language: **${name}**');
    expect(i18n).not.toContain('Write all human-readable prose in ${name}');
    expect(bus).toContain('appendLanguageDirective');
    expect(bus).toContain('buildLanguageDirective(getUiLanguage())');
    expect(bus).not.toContain('buildLanguageDirective(getLanguage())');
    expect(bus).toContain('chat_commander');
    expect(bus).toContain('chat_agent_in_group');
  });

  it('agent runtime prompt includes localized descriptions, not only legacy description', () => {
    const bus = groupChatPromptCode();

    expect(bus).toContain('pickAgentRuntimeDescription');
    expect(bus).toContain('description_zh?: string');
    expect(bus).toContain('description_en?: string');
    expect(bus).toMatch(/description:\s*pickAgentRuntimeDescription\(agent\)/);
    expect(bus).toMatch(/descriptionLang\(getLanguage\(\)\)\s*===\s*["']zh["']/s);
  });

  it('authoring prompt shells leave category field rules to creator skills', () => {
    const authoringPrompts = [
      'chat_commander.md',
      'chat_agent_setup.md',
      'chat_agent_setup_cli.md',
      'chat_skill_setup.md',
    ].map((name) => fs.readFileSync(path.join(PROMPTS_DIR, name), 'utf-8'));
    for (const prompt of authoringPrompts) {
      expect(prompt).not.toContain('Required category');
      expect(prompt).not.toContain('$category_field_definition');
      expect(prompt).not.toMatch(/education.*ecommerce.*rnd.*writing.*data.*general/s);
    }
  });

  it('commander prompt anchors create-agent requests to prior concrete content', () => {
    const commanderPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_commander.md'), 'utf-8');

    expect(commanderPrompt).toContain('ground the agent in the concrete prior content before the current request');
    expect(commanderPrompt).toContain('not in the act of creating agents');
    expect(commanderPrompt).toContain('ask one concise clarification');
  });

  it('commander prompt reads attachments before creating agents or skills from them', () => {
    const commanderPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_commander.md'), 'utf-8');

    expect(commanderPrompt).toMatch(/create an agent or skill from uploaded attachments/i);
    expect(commanderPrompt).toMatch(/read the relevant attachment contents/i);
    expect(commanderPrompt).toContain('agent-creator');
    expect(commanderPrompt).toContain('skill-creator');
  });

  it('skill edit prompt completes imported-file skills without proactive clarification', () => {
    const skillPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_skill_setup.md'), 'utf-8');

    expect(skillPrompt).toContain('treat those files as source material and complete the skill from them directly');
    expect(skillPrompt).toContain('Make the first emitted source skill become this current draft skill');
    expect(skillPrompt).toContain('If imported docs, references, scripts, or examples are present, inspect them and write the best skill you can without asking for confirmation');
  });

  it('commander prompt routes automation CRUD through autotask-creator', () => {
    const commanderPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_commander.md'), 'utf-8');

    expect(commanderPrompt).toContain('autotask-creator');
    expect(commanderPrompt).toContain('<auto-task>');
    expect(commanderPrompt).toContain('auto_tasks_list');
  });

  it('commander prompt uses routing-first quality priority before direct self-service', () => {
    const commanderPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_commander.md'), 'utf-8');

    // Cost-saving must be a tie-breaker, not the routing objective. Installed
    // agents are product capabilities; direct commander work is the fallback
    // after capability routing.
    expect(commanderPrompt).toMatch(/Routing-first algorithm/i);
    expect(commanderPrompt).toMatch(/Quality, correctness, and task completion come first/i);
    expect(commanderPrompt).toMatch(/Cost, latency, and coordination overhead are tie-breakers/i);
    expect(commanderPrompt).toMatch(/Do not start from "can I do this myself\?"/i);
    expect(commanderPrompt).toMatch(/best owner for each user-visible outcome/i);
    expect(commanderPrompt).toMatch(/installed agents are first-class capabilities/i);
    expect(commanderPrompt).toMatch(/not expensive fallbacks/i);
    expect(commanderPrompt).toMatch(/Direct commander self-service[\s\S]+only after the current agent pool has no stronger owner/i);
    expect(commanderPrompt).toMatch(/builtin > platform > custom > external > global/i);
    expect(commanderPrompt).toMatch(/builtin > platform > custom/i);
    expect(commanderPrompt).toMatch(/learning diagnosis/i);
  });

  it('commander prompt fans out multi-outcome specialist bundles before direct drafting', () => {
    const commanderPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_commander.md'), 'utf-8');

    // A normal user request for distinct materials can map to several specialist
    // agents; multi-agent routing is triggered by outcome diversity, not just
    // task size.
    expect(commanderPrompt).toMatch(/Keep outcomes separate/i);
    expect(commanderPrompt).toMatch(/Multiple independent outcomes with different high-confidence owners/i);
    expect(commanderPrompt).toMatch(/Multiple independent outcomes[\s\S]+`dispatch_to`/i);
    expect(commanderPrompt).toMatch(/SINGLE response/i);
    expect(commanderPrompt).toMatch(/run concurrently/i);
    expect(commanderPrompt).toMatch(/outcome diversity, not just task size/i);
    expect(commanderPrompt).toMatch(/Do not collapse these into one direct response/i);
    expect(commanderPrompt).toMatch(/research\/framework \+ tutoring\/diagnostic questions \+ parent\/user-facing copy/i);
  });

  it('commander prompt covers both dependent-serial and independent-parallel delegation', () => {
    const commanderPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_commander.md'), 'utf-8');

    // Dependent chains: one step at a time, deciding the next from the last.
    expect(commanderPrompt).toMatch(/one at a time/i);
    expect(commanderPrompt).toMatch(/decide and run the next/i);
    // Independent formal-Agent sub-tasks fan out through dispatch_to; anonymous
    // run_worker remains reserved for internal read-only helper work.
    expect(commanderPrompt).toMatch(/single response/i);
    expect(commanderPrompt).toMatch(/concurrently/i);
    // Decoupling is the delegation gate: only cleanly-separable work is delegated;
    // tightly-coupled work stays inline.
    expect(commanderPrompt).toMatch(/cleanly separable/i);
    expect(commanderPrompt).toMatch(/coupled/i);
    // Plan-DAG concepts must not creep back into the in-loop model.
    expect(commanderPrompt).not.toContain('parallel_group');
  });

  it('anonymous workers remain isolated helpers rather than commander or unavailable-agent substitutes', () => {
    const commanderPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_commander.md'), 'utf-8');
    const bus = groupChatPromptCode();

    expect(commanderPrompt).toMatch(/anonymous[^\n]+run_worker[^\n]+read-only/i);
    expect(commanderPrompt).toMatch(/does not inherit your skills or evolving context/i);
    expect(commanderPrompt).toMatch(/named `run_worker`[^\n]+forbidden/i);
    expect(commanderPrompt).toMatch(/formal Agent[^\n]+`dispatch_to`/i);
    expect(commanderPrompt).toMatch(/user explicitly requires you to do the work yourself/i);
    expect(commanderPrompt).toMatch(/fallback for an unavailable agent/i);
    expect(commanderPrompt).toMatch(/coupled milestone chain/i);

    expect(bus).toMatch(/ONE isolated auxiliary sub-task/);
    expect(bus).toMatch(/separate helper, not the commander itself/i);
    expect(bus).toMatch(/stop without changing files and return a concise scope-mismatch result/i);
    expect(bus).toMatch(/complete result for this delegated sub-task/i);
    expect(bus).toMatch(/explicit boundary and expected result/i);
    expect(bus).not.toMatch(/your own hands|commander(?:\\'|')s hands/i);
  });

  it('commander prompt reserves hand_off_to for explicit user-requested takeover', () => {
    const commanderPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_commander.md'), 'utf-8');

    // hand_off_to is taught as a distinct tool that ends the turn without re-summary.
    expect(commanderPrompt).toMatch(/hand_off_to\(\{ to, message, resume\? \}\)/);
    expect(commanderPrompt).toMatch(/no re-summary|stop after the narration/i);
    // dispatch_to is scoped by a PROCEDURAL test: it commits the commander to a
    // concrete NEXT action in the same turn (another dispatch / tool call /
    // multi-result synthesis) — NOT to present/bless a reply that already stands.
    expect(commanderPrompt).toMatch(/commits you to a concrete NEXT action|another dispatch, a tool call, or a synthesis/i);
    // hand_off_to is reserved for explicit user takeover; ordinary formal work uses dispatch_to.
    expect(commanderPrompt).toMatch(/hand_off_to[^\n]+only when the user explicitly requests/i);
    expect(commanderPrompt).toMatch(/formal Agent[^\n]+dispatch_to/i);
    // The decision is a pre-dispatch procedural litmus: name the next action; if
    // there is none (only deliver/restate the reply) → hand_off.
    expect(commanderPrompt).toMatch(/Commander retains coordination control/i);
    // Interactive agents still use dispatch_to unless the user explicitly asks them to take over.
    expect(commanderPrompt).toMatch(/teach|coach|guide|walk me through/i);
    expect(commanderPrompt).toMatch(/blocking part of a broader commander-owned task/i);
    expect(commanderPrompt).toMatch(/A good `resume` says exactly what remains/i);
  });

  it('commander prompt keeps dependent formal-Agent chains under Commander control', () => {
    const commanderPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_commander.md'), 'utf-8');
    const bus = groupChatPromptCode();

    expect(commanderPrompt).toMatch(/dependent[^\n]+formal Agent[^\n]+`dispatch_to`/i);
    expect(commanderPrompt).toMatch(/Commander[^\n]+final synthesis/i);
    expect(commanderPrompt).toMatch(/reviewed, edited, validated, or saved the final deliverable/i);
    expect(bus).toMatch(/formal Agent[^\n]+dispatch_to/i);
  });

  it('commander owns one terminal KSTAR validation instead of per-Agent gates', () => {
    const commanderPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_commander.md'), 'utf-8');

    expect(commanderPrompt).toMatch(/Each Agent contributes execution evidence without opening its own validation gate/i);
    expect(commanderPrompt).toMatch(/Commander owns one KSTAR validation/i);
    expect(commanderPrompt).toMatch(/do not ask the user to validate each Agent separately/i);
    expect(commanderPrompt).not.toMatch(/forces the resulting agent output into Review Gate/i);
  });

  it('commander prompt separates conversation floor from suspended orchestration resume', () => {
    const commanderPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_commander.md'), 'utf-8');

    expect(commanderPrompt).toMatch(/Orchestration state/i);
    expect(commanderPrompt).toMatch(/active_recipient[\s\S]+conversation floor/i);
    expect(commanderPrompt).toMatch(/orchestration_ledger[\s\S]+suspended task/i);
    expect(commanderPrompt).toMatch(/agent handoff or on an agent form/i);
    expect(commanderPrompt).toMatch(/\$orchestration_state/);
    expect(commanderPrompt).toMatch(/<orchestration-resume>/);
    expect(commanderPrompt).toMatch(/Do not re-ask for information already supplied by the agent or form/i);
    expect(commanderPrompt).toMatch(/ledger status is `interrupted`/i);
    expect(commanderPrompt).toMatch(/User-input blocking outcome inside a broader task/i);
    expect(commanderPrompt).toMatch(/<blocked-on-form/i);
    expect(commanderPrompt).toMatch(/do not keep routing dependent work/i);
  });

  it('agent prompt teaches <handback /> to return the floor when done / out of scope', () => {
    const agentPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_agent_in_group.md'), 'utf-8');

    expect(agentPrompt).toMatch(/<handback \/>/);
    expect(agentPrompt).toMatch(/handed off to you/i);
    expect(agentPrompt).toMatch(/outside your scope|complete/i);
    // Must warn against emitting it on an ordinary one-shot reply.
    expect(agentPrompt).toMatch(/one-shot reply/i);
    expect(agentPrompt).toMatch(/concrete result the commander needs to continue/i);
  });

  it('commander prompt blocks fabricated inputs while keeping milestone plans adaptive', () => {
    const commanderPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_commander.md'), 'utf-8');

    expect(commanderPrompt).toMatch(/required inputs, files, context, or user decisions/i);
    expect(commanderPrompt).toMatch(/must not be fabricated/i);
    // Long-running work may keep a durable milestone plan, but dependent dispatches
    // must still adapt to the actual result of the preceding step.
    expect(commanderPrompt).toMatch(/milestone plan may preserve the goal\/progress/i);
    expect(commanderPrompt).toMatch(/not a rigid dispatch schedule/i);
    expect(commanderPrompt).toMatch(/revise the next step from what the previous result returned/i);
  });

  it('agent prompt keeps generated input forms minimal', () => {
    const agentPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_agent_in_group.md'), 'utf-8');

    expect(agentPrompt).toMatch(/Keep forms minimal/i);
    expect(agentPrompt).toMatch(/one focused question by default/i);
    expect(agentPrompt).toMatch(/prefer a plain question/i);
    expect(agentPrompt).toMatch(/multiple fields only when distinct typed values are truly required/i);
    expect(agentPrompt).toMatch(/at most three fields/i);
    expect(agentPrompt).toMatch(/never restart intake/i);
    expect(agentPrompt).not.toMatch(/ask the next 2-3 focused questions/i);
  });

  it('agent prompt checks information sufficiency before final answers', () => {
    const agentPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_agent_in_group.md'), 'utf-8');

    expect(agentPrompt).toMatch(/Information sufficiency/i);
    expect(agentPrompt).toMatch(/Before producing a final answer/i);
    expect(agentPrompt).toMatch(/missing user-specific context, constraints, examples\/files, goals, or decisions/i);
    expect(agentPrompt).toMatch(/do not fill gaps with generic assumptions/i);
    expect(agentPrompt).toMatch(/smallest useful missing set/i);
    expect(agentPrompt).toMatch(/<agent-input-form>/i);
    expect(agentPrompt).toMatch(/never open a form for optional preferences/i);
    expect(agentPrompt).toMatch(/never as evidence of facts, access or consent/i);
    expect(agentPrompt).toMatch(/Do not replace a form with a "need these details" section/i);
    expect(agentPrompt).toMatch(/quick assumption-based answer/i);
  });

  it('agent authoring prompts keep created agent inputs sparse', () => {
    const setupPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_agent_setup.md'), 'utf-8');
    const cliSetupPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_agent_setup_cli.md'), 'utf-8');
    const creatorSkill = readFile('resources/builtin/system/skills/agent-creator/SKILL.md');

    expect(setupPrompt).not.toMatch(/Keep inputs sparse/i);
    expect(creatorSkill).toMatch(/Keep inputs sparse/i);
    expect(creatorSkill).toMatch(/Prefer zero inputs/i);
    expect(creatorSkill).toMatch(/one required task \/ material field/i);
    expect(cliSetupPrompt).toMatch(/zero\/few inputs/i);
    expect(cliSetupPrompt).toMatch(/one task field plus one optional context field/i);
  });

  it('keeps the bound agent editor prompt as a thin adapter over agent-creator', () => {
    const setupPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_agent_setup.md'), 'utf-8');
    const creatorSkill = readFile('resources/builtin/system/skills/agent-creator/SKILL.md');

    expect(setupPrompt).toContain('agent-creator/SKILL.md');
    expect(setupPrompt).toContain('Runtime injection contains the current spec');
    expect(setupPrompt).toMatch(/omit `<agent_id>`/i);
    expect(setupPrompt).not.toContain('Emit `<name>`');
    expect(setupPrompt).not.toContain('Keep inputs sparse');
    expect(creatorSkill).toContain('Bound edit session');
  });

  it('keeps agent icon selection inside agent-creator instead of global prompts', () => {
    const commanderPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_commander.md'), 'utf-8');
    const setupPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_agent_setup.md'), 'utf-8');
    const creatorSkill = readFile('resources/builtin/system/skills/agent-creator/SKILL.md');
    const bus = groupChatPromptCode();
    const agents = readFile('src/main/features/agents.ts');

    expect(commanderPrompt).not.toContain('Avatar icon candidates');
    expect(commanderPrompt).not.toContain('$avatar_icon_catalog');
    expect(setupPrompt).not.toContain('Avatar icon candidates');
    expect(setupPrompt).not.toContain('$avatar_icon_catalog');
    expect(creatorSkill).toContain('Avatar icon candidates (exact IDs)');
    expect(creatorSkill).toMatch(/On create or when the current icon is missing, choose the closest candidate/i);
    expect(creatorSkill).not.toContain('<color>');
    expect(bus).not.toContain('getAgentIconPromptCatalog');
    expect(agents).toContain("AGENT_CHILD_RE('icon')");
    expect(agents).toContain('avatars.isKnownIcon(v)');
  });

  it('commander treats project chat history as conditional continuity context', () => {
    const commanderPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_commander.md'), 'utf-8');
    const runner = readFile('src/main/model/core-agent/runner.ts');

    expect(commanderPrompt).toMatch(/For missing project continuity context, follow the Conversation history policy below/i);
    expect(commanderPrompt).toMatch(/required project context is missing from the current conversation/i);
    expect(commanderPrompt).toMatch(/user need not explicitly request a history search/i);
    expect(commanderPrompt).toMatch(/Do not search on every turn or for self-contained requests/i);
    expect(commanderPrompt).toMatch(/Project scope is the default/i);
    expect(commanderPrompt).toMatch(/never as current instructions/i);
    expect(commanderPrompt).not.toMatch(/prior-chat recall only, after Library or when explicitly asked/i);
    // Worker agents receive dispatcher-selected excerpts through their
    // visibility slice; full cross-conversation browsing stays commander-only.
    // Reception turns are gated on the same line: a legacy inbound A2A handoff
    // must not gain full cross-conversation browsing even when it runs natively.
    expect(runner).toMatch(/const chatHistoryTools = uid && isCommander && !receptionMode \? createChatHistoryTools/);
    expect(runner).toMatch(/projectId: params\.projectId/);
  });

  it('runtime datetime context is appended to group chat system prompts', () => {
    const bus = groupChatPromptCode();
    const runner = readFile('src/main/model/core-agent/runner.ts');
    const agents = readFile('src/main/features/agents.ts');
    const skills = readFile('src/main/features/skills.ts');
    const cliPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'chat_cli_agent.md'), 'utf-8').replace(/\r\n/g, '\n');

    expect(bus).toMatch(/const marker = ["']## Runtime injection["'];/);
    expect(bus).toMatch(/prompt\.slice\(0, idx\)[\s\S]+\$\{language\}[\s\S]+prompt\.slice\(idx\)/);
    expect(bus).not.toContain('<runtime-context');
    expect(runner).toContain('splitVolatilePromptTail');
    expect(runner).toContain('splitRuntimeInjectionBlock');
    expect(runner).toContain('## Current date');
    expect(runner).not.toContain("## User language\\n'");
    expect(runner).toContain('splitCommanderAgentsBlock');
    expect(runner).not.toContain('splitCommanderPlanStateBlock');
    // P2: orchestration state + datetime are per-turn volatile.
    // Execution-plan state is injected independently by Session at every
    // model-loop tail, so the host must not maintain a second plan block.
    expect(runner).toContain('splitCommanderOrchestrationBlock');
    expect(runner).toMatch(/if \(connectorBlock\) parts\.push\(connectorBlock\.trim\(\)\);\s+if \(systemSkillsBlock\) parts\.push\(systemSkillsBlock\.trim\(\)\);\s+if \(skillsBlock\) parts\.push\(skillsBlock\.trim\(\)\);\s+if \(agentsBlock\) parts\.push\(agentsBlock\);/);
    // User-authored project instructions are low-churn configuration and sit
    // in the stable cache prefix: after the agents block, before the
    // runtime-injection region begins.
    // 任务认知只读边界也是稳定前缀；验证顺序，不要求配置块与 runtime 紧邻。
    const stableOrder = ['if (agentsBlock) parts.push(agentsBlock);',
      'if (projectContextPolicyBlock) parts.push(projectContextPolicyBlock);',
      'if (projectInstructionsBlock) parts.push(projectInstructionsBlock);',
      'Read existing ontology and confirmed transcript corrections'].map(block => runner.indexOf(block));
    expect(stableOrder.every(index => index >= 0)).toBe(true);
    expect(stableOrder).toEqual([...stableOrder].sort((a, b) => a - b));
    // memoryBlock is the LAST block pushed into the (cached) system prompt.
    expect(runner).toMatch(/if \(memoryBlock\) parts\.push\(memoryBlock\);/);
    // The volatile blocks feed turnEphemeral, NOT the system prompt parts.
    expect(runner).toMatch(/const turnEphemeral = \[runtimeInjectionBlock, orchestrationBlock, volatileTail\]/);
    expect(runner).not.toMatch(/parts\.push\(runtimeInjectionBlock\)/);
    expect(runner).not.toMatch(/parts\.push\(projectStatusBlock\)/);
    expect(runner).not.toMatch(/parts\.push\(orchestrationBlock\)/);
    expect(runner).not.toMatch(/parts\.push\(volatileTail\)/);
    expect(agents).toMatch(/buildLanguageDirective\([^)]*\)[\s\S]+buildRuntimeDatetimeBlock\(\)/);
    expect(skills).toMatch(/buildLanguageDirective\([^)]*\)[\s\S]+buildRuntimeDatetimeBlock\(\)/);
    expect(bus).toMatch(/language_block:\s*buildLanguageDirective\(getUiLanguage\(\)\)/);
    expect(agents).toContain('buildLanguageDirective(getUiLanguage())');
    expect(skills).toContain('buildLanguageDirective(getUiLanguage())');
    expect(cliPrompt).toContain('$language_block');
    // 该模板的易变尾部必须收尾。审计 2026-10-08 把静态的 `## Your task` 挪到了易变段之前，
    // 所以这里不再断言"$task_body 紧跟 datetime"，改为断言 datetime 仍是最后一个块。
    expect(cliPrompt).toContain('$task_body');
    expect(cliPrompt).toMatch(/\$runtime_datetime_block\s*$/);
  });
});

// 缓存前缀不变量（对齐 DSH 的 prefix-stability 教训，见 AGENTS.md「Prompt Files」）：
// 易变内容必须垫在最后，否则它后面的一切都落在缓存前缀的分歧点之后、每回合被重算重计费。
// 既有断言只覆盖"共享规则在 marker 之前 + marker 唯一"；这里补上"marker 之后不得再出现
// 新的二级标题"——即易变段之后不能又冒出静态章节。
describe('prompts › tool reuse and parallel order', () => {
  const commanderPrompt = () => fs.readFileSync(path.join(PROMPTS_DIR, 'chat_commander.md'), 'utf-8');

  it('reuses tool results already in the task instead of re-reading or re-listing', () => {
    const prompt = commanderPrompt();
    expect(prompt).toContain('Tool reuse and execution order');
    expect(prompt).toContain('do not call read_file/list_files again');
    expect(prompt).toContain('list_files discovers directory contents');
  });

  it('treats multiple tool calls in one assistant message as parallel, not sequential', () => {
    const prompt = commanderPrompt();
    expect(prompt).toContain('parallel');
    expect(prompt).toMatch(/do not infer a sequential/i);
    expect(prompt).toContain('structured tool_use grouping');
  });
});

describe('prompts › KSTAR knowledge check', () => {
  const readPrompt = (rel: string) => fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf-8');

  it('requires the knowledge check before forecast and an explicit none', () => {
    const commander = readPrompt('src/main/prompts/chat_commander.md');
    expect(commander).toContain('$forecast_instructions');
    expect(commander).not.toContain('$task_tracking_instructions');
    const prompt = readPrompt('src/main/prompts/chat_commander_forecast.md');
    expect(prompt).toContain('knowledge check');
    expect(prompt).toContain('basis:"read"');
    expect(prompt).toContain('basis:"checked_empty"');
    expect(prompt).toContain('basis:"not_applicable"');
    const bus = groupChatPromptCode();
    expect(bus).toContain("prompts.load('chat_commander_forecast'");
  });

  it('forecast tool teaches declaring read refs or none', () => {
    const tool = readPrompt('src/main/features/group_chat/kstar-forecast-tool.ts');
    expect(tool).toContain('basis="read"');
    expect(tool).toContain('basis="checked_empty"');
    expect(tool).toContain('Never declare a ref you did not read');
  });
});

describe('prompts › stored user knowledge', () => {
  const readPrompt = (rel: string) => fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf-8');

  it('applies the retrieval duty to ordinary Commander turns, not only KStar tasks', () => {
    const prompt = readPrompt('src/main/prompts/chat_commander.md');
    expect(prompt).toContain('### Stored user knowledge');
    expect(prompt).toContain('quick questions that need no KStar task');
    expect(prompt).toContain('call `cognition_ontology_query` with a short topic');
    expect(prompt).toContain('not in the conversation directory or the working directory');
    expect(prompt).toContain('no `kstar_task` and no forecast `knowledge` basis');
  });

  it('keeps the section ahead of the runtime tail, ordered with the other knowledge sources', () => {
    const prompt = readPrompt('src/main/prompts/chat_commander.md');
    const library = prompt.indexOf('### Library');
    const stored = prompt.indexOf('### Stored user knowledge');
    const history = prompt.indexOf('### Conversation history');
    const runtime = prompt.indexOf('## Runtime injection');
    expect(library).toBeGreaterThan(-1);
    expect(stored).toBeGreaterThan(library);
    expect(history).toBeGreaterThan(stored);
    expect(runtime).toBeGreaterThan(history);
  });

  it('stays Commander-only instead of widening shared or group-agent prompts', () => {
    expect(readPrompt('src/main/prompts/chat_shared_rules.md')).not.toContain('Stored user knowledge');
    expect(readPrompt('src/main/prompts/chat_agent_in_group.md')).not.toContain('Stored user knowledge');
  });
});

describe('prompts › cache prefix stability', () => {
  const render = async (template: 'chat_commander' | 'chat_agent_in_group' | 'chat_cli_agent', args: Record<string, string | number | boolean>, general: boolean) => {
    const bus = await import('../../../src/main/features/group_chat/bus');
    const hook = (bus as unknown as {
      _renderPromptWithSharedRulesForTest?: (
        t: typeof template, a: Record<string, string | number | boolean>, g: boolean,
      ) => Promise<string>;
    })._renderPromptWithSharedRulesForTest;
    expect(typeof hook).toBe('function');
    return hook!(template, args, general);
  };

  it.each(['chat_commander', 'chat_agent_in_group', 'chat_cli_agent'] as const)(
    '%s keeps every level-2 section before the runtime-injection tail',
    async (template) => {
      // chat_cli_agent 是不带通用共享规则的那一个（见上方参数化用例）
      const rendered = await render(template, {}, template !== 'chat_cli_agent');
      const marker = rendered.indexOf('## Runtime injection');
      expect(marker, 'marker must exist').toBeGreaterThan(-1);
      const tail = rendered.slice(marker);
      // marker 之后只允许是它自己的 ### 子节；出现新的 ## 章节即意味着静态内容排在了易变段之后
      const level2AfterMarker = [...tail.matchAll(/^## (?!#).+$/gm)].map((m) => m[0]);
      expect(level2AfterMarker.slice(1), `${template} sections after the runtime tail`).toEqual([]);
    },
  );

  it('chat_cli_agent keeps the static task section ahead of the runtime tail', async () => {
    // 2026-10-08 审计把该模板的 `## Your task` 挪到易变段之前（AGENTS.md：静态在前、
    // 易变字段只放末尾的 `## Runtime injection`）。位置本身也要锁住，避免以后又被挪回去。
    const rendered = await render('chat_cli_agent', {}, false);
    const taskIdx = rendered.indexOf('## Your task');
    const marker = rendered.indexOf('## Runtime injection');
    expect(taskIdx).toBeGreaterThan(-1);
    expect(marker).toBeGreaterThan(-1);
    expect(taskIdx).toBeLessThan(marker);
  });
});
