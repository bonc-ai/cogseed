import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';

function load(file: string, names: string[]) {
  const source = readFileSync(resolve(__dirname, '../../src/renderer/modules', file), 'utf8');
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  return names.map(name => parsed.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name)!.getText(parsed)).join('\n');
}
function harness() {
  const order: string[] = [];
  const context: any = { currentCid: 'original', DRAFT_CID: 'main_chat',
    ensureModelConfigured: () => true, setView: vi.fn(() => order.push('ordinary-navigation')),
    uiAlert: vi.fn(), t: (key: string) => key,
    _closeReferenceTargetPicker: vi.fn(), _exitMessageSelection: vi.fn(),
    _addQuote: vi.fn(() => order.push('quote')), _renderQuotePreview: vi.fn(),
    document: { getElementById: () => ({ focus() {} }) },
  };
  const attach = vi.fn(async (_channel: string, _payload: unknown, _cid: string, callback?: () => void) => { order.push('attach'); callback?.(); });
  context.window = { COMMANDER_DRAFT_CID: 'main_chat', attachKbFileToDraft: attach,
    getPersonalBotShellContext: () => ({ selected: { agent_id: 'owner', enabled: true } }),
    getPersonalBotConversationBinding: () => ({ agentId: 'owner', spaceId: 'finance' }),
    getNewChatSpaceId: () => null,
    openPersonalBotMainThread: vi.fn(() => { order.push('open'); return true; }),
    prepareTaskConversation: vi.fn(() => { order.push('prepare'); return true; }),
  };
  vm.createContext(context);
  vm.runInContext(load('contexts.js', ['askCommanderAboutCtxFile']), context);
  vm.runInContext(load('conversation.js', ['_referenceNewTaskDraftCid', '_stageReferencesForNewTask']), context);
  return { context, order, attach };
}
it('prepares the selected assistant and space before attaching a library file to its draft', async () => {
  const h = harness(); await h.context.askCommanderAboutCtxFile('report.txt');
  expect(h.context.window.openPersonalBotMainThread).toHaveBeenCalledWith({ agent_id: 'owner', enabled: true }, 'finance');
  expect(h.context.window.prepareTaskConversation).not.toHaveBeenCalled();
  expect(h.order).toEqual(['open', 'attach']);
  expect(h.attach).toHaveBeenCalledWith('contexts.attachToDraft', { relPath: 'report.txt' }, 'main_chat', undefined);
});
it('does not attach or fall back when the responsible assistant cannot prepare', async () => {
  const h = harness(); h.context.window.openPersonalBotMainThread.mockReturnValue(false);
  await h.context.askCommanderAboutCtxFile('report.txt');
  expect(h.attach).not.toHaveBeenCalled(); expect(h.context.setView).not.toHaveBeenCalled();
  expect(h.context.uiAlert).toHaveBeenCalled();
});
it('stages selected references after preparing the original conversation owner', () => {
  const h = harness(); const quote = { text: 'selected source' };
  h.context._stageReferencesForNewTask([quote]);
  expect(h.context.window.prepareTaskConversation).toHaveBeenCalledWith('owner', 'finance');
  expect(h.order).toEqual(['prepare', 'quote']);
  expect(h.context._addQuote).toHaveBeenCalledWith('main_chat', quote);
});
it('keeps the ordinary attachment entry when no assistant is selected', async () => {
  const h = harness(); h.context.window.getPersonalBotShellContext = () => ({ selected: null });
  h.context.window.getPersonalBotConversationBinding = () => null;
  await h.context.askCommanderAboutCtxFile('report.txt');
  expect(h.order).toEqual(['attach', 'ordinary-navigation']);
});

it('uses retained resource context after leaving a conversation instead of an unrelated draft space', async () => {
  const h = harness(); h.context.currentCid = null;
  h.context.window.getNewChatSpaceId = () => 'unrelated-draft';
  h.context.window.getPersonalBotResourceContext = () => ({ agentId: 'owner', spaceId: 'actual-space' });
  await h.context.askCommanderAboutCtxFile('report.txt');
  expect(h.context.window.openPersonalBotMainThread).toHaveBeenCalledWith(expect.objectContaining({ agent_id: 'owner' }), 'actual-space');
  expect(h.attach).toHaveBeenCalledOnce();
});

it('keeps a Commander resource scoped when no custom assistant is selected', async () => {
  const h = harness();
  h.context.window.getPersonalBotShellContext = () => ({});
  h.context.window.getPersonalBotResourceContext = () => ({ agentId: 'commander', spaceId: 'legacy' });
  await h.context.askCommanderAboutCtxFile('report.txt');
  expect(h.context.window.prepareTaskConversation).toHaveBeenCalledWith('commander', 'legacy');
  expect(h.context.window.openPersonalBotMainThread).not.toHaveBeenCalled();
  expect(h.order).toEqual(['prepare', 'attach']);
});

it('never inherits another assistant’s space or opens a disabled assistant', async () => {
  const h = harness();
  h.context.window.getPersonalBotConversationBinding = () => ({ agentId: 'other', spaceId: 'private' });
  h.context.window.getPersonalBotResourceContext = () => ({ agentId: 'other', spaceId: 'unrelated' });
  await h.context.askCommanderAboutCtxFile('report.txt');
  expect(h.context.window.openPersonalBotMainThread).toHaveBeenCalledWith(expect.objectContaining({ agent_id: 'owner' }), null);
  h.context.window.getPersonalBotShellContext = () => ({ selected: { agent_id: 'owner', enabled: false } });
  await h.context.askCommanderAboutCtxFile('blocked.txt');
  expect(h.context.window.openPersonalBotMainThread).toHaveBeenCalledOnce();
  expect(h.attach).toHaveBeenCalledOnce();
  expect(h.context.uiAlert).toHaveBeenCalledOnce();
});
