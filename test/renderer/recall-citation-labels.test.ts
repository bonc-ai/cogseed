// 「本次关联的知识」卡标签的词表门禁（2026-11-11 两家切换）。
//
// 旧卡按资产 type/scope 上屏；切到两家后，引用行只认 home/homeKind：
//   本体·陈述 / 本体·规则 / 本体·模板包 / SKILL；解析不到才显示「未归属」。
// 本文件钉三件事：
//   1) 已带入行与投影行都请求同一套 home 词条，不再请求旧 type/scope；
//   2) 没有归属的历史消息走「未归属」，不回流旧文案；
//   3) 新词条四语齐全。
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(__dirname, '../..');
const cardSource = fs.readFileSync(path.join(ROOT, 'src/renderer/modules/recall-projection-card.js'), 'utf8');

const LOCALES = ['zh', 'en', 'ja', 'pt'].map((name) => ({
  name,
  table: JSON.parse(fs.readFileSync(path.join(ROOT, `src/renderer/locales/${name}.json`), 'utf8')) as Record<string, string>,
}));

const HOME_CASES = [
  { home: 'ontology', homeKind: 'assertion', key: 'cognition.home_ontology_assertion' },
  { home: 'ontology', homeKind: 'rule', key: 'cognition.home_ontology_rule' },
  { home: 'ontology', homeKind: 'bundle', key: 'cognition.home_ontology_bundle' },
] as const;

function loadCard() {
  const requested: string[] = [];
  const card: Record<string, unknown> = {
    kind: 'recall_projection_card',
    projectionId: 'proj-labels',
    status: 'confirmed',
    authorization: 'model_selected',
    purpose: 'model_selected',
    totalAssetCount: 0,
    assetSummaries: [] as Array<Record<string, unknown>>,
  };
  const host: any = { className: '', innerHTML: '', dataset: {}, addEventListener() {} };
  const context: any = {
    window: {
      cogseed: {
        invoke: async (channel: string) => {
          if (channel === 'recall.projections.card') return { ok: true, card };
          if (channel === 'recall.projections.availableAssets') return { ok: true, assets: [] };
          if (channel === 'recall.injections.omissions') return { ok: true, omissions: [] };
          return { ok: true };
        },
      },
      uiButton: ({ label, attrs }: { label: string; attrs?: Record<string, string> }) => {
        const extra = Object.entries(attrs || {}).map(([k, v]) => ` ${k}="${String(v)}"`).join('');
        return `<button type="button" class="btn ui-button"${extra}><span class="ui-button__label">${String(label)}</span></button>`;
      },
    },
    document: {},
    escapeHtml: (value: unknown) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    t: (key: string) => { requested.push(key); return `«${key}»`; },
    uiAlert: () => {},
    console,
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(cardSource, context, { filename: 'recall-projection-card.js' });
  return { context, host, card, hits: () => requested };
}

describe('引用行标签词表（两家归属）', () => {
  it('已带入行：按 home/homeKind 请求两家词条，不再请求旧 type/scope', () => {
    const { context, hits } = loadCard();
    context.window.recallMemoryCardHtml([
      ...HOME_CASES.map((row, i) => ({
        asset_id: `aa-h${i}`, title: `归属 ${row.homeKind}`, type: 'rule', scope: 'general',
        home: row.home, home_kind: row.homeKind, home_label: '', home_title: `归属 ${row.homeKind}`,
      })),
      { asset_id: 'aa-skill', title: '认知资产内容模板', type: 'template', scope: 'general',
        home: 'skill', home_kind: 'bundle', home_label: 'SKILL', home_title: '认知资产内容模板' },
      { asset_id: 'aa-legacy', title: '旧消息', type: 'rule', scope: 'project' },
    ]);
    const seen = hits();
    for (const row of HOME_CASES) expect(seen).toContain(row.key);
    expect(seen).toContain('cognition.home_unresolved');
    expect(seen.some((key) => key.startsWith('chat.recall.type_'))).toBe(false);
    expect(seen.some((key) => key.startsWith('chat.recall.scope_') || key.startsWith('cognition.capture.scope_'))).toBe(false);
  });

  it('投影行与已带入行同一套白话', async () => {
    const lab = loadCard();
    lab.card.assetSummaries = [
      ...HOME_CASES.map((row, i) => ({
        assetId: `aa-h${i}`, title: `归属 ${row.homeKind}`, type: 'fact', status: 'active', scope: 'general', version: '1',
        home: row.home, homeKind: row.homeKind,
      })),
      { assetId: 'aa-unresolved', title: '旧投影', type: 'fact', status: 'active', scope: 'general', version: '1' },
    ];
    lab.card.totalAssetCount = (lab.card.assetSummaries as unknown[]).length;
    await lab.context.window.mountRecallProjectionCard(lab.host, { projectionId: 'proj-labels' }, { cid: 'c1', onlyModelSelected: true });
    const seen = lab.hits();
    for (const row of HOME_CASES) expect(seen).toContain(row.key);
    expect(seen).toContain('cognition.home_unresolved');
  });

  it('上述词表 key 四语齐全', () => {
    const keys = [...HOME_CASES.map((row) => row.key), 'cognition.home_unresolved'];
    const gaps = keys.flatMap((key) => LOCALES
      .filter((locale) => !(key in locale.table))
      .map((locale) => `${locale.name}:${key}`));
    expect(gaps).toEqual([]);
  });
});
