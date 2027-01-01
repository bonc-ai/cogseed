/**
 * Conversation-proposed assistant/workspace drafts are inert. They carry only
 * the four editable text fields, stay within the normal form's limits, and can
 * be proposed at most once per reply. Nothing here may reach a creation API.
 */

import { describe, expect, it } from 'vitest';
import { creationDraftTool } from '../../../../src/main/features/group_chat/creation-draft';
import {
  chatCreationDraft, chatCreationDraftLimits, type ChatCreationDraft,
} from '../../../../src/shared/chat-creation-draft';

function proposal(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'assistant',
    name: '资料审阅',
    description: '整理调研资料',
    instructions: '按主题分类并标明出处',
    ...overrides,
  };
}

function harness() {
  const drafts: ChatCreationDraft[] = [];
  const tool = creationDraftTool(draft => { drafts.push(draft); });
  return { drafts, tool, propose: (input: Record<string, unknown>) => tool.execute(input, { state: {} }) };
}

describe('group_chat › creation draft proposal', () => {
  it('accepts a valid draft as editable data without mutating the model input', async () => {
    const { drafts, propose } = harness();
    const input = proposal({
      name: '  资料审阅  ', description: ' 整理调研资料 ', instructions: ' 按主题分类\n并标明出处 ',
    });
    const result = await propose(input);

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('No resources have been created');
    expect(drafts).toEqual([{
      kind: 'assistant', name: '资料审阅', description: '整理调研资料', instructions: '按主题分类\n并标明出处',
    }]);
    expect(Object.keys(drafts[0]).sort()).toEqual(['description', 'instructions', 'kind', 'name']);
    expect(input).toEqual(proposal({
      name: '  资料审阅  ', description: ' 整理调研资料 ', instructions: ' 按主题分类\n并标明出处 ',
    }));
  });

  it('exposes and enforces only kind, name, description and instructions', async () => {
    const { tool } = harness();
    expect(tool.name).toBe('propose_creation');
    expect(tool.inputSchema.additionalProperties).toBe(false);
    expect([...(tool.inputSchema.required as string[])].sort()).toEqual(['description', 'instructions', 'kind', 'name']);
    const properties = tool.inputSchema.properties as Record<string, unknown>;
    expect(Object.keys(properties).sort()).toEqual(['description', 'instructions', 'kind', 'name']);

    for (const extra of [
      { projectDir: '/forged/project' },
      { members: ['policy'] },
      { extra_agents: ['policy'] },
      { skill_list: ['private-skill'] },
      { extra_skills: ['private-skill'] },
      { account: 'account-b' },
      { permissions: ['shell'] },
      { runtime: { kind: 'cli', cli: 'codex' } },
      { name: { value: 'nested config' } },
      { instructions: ['按主题分类'] },
    ]) {
      const invalid = harness();
      const result = await invalid.propose(proposal(extra));
      expect(result.isError, JSON.stringify(extra)).toBe(true);
      expect(invalid.drafts).toHaveLength(0);
    }
  });

  it('does not consume the reply slot for rejected drafts and still accepts the next valid one', async () => {
    const { drafts, propose } = harness();
    expect((await propose(proposal({ projectDir: '/forged/project' }))).isError).toBe(true);
    expect((await propose(proposal({ kind: 'team' }))).isError).toBe(true);
    expect((await propose(proposal({ name: '   ' }))).isError).toBe(true);
    expect(drafts).toHaveLength(0);

    expect((await propose(proposal())).isError).toBeFalsy();
    expect(drafts).toEqual([{
      kind: 'assistant', name: '资料审阅', description: '整理调研资料', instructions: '按主题分类并标明出处',
    }]);
  });

  it('enforces the form limits, non-blank text and single-line name/description', async () => {
    const atLimit = harness();
    expect((await atLimit.propose(proposal({
      name: 'n'.repeat(chatCreationDraftLimits.name),
      description: 'd'.repeat(chatCreationDraftLimits.description),
      instructions: 'i'.repeat(chatCreationDraftLimits.instructions),
    }))).isError).toBeFalsy();
    expect(atLimit.drafts).toHaveLength(1);

    const padded = harness();
    expect((await padded.propose(proposal({
      name: `  ${'n'.repeat(chatCreationDraftLimits.name)}  `,
    }))).isError).toBeFalsy();
    expect(padded.drafts[0].name).toHaveLength(chatCreationDraftLimits.name);

    for (const input of [
      proposal({ name: 'n'.repeat(chatCreationDraftLimits.name + 1) }),
      proposal({ description: 'd'.repeat(chatCreationDraftLimits.description + 1) }),
      proposal({ instructions: 'i'.repeat(chatCreationDraftLimits.instructions + 1) }),
      proposal({ name: '   ' }),
      proposal({ description: '\t' }),
      proposal({ instructions: ' \n ' }),
      proposal({ name: '资料\n审阅' }),
      proposal({ name: '资料\r审阅' }),
      proposal({ description: '整理\n调研资料' }),
      proposal({ description: '整理\r调研资料' }),
      proposal({ name: undefined }),
      proposal({ description: undefined }),
      proposal({ instructions: undefined }),
    ]) {
      const invalid = harness();
      expect((await invalid.propose(input)).isError, JSON.stringify(input)).toBe(true);
      expect(invalid.drafts).toHaveLength(0);
    }
  });

  it('keeps the first valid draft when the tool is called twice in one reply', async () => {
    const { drafts, propose } = harness();
    const first = proposal();
    const second = proposal({ kind: 'workspace', name: '第二个草稿', description: '另一个空间', instructions: '按项目归档' });

    expect((await propose(first)).isError).toBeFalsy();
    const duplicate = await propose(second);
    expect(duplicate.isError).toBe(true);
    expect(duplicate.content).toContain('already exists');
    expect(drafts).toEqual([first]);
    expect(drafts[0].name).toBe('资料审阅');
  });

  it('isolates the one-draft rule to each reply instance', async () => {
    const firstReply = harness();
    const secondReply = harness();
    const first = proposal();
    const second = proposal({ kind: 'workspace', name: '第二个草稿', description: '另一个空间', instructions: '按项目归档' });

    expect((await firstReply.propose(first)).isError).toBeFalsy();
    expect((await secondReply.propose(second)).isError).toBeFalsy();
    expect(firstReply.drafts).toEqual([first]);
    expect(secondReply.drafts).toEqual([second]);
  });

  it('keeps the shared strict contract aligned with the form limits', () => {
    expect(chatCreationDraftLimits).toEqual({ name: 40, description: 200, instructions: 4000 });
    expect(chatCreationDraft.safeParse(proposal()).success).toBe(true);
    expect(chatCreationDraft.safeParse(proposal({ instructions: ' 按主题分类 \n 第二行 ' })).success).toBe(true);
    expect(chatCreationDraft.safeParse(proposal({ projectDir: '/forged/project' })).success).toBe(false);
    expect(chatCreationDraft.safeParse(proposal({ name: '资料\n审阅' })).success).toBe(false);
    expect(chatCreationDraft.safeParse(proposal({ description: '整理\n调研资料' })).success).toBe(false);
    expect(chatCreationDraft.safeParse(proposal({ name: 'n'.repeat(chatCreationDraftLimits.name + 1) })).success).toBe(false);
  });
});
