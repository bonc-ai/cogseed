import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { expect, it, vi } from 'vitest';

it('renders enriched legacy titles with path tooltips and keeps actions bound to the batch id', async () => {
  const root = path.resolve(__dirname, '../..');
  const batch = { id: 'legacy-batch', kind: 'conversation', created_at_ms: 1,
    items: [{ path: 'cloud/chats/old.jsonl' }], paths_preview: ['cloud/chats/old.jsonl'],
    display_items: [{ category: 'conversation', title: 'Saved <conversation>' }] };
  let html = '';
  const controls: any[] = [];
  const body = {
    get innerHTML() { return html; },
    set innerHTML(value: string) {
      html = value;
      controls.length = 0;
      for (const [, action, id] of value.matchAll(/data-recycle-action="([^"]+)" data-recycle-id="([^"]+)"/g)) {
        const control: any = { dataset: { recycleAction: action, recycleId: id },
          addEventListener(_event: string, handler: () => Promise<void>) { this.click = handler; } };
        controls.push(control);
      }
    },
    querySelectorAll: () => controls,
  };
  const invoke = vi.fn(async (channel: string) => channel === 'recycle.list'
    ? { batches: [batch] } : { ok: true, restored: 1, deleted: true });
  const confirm = vi.fn(async () => false);
  const context: any = {
    document: { getElementById: (id: string) => id === 'settings-recycle-body' ? body : null },
    window: { addEventListener() {}, cogseed: { invoke } },
    createLogger: () => ({}), uiConfirmDanger: confirm,
    escapeHtml: (value: unknown) => String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!),
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(root, 'src/renderer/modules/ui-button.js'), 'utf8'), context);
  context.uiButton = context.window.uiButton;
  vm.runInContext(fs.readFileSync(path.join(root, 'src/renderer/modules/settings.js'), 'utf8'), context);
  await context._settingsRefreshRecycle();
  context._settingsRenderRecycle();
  expect(html).toContain('title="cloud/chats/old.jsonl"');
  expect(html).toContain('会话 · Saved &lt;conversation&gt;');
  await controls.find((c) => c.dataset.recycleAction === 'restore').click();
  expect(invoke).toHaveBeenCalledWith('recycle.restore', { id: 'legacy-batch' });
  await controls.find((c) => c.dataset.recycleAction === 'delete').click();
  expect(invoke).not.toHaveBeenCalledWith('recycle.delete', expect.anything());
  confirm.mockResolvedValue(true);
  await controls.find((c) => c.dataset.recycleAction === 'delete').click();
  expect(invoke).toHaveBeenCalledWith('recycle.delete', { id: 'legacy-batch' });
});
