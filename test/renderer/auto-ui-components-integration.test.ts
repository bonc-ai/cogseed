import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const root = path.resolve(__dirname, '../..');
const read = (relativePath: string) => fs.readFileSync(path.join(root, relativePath), 'utf8');

describe('automation page shared-component integration', () => {
  const html = read('src/renderer/index.html');
  const auto = read('src/renderer/modules/auto.js');
  const modal = read('src/renderer/modules/ui-modal.js');
  const css = read('src/renderer/ui-components.css');
  const rendererCss = read('src/renderer/style.css');
  const zh = JSON.parse(read('src/renderer/locales/zh.json'));
  const en = JSON.parse(read('src/renderer/locales/en.json'));

  it('renders the real page header through the shared single-row contract', () => {
    const renderPageHeader = auto.slice(
      auto.indexOf('function _autoRenderPageHeader'),
      auto.indexOf('function _autoRenderPageState'),
    );
    expect(html).toContain('id="auto-page-header"');
    expect(html).not.toContain('class="auto-title-text"');
    expect(renderPageHeader).toContain('uiPageHeader({');
    expect(renderPageHeader).toContain("'data-auto-page-action': 'create'");
    expect(renderPageHeader).toContain("title: t('auto.title')");
    expect(renderPageHeader).not.toContain('role:');
    expect(renderPageHeader).not.toContain('size:');
  });

  it('keeps loading, failure, empty, and list as explicit page states', () => {
    expect(html).toContain('id="auto-page-state"');
    expect(auto).toContain("_autoRenderPageState('loading')");
    expect(auto).toContain("_autoRenderPageState('error')");
    expect(auto).toContain("_autoRenderPageState('empty')");
    expect(auto).toContain("_autoRenderPageState('list')");
    expect(auto).toContain('uiEmptyState({');
    expect(auto).toContain("'data-auto-page-action': 'retry'");
  });

  it('hydrates the existing business form with the shared modal runtime', () => {
    expect(html).toContain('ui-modal ui-modal--lg auto-task-dialog');
    expect(html).toContain('id="auto-dialog-close-slot"');
    expect(html).toContain('id="auto-dialog-error"');
    expect(auto).toContain('uiModalController({');
    expect(auto).toContain("initialFocus: '#auto-task-input'");
    expect(auto).toContain('_autoSetSubmitBusy(true)');
    expect(auto).toContain('_autoSetFormError(');
    expect(html).toContain('id="auto-hour-label"');
    expect(html).toContain('id="auto-minute-label"');
    expect(auto).toContain("`${api.el.id}-selected-value`");
    expect(modal).toContain('function uiModalController(options)');
    expect(modal).toContain('closeTopPopover()');
    expect(modal).toContain('previousFocus.focus()');
  });

  it('uses shared visual tokens and localized state copy', () => {
    expect(css).toContain('.auto-page-state--loading');
    expect(css).toContain('.auto-dialog-error');
    for (const locale of [zh, en]) {
      for (const key of [
        'auto.loading',
        'auto.load_failed_title',
        'auto.load_failed_hint',
        'auto.creating',
        'auto.saving',
        'auto.run_now',
        'auto.running_now',
        'auto.run_failed',
        'auto.run_device_mismatch',
      ]) {
        expect(locale[key], key).toBeTruthy();
      }
    }
  });

  it('routes the saved task through the authenticated main IPC handler', () => {
    const ipc = read('src/main/ipc/index.ts');
    expect(auto).toContain("invoke('autoTasks.runNow', payload)");
    expect(auto).toContain("const payload = { taskId: task.id }");
    expect(auto).toContain("if (personal) payload.requestId = intent.requestId");
    expect(ipc).toContain("'autoTasks.runNow': async ({ taskId, requestId } = {}, ctx)");
    expect(ipc).toContain('return autoTasks.runTaskNow(ctx.userId, taskId, requestId === undefined ? undefined : { requestId })');
  });

  it('uses the shared three-column resource-card geometry for templates', () => {
    expect(rendererCss).toMatch(/\.auto-tpl-grid\s*{[^}]*repeat\(auto-fit, minmax\(min\(100%, 300px\), 1fr\)\)[^}]*gap:\s*var\(--space-4\)/s);
    expect(rendererCss).toMatch(/\.auto-tpl-card\s*{[^}]*max-width:\s*400px[^}]*border-radius:\s*var\(--radius-card\)[^}]*box-shadow:\s*var\(--shadow-card\)/s);
    expect(rendererCss).toMatch(/\.auto-tpl-card-desc\s*{[^}]*-webkit-line-clamp:\s*2;/s);
    expect(rendererCss).toMatch(/\.auto-tpl-card-ico\s*{[^}]*background:\s*var\(--color-brand-soft\);[^}]*color:\s*var\(--color-accent\);/s);
  });
  it('normalizes template card height and reserves the metadata row', () => {
    expect(rendererCss).toContain('min-height: 126px;');
    expect(rendererCss).toContain('min-height: 18px;');
    expect(rendererCss).toContain('margin-top: auto;');
    expect(rendererCss).toContain('.auto-tpl-card-meta.is-placeholder { visibility: hidden; }');
  });
});
