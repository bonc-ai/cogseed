import { describe, expect, it } from 'vitest';
import { parsePersonalCollaborationIntent as parse, parsePendingInviteFollowUp as follow }
  from '../../../../src/main/features/group_chat/personal-collaboration-intent';

describe('personal one-off collaboration instructions', () => {
  it.each([
    ['让助手2回答我的问题', '助手2', '2'], ['ask Lin to answer my question', 'Lin', 'Lin'],
    ['你让助手2给我回答', '助手2', '2'], ['让助手2回答', '助手2', '2'],
    ['请「2」回复一下', '2', '2'], ['叫2来回答这个问题', '2', '2'],
    ['请让助理：小林回答。', '助理：小林', '小林'], ['让助手「小林」回答', '助手「小林」', '小林'],
    ['ask assistant 2 to answer', 'assistant 2', '2'], ['let 2 reply', '2', '2'],
    ['Please ask Assistant: Writing Helper to reply!', 'Assistant: Writing Helper', 'Writing Helper'],
    ['请 让助手2回答', '助手2', '2'], ['请 你 帮我 让助手2回答', '助手2', '2'],
    ['ask Writing  Helper to reply', 'Writing Helper', 'Writing Helper'],
    ['  让“林 林”回答  ', '林 林', '林 林'],
  ])('keeps exact identity first in %s', (input, rawTarget, name) => {
    expect(parse(input)).toEqual({ rawTarget, lookupKeys: [...new Set([rawTarget, name])] });
  });

  it.each([
    '请直接回答', '请帮我回答', '请别再让助手2回答', '请假设让助手2回答', '请马上回答', '请再回答',
    '请假装让助手2回答', 'ask what I should reply', 'ask how to reply', 'ask who should answer',
    'let us reply', 'ask for a reply', 'let me know your answer', 'let we reply', 'ask Lin if we should reply',
    '别让助手2给我回答', '不要让助手2回答', '不用让助手2回答', '不要叫2来回答', '请不要让2回答',
    "don't ask assistant 2 to answer", 'do not let 2 reply', 'ask 2 not to answer',
    '“让助手2回答”', '"ask assistant 2 to answer"', '「让助手2回答」', '比如让助手2回答',
    '例如：让助手2回答', '举个例子 让2回答', '如果用户说让2回答', '测试一下让2回答', 'example: let 2 reply',
    '让助手2回答\n再问', '让助手2回答\n', ' '.repeat(181) + '让助手2回答', '助手2是干什么的',
    '本地协作名单都有什么', '让助手回答', '让@2回答', '接下来让助手2接管对话', '请让助手2回答吗？',
    '他的名字叫2', '2', '好', '叫「2」', '确认', '让他回答', '请解释“让助手2回答”',
    '请勿叫助手2回答', '请别让助手2回答', '请解释如何让助手2回答', '请问助手2能不能回答',
    '让助手2别回答', '请测试一下让助手2回答', "'let 2 reply'", '请帮我分析让2回答',
    '请你帮我说明让助手2回答', '请你解释叫2回复', '请 讨论是否应该让助手2回答',
  ])('rejects %s', input => expect(parse(input)).toBeUndefined());

  it.each(['他叫2', '她叫2', '它叫2', 'his name is 2', 'her name is 2', '他的名字叫2', '她的名字叫2', '名字叫2', '叫「2」', '就是2', 'its name is 2', 'named 2'])(
    'recognizes clarification %s only as a follow-up', input => {
      expect(follow(input)).toEqual({ kind: 'clarify', target: { rawTarget: '2', lookupKeys: ['2'] } });
      expect(parse(input)).toBeUndefined();
    });
  it.each(['是', '是的', '好', '好的', '确认', '邀请', '邀请它', '可以', '行', 'yes', 'confirm', 'OK!'])(
    'recognizes consent %s', input => expect(follow(input)).toEqual({ kind: 'confirm' }));
  it.each(['取消', '不用了', '算了', '不要', '否', 'cancel', 'no'])(
    'recognizes cancellation %s', input => expect(follow(input)).toEqual({ kind: 'cancel' }));
  it('does not interpret an arbitrary number, quote or sentence as consent', () => {
    expect(follow('2')).toBeUndefined();
    expect(follow('2', true)).toEqual({ kind: 'select', value: '2' });
    expect(follow('Lin', true)).toEqual({ kind: 'select', value: 'Lin' });
    expect(follow('“2”', true)).toBeUndefined();
    for (const text of ['确认一下结果', '“是”', '例如 yes', '确认\n取消']) expect(follow(text)).toBeUndefined();
  });
});
