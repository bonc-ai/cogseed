const fs = require('node:fs');
const path = require('node:path');

function createReviewDemo(root) {
  const { CONNECTOR_CATALOG } = require(path.join(root, 'src/main/features/connectors/catalog.ts'));
  const states = {
    'email-qq': {},
    feishu: { availability: 'visible_disabled', disabled_reason: 'cli_missing', runtime_installable: false },
    dingtalk: { availability: 'visible_disabled', disabled_reason: 'cli_missing', runtime_installable: true },
    'apple-notes': { availability: 'visible_disabled', disabled_reason: 'cli_missing' },
    'tencent-docs': { availability: 'visible_disabled', disabled_reason: 'unsupported' },
    wps: {},
  };
  const catalog = CONNECTOR_CATALOG.filter(entry => Object.hasOwn(states, entry.id))
    .map(entry => ({ ...entry, ...states[entry.id] }));
  const instances = [{ id: 'email-qq', display_name: 'QQ 邮箱', status: { kind: 'connected' }, enabled: true }];
  return {
    invoke(channel, payload) {
      if (channel === 'connectors.catalog') return { ok: true, catalog };
      if (channel === 'connectors.list' || channel === 'connectors.verify') return { ok: true, instances };
      if (channel === 'connectors.set_enabled') {
        const instance = instances.find(row => row.id === payload.id);
        if (instance) instance.enabled = payload.enabled;
        return { ok: true };
      }
      return { ok: false, error: '隔离演示：不会执行真实安装、授权、断开或网络操作。' };
    },
    async show(window, outputDir) {
      fs.mkdirSync(outputDir, { recursive: true });
      window.setTitle('CogSeed 连接器复核 · 隔离演示 · 模拟状态');
      window.setSize(1280, 900);
      window.show();
      window.focus();
      await window.webContents.executeJavaScript(`(async () => {
        await setLang('zh');
        setView('connections');
        activateConnectionsTab('mcp');
        activateConnectionsToolsView('mcp');
        await loadConnectors();
        const banner = document.createElement('div');
        banner.id = 'connector-review-demo-banner';
        banner.innerHTML = uiStatusPill({ label: '隔离演示 · 状态模拟 · 安装说明会打开浏览器 · 不执行安装或授权', tone: 'attention' });
        document.querySelector('#connections-page-header').after(banner);
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      })()`);
      const gridPath = path.join(outputDir, 'connector-review-grid.png');
      fs.writeFileSync(gridPath, (await window.webContents.capturePage()).toPNG());
      await window.webContents.executeJavaScript(`(async () => {
        document.querySelector('.connector-card[data-id="feishu"] [data-act="open-popup"]').click();
        await new Promise(resolve => setTimeout(resolve, 120));
      })()`);
      const detailPath = path.join(outputDir, 'connector-review-detail.png');
      fs.writeFileSync(detailPath, (await window.webContents.capturePage()).toPNG());
      await window.webContents.executeJavaScript(`_closeConnectorPopup();`);
      return { gridPath, detailPath, catalogIds: catalog.map(entry => entry.id) };
    },
  };
}

module.exports = { createReviewDemo };
