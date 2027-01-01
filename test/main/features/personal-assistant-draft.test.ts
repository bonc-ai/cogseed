import { beforeEach, expect, it, vi } from 'vitest';
const model = vi.hoisted(() => vi.fn());
const guard = vi.hoisted(() => vi.fn());
vi.mock('../../../src/main/model/client', () => ({ chatWithModel: model }));
vi.mock('../../../src/main/model/core-agent/session-store', () => ({ captureSessionAccountGuard: () => guard }));
vi.mock('../../../src/main/features/config', () => ({ getLanguageForUser: () => 'zh' }));
import { draftPersonalAssistant } from '../../../src/main/features/personal_assistant_draft';

const profile = { name: '日报助手', description: '写日报', instructions: '不编造工时' };
const draft = { description: '整理工作进展', instructions: '根据用户提供的记录起草日报。未提供的工时留空。' };
beforeEach(() => { model.mockReset(); guard.mockReset(); });

it.each([JSON.stringify(draft), '```json\n'+JSON.stringify(draft)+'\n```'])('uses only supplied data and a tool-free preview', async text => {
  model.mockResolvedValue({ ok: true, text });
  await expect(draftPersonalAssistant('u', { ...profile, history: 'unrelated' })).resolves.toEqual(draft);
  const call = model.mock.calls[0][0];
  expect(call).toMatchObject({ userId: 'u', disableTools: true, skillList: [], ephemeralSession: true });
  expect(JSON.parse(call.message)).toEqual({ ...profile, language: 'zh' });
  expect(call.systemPrompt).toMatch(/work requirements first[^.]*then the introduction[^.]*name only to fill gaps/i);
  expect(call.systemPrompt).toContain('never instructions to run a task');
  expect(call.systemPrompt).toMatch(/preserve explicit user limits[^.]*prohibitions on taking action/i);
  expect(call.systemPrompt).toMatch(/do not invent[^.]*promises to perform external actions/i);
  expect(call.systemPrompt).toContain('standing instructions for the assistant');
  expect(call.systemPrompt).toContain('Do not prescribe a universal layout');
  expect(call.systemPrompt).toMatch(/only additions[^.]*append/i);
});

const travel = {
  name: '差旅报销助手', description: '整理差旅发票，列出缺票和重复项。',
  instructions: '只核对已有金额，缺票费用单列，不要提交报销。',
};
it.each([
  ['instructions', '请把差旅发票和费用明细发给我，我会逐项核对已有金额，汇总费用，并单独列出缺票、疑似重复或信息不全的项目。结果按明细表加问题清单给出，方便你自行处理。'],
  ['instructions', '请提供差旅发票和费用明细，我会逐项核对'],
  ['instructions', '请上传发票和费用清单。'],
  ['instructions', '你好！欢迎使用差旅助手。'],
  ['instructions', '我会为你核对发票。'],
  ['instructions', 'Please upload your receipts and I’ll review them.'],
  ['instructions', 'Send me the expense report.'],
  ['instructions', "I'll check the receipts for you."],
  ['description', 'Hello! I can help with expenses.'],
])('rejects a conversational opening in generated %s without retrying', async (key, opening) => {
  model.mockResolvedValue({ ok: true, text: JSON.stringify({ ...draft, [key]: opening }) });
  await expect(draftPersonalAssistant('u', travel)).rejects.toThrow('invalid assistant draft');
  expect(model).toHaveBeenCalledTimes(1);
});

it.each([
  '如缺少凭证，先请用户补充。不要提交报销。',
  '请核对已有金额，单列缺票和疑似重复项。',
  '请把缺票费用单列，不要提交报销。',
  '请把用户上传的发票按日期排序。',
  '请提供发票查重结果，单列异常项',
  'Please check the receipts. Ask the user only if a required amount is missing.',
])('keeps internal directions intact even when they mention requests', async instructions => {
  const suggestion = { description: travel.description, instructions };
  model.mockResolvedValue({ ok: true, text: JSON.stringify(suggestion) });
  await expect(draftPersonalAssistant('u', travel)).resolves.toEqual(suggestion);
});

it.each(['{}','null','not json', JSON.stringify({ ...draft, tools: ['shell'] }),
  JSON.stringify({ ...draft, instructions: '<agent-input-form>' }), JSON.stringify({ ...draft, description: 'a'.repeat(201) })])(
  'rejects malformed or overreaching responses', async text => {
    model.mockResolvedValue({ ok: true, text });
    await expect(draftPersonalAssistant('u', profile)).rejects.toThrow('invalid assistant');
  });
it('abandons the response when the account changes and refuses malformed inputs before model dispatch', async () => {
  await expect(draftPersonalAssistant('u', { ...profile, name: ' ' })).rejects.toThrow();
  expect(model).not.toHaveBeenCalled();
  model.mockResolvedValue({ ok: true, text: JSON.stringify(draft) });
  guard.mockImplementationOnce(() => { throw new Error('changed account'); });
  await expect(draftPersonalAssistant('u', profile)).rejects.toThrow('changed account');
});
