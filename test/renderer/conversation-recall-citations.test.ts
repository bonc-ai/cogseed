import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';

const source = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/conversation.js'), 'utf8');
const cardModuleSource = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/recall-projection-card.js'), 'utf8');
const uiButtonSource = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/ui-button.js'), 'utf8');

function renderCitations(citations: unknown[], fallback?: { projectionId: string; reason: string }): string {
  // 合并卡（拍板项 #8）：引用行的渲染实现已随两卡合并迁入
  // recall-projection-card.js（conversation.js 只留同步入口委托）。
  const escape = (value: unknown) => String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
  const context: any = {
    t: (key: string) => key,
    escapeHtml: escape,
    window: {
      uiButton: ({ label, attrs, className }: { label: string; attrs?: Record<string, string>; className?: string }) => {
        const renderedAttrs = Object.entries(attrs || {}).map(([key, value]) => ` ${key}="${escape(value)}"`).join('');
        return `<button type="button" class="ui-button ${escape(className || '')}"${renderedAttrs}>${escape(label)}</button>`;
      },
    },
    document: {},
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(cardModuleSource, context, { filename: 'recall-projection-card.js' });
  return context.window.recallMemoryCardHtml(citations, fallback);
}

type AssetCitationClickRun = {
  opened: string[];
  objectOpened: string[];
  skillOpened: string[];
  loadedFeatures: string[];
  finishFeatureLoad: () => Promise<void>;
};

function activateAssetCitation(
  assetId: string,
  options: { lazyOpener?: boolean; home?: string; target?: string } = {},
): AssetCitationClickRun {
  const start = source.indexOf("// [asset:<id>] 引用卡点击");
  const end = source.indexOf('\n});', start);
  if (start < 0 || end < 0) throw new Error('Recall citation click handler not found');
  const opened: string[] = [];
  const objectOpened: string[] = [];
  const skillOpened: string[] = [];
  const loadedFeatures: string[] = [];
  let releaseFeatureLoad: () => void = () => {};
  const featureLoad = new Promise<void>((resolve) => { releaseFeatureLoad = resolve; });
  const mockWindow: any = {
    loadRendererFeature: (name: string) => {
      loadedFeatures.push(name);
      return featureLoad.then(() => {
        // recall feature 加载完成的副作用：cognition-assets/core.js 定义 opener。
        mockWindow.openCognitionAssetById = (id: string) => { opened.push(id); };
      });
    },
    openCognitionObjectById: (id: string) => { objectOpened.push(id); },
    openSkillHomeById: (id: string) => { skillOpened.push(id); },
  };
  if (!options.lazyOpener) mockWindow.openCognitionAssetById = (id: string) => { opened.push(id); };
  let clickHandler: ((event: any) => void) | null = null;
  const context: any = {
    document: {
      addEventListener(type: string, handler: (event: any) => void) {
        if (type === 'click') clickHandler = handler;
      },
    },
    window: mockWindow,
  };
  vm.runInNewContext(source.slice(start, end + '\n});'.length), context);
  if (!clickHandler) throw new Error('Recall citation click handler was not registered');
  clickHandler({
    target: {
      closest: (selector: string) => selector === '[data-asset-citation]'
        ? { dataset: {
            assetCitation: assetId,
            ...(options.home ? { citationHome: options.home } : {}),
            ...(options.target ? { citationTarget: options.target } : {}),
          } }
        : null,
    },
  });
  return {
    opened,
    objectOpened,
    skillOpened,
    loadedFeatures,
    // 放行懒加载后等 handler 的 .then(open) 微任务跑完（setTimeout 轮次前微任务队列已清空）。
    finishFeatureLoad: async () => {
      releaseFeatureLoad();
      await featureLoad;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    },
  };
}

describe('conversation Recall citations', () => {
  it('keeps recall_citations in the persisted message record and renders per-row feedback', () => {
    // 本地产品决定（保留版）：recall_citations 在消息透传 + 渲染「本次关联的
    // 认知」（与投影卡合并为一张卡，标题统一）
    // 反馈（有帮助/需改进走 recall.usage.feedback）。远端曾按「后端可见
    // 即可」移除反馈入口，合并时保留本地版（用户实际在使用该反馈 UI）。
    expect(source).toContain('recall_citations');
    expect(source).toContain('_renderRecallCitationsHtml');
    expect(source).toContain('_hydrateRecallCitations');
    expect(source).toContain('chat-recall-citations');
    expect(source).toContain('data-recall-feedback');
    expect(source).toContain('recall.usage.feedback');
    // 渲染实现收在 recall-projection-card.js，conversation.js 只留委托入口。
    expect(source).toContain('window.recallMemoryCardHtml(citations, fallback)');
  });

  it('骨架认知卡默认收起，与挂载后的缺省折叠态一致', () => {
    const html = renderCitations([{ asset_id: 'a1', title: 'Saved item', type: 'cognition', scope: 'general' }]);
    expect(html).toContain('<section class="chat-recall-citations is-collapsed">');
    expect(html).toContain('aria-expanded="false"');
  });

  it('mounts persisted recall citations when a live streaming bubble is finalized', () => {
    // Live placeholders do not pass through appendChatMessage. The finalizer
    // must mount the same memory card immediately instead of requiring a
    // conversation reload before cited assets become visible.
    expect(source).toContain('function _mountFinalRecallMemoryCard(ph, gm, cid)');
    expect(source).toContain('_renderRecallCitationsHtml(gm.recall_citations, gm.recall_fallback)');
    expect(source).toContain('_hydrateRecallCitations(ph, cid, gm.id)');
    expect(source).toContain('citations: Array.isArray(gm.recall_citations) ? gm.recall_citations : []');
    expect(source).toContain('_mountFinalRecallMemoryCard(ph, gm, cid);');
  });

  it('lets users open a cited asset from the answer memory card', () => {
    const html = renderCitations([{
      asset_id: 'asset-1', title: '项目复盘规则', type: 'rule', scope: 'project',
      home: 'ontology', home_kind: 'rule', home_title: '项目复盘规则',
    }]);

    expect(html).toContain('data-asset-citation="asset-1"');
    expect(html).toContain('data-citation-home="ontology"');
    expect(html).toContain('chat-recall-citation-open');
    expect(html).toContain('>项目复盘规则</button>');
    // 运行回执只证明资产已进入模型上下文，不证明最终回答实际采用了它；
    // 口径由头部计数（折叠态也可见）承担，行内不再逐行重复；
    // 「注入≠采用」说明句已整体下线（2026-11-06），不得回流。
    expect(html).toContain('关联 1 条');
    expect(html).toContain('<span>本体·规则</span>');
    expect(html).not.toContain('进入模型上下文不代表最终回答实际采用');
    expect(source).toContain("closest('[data-asset-citation]')");
    expect(source).toContain('window.openCognitionObjectById(targetId)');
  });

  it('routes an ontology citation to the ontology object and a SKILL citation to the skill home', () => {
    const objectRun = activateAssetCitation('asset-1', { home: 'ontology', target: 'asset-1' });
    expect(objectRun.objectOpened).toEqual(['asset-1']);
    expect(objectRun.opened).toEqual([]);

    const skillRun = activateAssetCitation('aa-template', { home: 'skill', target: 'cognition-asset-template' });
    expect(skillRun.skillOpened).toEqual(['cognition-asset-template']);
    expect(skillRun.opened).toEqual([]);
  });

  it('shows 未归属 instead of the retired type/scope wording when a legacy citation has no home', () => {
    const html = renderCitations([{ asset_id: 'asset-1', title: '项目复盘规则', type: 'rule', scope: 'project' }]);
    expect(html).toContain('<span>未归属</span>');
    expect(html).not.toContain('rule · project');
  });

  it('feedback buttons live on each cited row and target that asset, not the whole message', () => {
    // 逐行反馈：每条已引用行一对 有帮助/需改进，按钮钉
    // data-recall-asset-id；卡尾不再有整条消息级的反馈按钮。
    const html = renderCitations([
      { asset_id: 'asset-1', title: '项目复盘规则', type: 'rule', scope: 'project' },
      { asset_id: 'asset-2', title: '周报模板', type: 'template', scope: 'global' },
    ]);
    const feedbackButtons = [...html.matchAll(/<button[^>]*data-recall-feedback=[^>]*>/g)].map((match) => match[0]);
    const pairs = feedbackButtons.map((tag) => {
      const feedback = tag.match(/data-recall-feedback="([^"]+)"/)![1];
      const asset = tag.match(/data-recall-asset-id="([^"]+)"/)![1];
      return `${asset}:${feedback}`;
    });
    expect(pairs).toEqual([
      'asset-1:positive', 'asset-1:negative', 'asset-2:positive', 'asset-2:negative',
    ]);
    // 纯引用形态连尾行都不渲染（2026-11-06 收敛：原先空 div 的 border-top
    // 会在卡底留悬空分隔线），卡尾不再承载任何消息级按钮。
    expect(html).not.toContain('chat-recall-feedback-actions');
    // 逐行交互契约：conversation.js 侧按按钮自带的资产定向调用反馈通道。
    expect(source).toContain("const assetId = String(button.dataset.recallAssetId || '')");
    expect(source).toContain('recall.usage.feedback');
  });

  it('routes activation of the shared citation button to the existing asset detail opener', () => {
    const run = activateAssetCitation('asset-1');
    expect(run.opened).toEqual(['asset-1']);
    // opener 已定义（用户进过认知资产页）：直接打开，不再触发懒加载。
    expect(run.loadedFeatures).toEqual([]);
  });

  it('lazy-loads the recall feature when the asset opener is missing, then opens the exact asset', async () => {
    const run = activateAssetCitation('asset-lazy-9', { lazyOpener: true });

    // 点击时 opener 未定义：fallback 必须加载 recall feature（cognition-assets/core.js
    // 定义 opener；旧的 skills feature 不包含它，加载完仍然打不开详情）。
    expect(run.loadedFeatures).toEqual(['recall']);
    expect(run.opened).toEqual([]);

    await run.finishFeatureLoad();
    expect(run.opened).toEqual(['asset-lazy-9']);
    expect(run.loadedFeatures).toEqual(['recall']);
  });

  it('omits citations whose title is blank instead of rendering an empty action', () => {
    expect(renderCitations([{ asset_id: 'asset-1', title: '  ' }])).toBe('');
  });
});
