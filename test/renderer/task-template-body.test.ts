import { describe, expect, it } from 'vitest';

import {
  deleteTaskUseToken, encodeTaskUseToken, findTaskUseTokens, jumpTaskUseToken,
  stripTaskUseTokens, taskBodyMessageParts, taskBodyRefs, taskTemplateBody,
} from '../../src/renderer-next/src/taskTemplateBody';

const label = (kind: 'skill' | 'agent', id: string) => `${kind}:${id}`;
const skill = { source: 'hub', kind: 'skill', id: 'skill-1' };
const agent = { source: 'hub', kind: 'agent', id: 'agent-1' };
const bound = encodeTaskUseToken({ kind: 'skill', id: 'skill-1', name: 'skill-1' }, 'Skill: skill-1');
const agentTag = encodeTaskUseToken({ kind: 'agent', id: 'agent-1', name: 'agent-1' }, 'Agent: agent-1');

describe('task template inline tags', () => {
  it('encodes tags in the visible content and strips them for stored content', () => {
    const text = `${bound} 请汇总 ${agentTag} 本周进展`;
    expect(findTaskUseTokens(text).map(token => token.ref)).toEqual([
      { kind: 'skill', id: 'skill-1', name: 'skill-1' },
      { kind: 'agent', id: 'agent-1', name: 'agent-1' },
    ]);
    expect(stripTaskUseTokens(text)).toBe('请汇总 本周进展');
    expect(text).toContain('Skill: skill-1');
  });

  it('persists only skill tags as message parts in original order', () => {
    const parts = taskBodyMessageParts(`${bound} 前 ${agentTag} 后`);
    expect(parts).toEqual([
      { type: 'use', kind: 'skill', id: 'skill-1', name: 'skill-1' },
      { type: 'text', text: ' 前 ' },
      { type: 'text', text: ' 后' },
    ]);
    expect(taskBodyMessageParts(`${agentTag} 前`)).toBeUndefined();
    expect(taskBodyMessageParts('纯文本')).toBeUndefined();
  });

  it('derives requirements only from tags still present and declared by the template', () => {
    const text = `${bound} ${agentTag} 正文`;
    expect(taskBodyRefs(text, [agent, skill])).toEqual([agent, skill]);
    expect(taskBodyRefs(stripTaskUseTokens(text), [agent, skill])).toEqual([]);
    expect(taskBodyRefs(`${bound} ${agentTag}`, [{ source: 'hub', kind: 'skill', id: 'other' }])).toEqual([]);
  });

  it('prepends every declared tag to the editor content', () => {
    const text = taskTemplateBody('请做事', [skill, agent], label);
    expect(text.endsWith('请做事')).toBe(true);
    expect(findTaskUseTokens(text).map(token => `${token.ref.kind}:${token.ref.id}`)).toEqual(['skill:skill-1', 'agent:agent-1']);
    expect(text).toContain('skill:skill-1');
  });

  it('deletes a whole tag with Backspace/Delete and jumps over it with arrows', () => {
    const text = `a${bound} 正文`;
    const token = findTaskUseTokens(text)[0];
    expect(deleteTaskUseToken(text, token.end, token.end, 'backward')).toEqual({ value: 'a正文', caret: 1 });
    expect(deleteTaskUseToken(text, token.start, token.start, 'forward')).toEqual({ value: 'a正文', caret: 1 });
    expect(deleteTaskUseToken(text, 0, text.length, 'backward')).toEqual({ value: '', caret: 0 });
    expect(jumpTaskUseToken(text, token.start + 1, 'forward')).toBe(token.end);
    expect(jumpTaskUseToken(text, token.end, 'backward')).toBe(token.start);
    expect(deleteTaskUseToken('plain', 1, 1, 'backward')).toBeNull();
  });
});
