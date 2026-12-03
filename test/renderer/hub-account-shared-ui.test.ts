import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const source = readFileSync(resolve(__dirname, '../../src/renderer/modules/hub-account.js'), 'utf8');

describe('hub account shared UI integration', () => {
  it('uses shared controls across sign-in, account management, and deletion', () => {
    expect(source).toContain("uiButton({ label: t('hub.account.sign_in')");
    expect(source).toContain("uiButton({ label: t('hub.account.delete_account')");
    expect(source).toContain("uiInput({ id: 'hub-deletion-code'");
    expect(source).toContain("uiInput({ id: 'hub-deletion-password'");
    expect(source).toContain("uiInput({ id: 'hub-deletion-phrase'");
    expect(source).toContain("uiButton({ label: t('common.refresh')");
    expect(source).toContain("label: t('common.retry')");
  });

  it('preserves only native deletion confirmation checkboxes', () => {
    const rawControls = source.match(/<(?:button|input|textarea|select)\b/gi) || [];
    expect(rawControls).toHaveLength(1);
    expect(source).toContain('<input type="checkbox" data-hub-deletion-check');
  });

  it('updates async labels without destroying shared button structure', () => {
    expect(source).toContain("querySelector('.ui-button__label')");
    expect(source).toContain('_setHubButtonLabel(btn, t(\'hub.account.signing_in\'))');
    expect(source).toContain("btn.classList.toggle('is-disabled', ctx.resendAfter > 0)");
  });

  // 原生 confirm/alert 在 Electron 里是阻塞系统弹窗：账号页点「注销账号」失败后
  // 整个渲染进程无响应（实测 Page.enable 超时），只能重启应用。确认/提示必须走
  // 共享对话框层。
  it('never opens blocking native dialogs', () => {
    expect(source).not.toMatch(/window\.(?:confirm|alert)\s*\(/);
    expect(source).toContain('uiConfirm(');
    expect(source).toContain('uiConfirmDanger(');
    expect(source).toContain('uiAlert(');
  });

  // 一次快照 + 分段失败：拆开调用时「读失败」只能被画成「空列表」。
  it('reads the account page from one snapshot and keeps failures distinguishable', () => {
    expect(source).toContain("_invoke('hub-account.snapshot')");
    expect(source).not.toContain("_invoke('hub-account.devices')");
    expect(source).not.toContain("_invoke('hub-account.consents')");
    expect(source).not.toContain("_invoke('hub-account.me')");
    expect(source).toContain("t('hub.account.section_load_failed')");
    expect(source).toContain("'data-hub-retry'");
  });

  // 会话被服务端吊销时页面必须给出恢复入口，而不是继续显示「已登录」。
  it('renders an expired session with a re-login path', () => {
    expect(source).toContain("t('hub.account.session_expired_title')");
    expect(source).toContain("t('hub.account.session_expired_desc')");
    expect(source).toContain("t('hub.account.relogin')");
    expect(source).toContain('_bindSessionInvalid(card)');
  });

  it('has no dead account-management action', () => {
    expect(source).not.toContain("t('hub.account.manage')");
  });
});
