/**
 * IPC 通道集合守卫：比较当前通道、冻结基线和后续登记项。
 *  后续认知资产演进新增通道须逐项登记在 registeredPost014；集合仍精确比较，
 *  拒绝未登记的新增与删除；退役通道由 retiredFormationChannels 声明。
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as botActions from '../../src/shared/personal-bot-actions-contract';
import { personalBotDraftImportContract, personalBotDraftPickContract } from '../../src/shared/personal-bot-thread-contract';
import { groupBoardContract, groupSteerContract } from '../../src/shared/group-work';

const ROOT = path.resolve(__dirname, '../..');
// Registered handlers may be moved to the cognition module without retiring channels.
const ipcSource = ['index.ts', 'cognition.ts'].map(file => fs.readFileSync(path.join(ROOT, 'src/main/ipc', file), 'utf8')).join('\n');

describe('IPC 通道登记一致性', () => {
  it('③ IPC 通道与 014 基线一致，且只允许已登记的后续迁移通道', () => {
    const computedContracts = {
      actionApprovalRespondContract: botActions.actionApprovalRespondContract,
      conversationsSendStreamContract: botActions.conversationsSendStreamContract,
      groupChatAbortContract: botActions.groupChatAbortContract,
      groupChatSendContract: botActions.groupChatSendContract,
      personalBotDraftImportContract,
      personalBotDraftPickContract,
    };
    const current = [
      ...[...ipcSource.matchAll(/^  '([A-Za-z0-9_.-]+)':/gm)].map((m) => m[1]),
      ...Object.entries(computedContracts)
        .filter(([name]) => ipcSource.includes(`  [${name}.channel]:`))
        .map(([, contract]) => contract.channel),
    ];
    expect(current.length).toBeGreaterThan(300); // 解析护栏：抓不到通道说明正则失效
    const baseline = fs.readFileSync(path.join(__dirname, 'fixtures/ipc-channel-baseline-014.txt'), 'utf8')
      .split('\n').map((line) => line.trim()).filter(Boolean);
    const sneaked = [...new Set(current)].filter((name) => !baseline.includes(name));
    const removed = baseline.filter((name) => !current.includes(name));
    // Keep the historical baseline frozen. Each BOT addition must also
    // have a caller in the corresponding production React adapter.
    const botChannels = {
      agents: ['agents.draft_personal_assistant'],
      desktopSettings: ['app.threadLayout'],
      eduAccount: ['edu.capabilities'],
      pluginUi: ['packages.ui.clear-legacy-config'],
      kbMindmap: ['kb.mindmap.exportFile'],
      kbWorkflows: [
        'contexts.getLibMeta', 'contexts.setLibMeta',
        'kb.mathGraph.ontology.sync', 'kb.mathGraph.ontology.targets',
        'kb.mathGraph.review.list', 'kb.mathGraph.review.mergeNodes', 'kb.mathGraph.review.row',
      ],
      kstar: ['kstar.envelope.list', 'kstar.envelope.read', 'kstar.envelope.confirm', 'kstar.envelope.review'],
      cognitionWorkspace: ['cognition.inbox.update'],
      pins: ['cognition.pins.list', 'cognition.pins.revoke'],
    };
    for (const [adapter, names] of Object.entries(botChannels)) {
      const api = fs.readFileSync(path.join(ROOT, 'src/renderer-next/src/api', adapter + '.ts'), 'utf8');
      for (const name of names) expect(api).toContain(name);
    }
    const groups = fs.readFileSync(path.join(ROOT, 'src/renderer-next/src/api/groups.ts'), 'utf8');
    expect(groups).toContain('invokeContract(groupBoardContract,');
    expect(groups).toContain('invokeContract(groupSteerContract,');
    // kb.reveal stays in the 014 baseline but has a production adapter caller.
    expect(fs.readFileSync(path.join(ROOT, 'src/renderer-next/src/api/kb.ts'), 'utf8')).toContain('kb.reveal');
    const registeredPost014 = [
      groupBoardContract.channel, groupSteerContract.channel,
      ...Object.values(botChannels).flat(),
      // Restore host-owned correction choices after history repaint/restart.
      'delete_file.pending', // 仅回读当前账号和来源的未决删除卡
      'transcript_glossary.pending',
      'transcript_glossary.confirm',
      'transcript_glossary.visible',
      // 引用卡按对象 id 解析到本体记录或 SKILL。
      'cognition.knowledge.resolve',
      // 本体命令与历史撤销兼容性入口（已移除退役的 export / access.* / document.edit / search / history.* / module.lifecycle / command.preview / 6-table snapshot / commit / graph 通道）。
      // P2c 运行观测只读汇总通道（12.14 合入）。
      'cognition.observability.summary',
      // Markdown-first 本体（ONTOLOGY.md）通道（12.10 合入）。
      'cognition.ontologyMd.create',
      'cognition.ontologyMd.graph',
      'cognition.ontologyMd.lifecycle',
      'cognition.ontologyMd.list',
      'cognition.ontologyMd.mutate',
      'cognition.ontologyMd.read',
      'cognition.ontologyMd.rollback',
      'cognition.ontologyMd.save',
      'cognition.ontologyMd.search',
      'cognition.ontologyMd.version',
      // 两家（本体 / SKILL）统一呈现与一致性巡检结果读口。
      'cognition.twoHomes.read',
      'cognition.twoHomes.inspection',
      // 认知技能归属：纳入只写标记与本体指针，不新建技能存储。
      'cognition.skills.mark',
      // 技能库版本读取与回滚：属于技能包生命周期，不属于认知归属。
      'skills.versions.summary',
      'skills.versions.diff',
      'skills.versions.rollback.preview',
      'skills.versions.rollback',
      // 「转为认知技能」：Hub 官方副本派生为认知副本，原件保留两份并存。
      'skills.forkToCustom',
      // 审批页拒绝技能演进提案（与 confirm/promote 同域）。
      'skills.evolution.reject',
      // Manual automation execution uses the existing authenticated IPC router.
      'autoTasks.runNow',
      // Agent replies cite workspace files as inline code (often `.../<dir>/<file>`);
      // the renderer resolves them through the file-action sandbox to open them.
      'workspace.resolvePathHints',
      // 拖入文件夹/zip：preload 解析真实路径后由主进程快照导入会话附件池。
      'conversations.attachments.importDropped',
      // 2026-09-29 个人本体 v2 重构：po.* 干净通道（JSON 单文档存储上的
      // 全 id 寻址业务 API，见 src/main/features/po/api.ts；旧通道保留）。
      'po.snapshot',
      'po.groups.create',
      'po.groups.rename',
      'po.groups.delete',
      'po.groups.restore',
      'po.deleted.list',
      'po.fields.create',
      'po.fields.rename',
      'po.fields.delete',
      'po.fields.setRelation',
      'po.values.add',
      'po.values.update',
      'po.values.delete',
      'po.entries.add',
      'po.entries.delete',
      'po.entries.promote',
      'po.templates.status',
      'po.templates.install',
      'po.templates.uninstall',
      'po.templates.archiveInfo',
      'po.history.list',
      'po.history.restore',
      'po.candidates.confirm',
      'po.candidates.reject',
      'po.data.export',
      'po.data.importPreview',
      'po.data.importApply',
      // 2026-09-21 插件平台 OAuth 授权链路（specs/001-plugin-oauth-auth，自
      // feat/space-project-dir 迁移）：发起授权 / 查询状态 / 浏览器回调落地 / 解绑。
      // 实现在 features/plugin_oauth_flow.ts；令牌只落本机，不进日志与聊天。
      // 按字母序排在 po.* 之后。
      'packages.auth.callback',
      'packages.auth.disconnect',
      'packages.auth.start',
      'packages.auth.status',
      // 2026-09-30 托盘常驻：关闭到托盘的偏好通道（7c04fded 加入 handler 表，
      // 按字母序排在 po.* 之后、recall.* 之前）。
      'prefs.getCloseToTray',
      // waiting_approval 区分等待批准与执行中；返回会话 id 列表供页面同步。
      'conversations.waitingApproval',
      'prefs.setCloseToTray',
      // 转写清理版另存到用户选择的本地文件夹。
      'library.writeTextToLocal',
      // 技能安全扫描、组合风险、风险接受与回执导出。
      // 实现在 features/security/**；accept / revoke 只接受内部技能 id，外部技能
      // 一律返回 external_skill_readonly，不会写用户自己的 ~/.claude 目录。
      // SKILL 自进化：提案列表 / 提交有界补丁 / 人工确认（只落 staged）/
      // 显式晋升（第二次用户动作，落 live 前复验）。
      'skills.evolution.list',
      'skills.evolution.propose',
      'skills.evolution.confirm',
      'skills.evolution.promote',
      'skills.evolution.rollback',
      'skills.security.report',
      'skills.security.composition',
      'skills.security.acceptances',
      'skills.security.accept',
      'skills.security.revoke',
      'skills.security.saveExport',
      'skills.security.grantOverride',
      'skills.security.revokeOverride',
      // Agent 安装前的依赖预览。
      // 与 installAgent 共用同一份依赖规划，不写本机。
      'marketplace.agentInstallPlan',
      // 推理强度按模型声明的能力提供，用户的选择持久化到
      // 该模型（切模型回落 Auto）。读全量小表用于渲染层预取，写单条用于点选落盘。
      'prefs.getModelThinkingLevels',
      'prefs.setModelThinkingLevel',
      // A2A contacts MVP: account-level contact management, per-conversation
      // reception/relay, explicit new/continue sends, and its two consent toggles.
      'contacts.list',
      'contacts.lookupByPhone',
      'contacts.requests',
      'contacts.requestAdd',
      'contacts.acceptRequest',
      'contacts.rejectRequest',
      'contacts.remove',
      'contacts.setDefaultScope',
      'contacts.history',
      'a2a.consultations.list',
      'a2a.consultations.create',
      'a2a.consultations.nudge',
      'a2a.consultations.answer',
      'a2a.reception.preview',
      'a2a.reception.confirm',
      'a2a.reception.pending',
      'a2a.reception.decline',
      'a2a.conversations.listForContact',
      'a2a.conversation.prepare',
      'a2a.question.send',
      'a2a.conversationMarker',
      'prefs.getA2A',
      'prefs.setA2A',
      'kb.download',
      'p3394.requeueIsolatedOutbox',
      'skills.getGlobalRootsEnabled',
      'skills.setGlobalRootsEnabled',
      'skills.trust.cancel',
      // S5 Hub 模板：只读的目录列表 / 详情与本机依赖检查（specs/010 contracts/ui-and-ipc.md）。
      'templates.catalog.list',
      'templates.catalog.detail',
      'templates.refs.resolve',
      'spaces.createFromTemplate',
      // BOT 的正式 Runtime、助手和知识库入口。
      'cogseed.task.steer',
      'cogseed.task.steer.status',
      'cogseed.task.conversation',
      'cogseed.task.evidence',
      'main_bot.create', 'main_bot.followUps', 'main_bot.group_archive',
      'main_bot.list', 'main_bot.primary', 'main_bot.roster',
      'spaces.assistants.list',
      'personal_bot.artifacts_list',
      'personal_bot.artifact_action',
      personalBotDraftImportContract.channel,
      personalBotDraftPickContract.channel,
      'templates.refs.installPackaged',
      'agents.create_personal_assistant',
      'kb.conflict.draftCandidate',
      'kb.batchDelete',
      'kbqa.agentStream',
      // 恢复的高级知识库问答会话控制面。
      'kbqa.sessions.appendExchange',
      'kbqa.sessions.clearMessages',
      'kbqa.sessions.create',
      'kbqa.sessions.delete',
      'kbqa.sessions.get',
      'kbqa.sessions.list',
      'kbqa.sessions.rename',
      // KSTAR 夜间子链控制台：状态/历史/设置/运行/停止。
      'kstar.nightly.status',
      'kstar.nightly.run.read',
      'kstar.nightly.settings.update',
      'kstar.nightly.run',
      'kstar.nightly.stop',
    ];
    expect(sneaked.sort(), '出现未登记的新通道').toEqual([...new Set(registeredPost014)].sort());
    // 排除已退役的形成入口；其他基线通道禁止无登记删除。
    const retiredFormationChannels = [
      'prefs.getMetacognition', 'prefs.setMetacognition',
      'sessionImport.events',
      'ttsAuth.add', 'ttsAuth.list', 'ttsAuth.remove', 'ttsAuth.reorder',
      'cognition.skills.summary',
      'cognition.skills.diff',
      'cognition.skills.rollback.preview',
      'cognition.skills.rollback',
      'recall.captures.retry',
      'recall.captures.pause',
      'recall.captures.resume',
      'recall.captures.cancel',
      'recall.captures.runNow',
      'recall.captures.batchRetry',
      'recall.captures.batchRunNow',
      'recall.captures.manualCreate',
      'recall.captures.historicalAutoStart',
      'recall.candidates.save',
      'recall.memory.migrate',
      'recall.scopedMemoryMigration.preview',
      'recall.scopedMemoryMigration.run',
      'cognition.capture.draft',
      'recall.candidates.importPersonalOntology',
      'personalOntology.candidates.transferToRecall',
      'cognition.ontology.import.submit',
      'transcript.correct.proposeCandidate',
      'recall.captures.settings.get',
      'recall.captures.settings.update',
      'kstar.runEvidence.read',
      'recall.assets.adoptionReceipts',
      'recall.assets.archive',
      'recall.assets.crossScope',
      'recall.assets.delete',
      'recall.assets.deleted.list',
      'recall.assets.deleted.purgeNow',
      'recall.assets.list',
      'recall.assets.listForSpace',
      'recall.assets.merge',
      'recall.assets.pause',
      'recall.assets.purge',
      'recall.assets.read',
      'recall.assets.recommend',
      'recall.assets.restore',
      'recall.assets.resume',
      'recall.assets.revoke',
      'recall.assets.rollback',
      'recall.assets.tags.batch',
      'recall.assets.tags.set',
      'recall.assets.update',
      'recall.assets.versions',
      'recall.assets.versions.delete',
      'recall.assets.versions.list',
      'recall.assets.versions.select',
      'recall.candidates.promoteBatch',
      'recall.catalog.ranking',
      'recall.catalog.weights.get',
      'recall.catalog.weights.set',
      'recall.captures.read',
      'recall.continuation.list',
      'recall.continuation.read',
      'recall.families.rename',
      'recall.inspection.run',
      'recall.projections.confirmAndApproveWake',
      'recall.projections.defer',
      'recall.projections.postCard',
      'recall.projections.preview',
      'recall.projections.previewAndPostCard',
      'recall.projections.previewAndPostForNextTask',
      'recall.projections.read',
      'recall.projections.reject',
      'recall.projections.reviseAndPostCard',
      'recall.proofs.effectiveness.evaluate',
      'recall.proofs.effectiveness.feedback',
      'recall.proofs.effectiveness.feedbackForTask',
      'recall.proofs.list',
      'recall.proofs.transfer.complete',
      'recall.proofs.transfer.prepare',
      'recall.skills.confirm',
      'recall.skills.decide',
      'recall.skills.prepare',
      'recall.sources.remove',
      'recall.sources.removeImpact',
      'recall.tags.create',
      'recall.tags.delete',
      'recall.tags.list',
      'recall.tags.merge',
      'recall.tags.rename',
      'recall.tags.suggestions',
      'recall.teaching.list',
      'recall.teaching.revoke',
      'recall.timeline.forAsset',
      'recall.timeline.list',
      'recall.tree.read',
      'recall.tree.rebuild',
      'recall.usage.list',
      'recall.views.list',
      'recall.views.read',
      'recall.workspaceRefs.add',
      'recall.workspaceRefs.list',
      'recall.workspaceRefs.remove',
      'recall.workspaceRefs.update',
      // Wave 4A: 单轨 BOT KSTAR 切换，以下旧 4 表 KSTAR / Recall 零 UI 通道全部退役。
      'recall.kstar.episode.read',
      'kstar.review.confirm',
      'kstar.review.read',
      'kstar.trace.read',
      'kstar.failures.list',
      'kstar.improvement.outcomes.list',
      'kstar.episodes.list',
      'recall.candidates.list',
      'recall.candidates.read',
      'recall.candidates.update',
      'recall.candidates.reject',
      'recall.candidates.ignore',
      'recall.candidates.keepCurrent',
      'recall.candidates.promote',
      'recall.sources.list',
      'recall.sources.pause',
      'recall.sources.resume',
      'recall.sources.retry',
      'recall.sources.reconnect',
      'recall.captures.list',
      'recall.captures.context',
      'recall.kstar.episodes.summaries',
      'recall.projections.list',
      'recall.projections.confirm',
      'recall.projections.retryForecast',
      'recall.projections.revise',
      'recall.projections.revoke',
      'recall.projections.revokePinned',
      'recall.projections.pinnedAssets',
      'recall.projections.availableAssets',
      'recall.projections.card',
      'recall.projections.attachToConversation',
      'recall.injections.omissions',
      'recall.cognitionChain.read',
      'recall.usage.feedback',
      'cognition.extractFromSession',
    ];
    expect(removed.sort()).toEqual(baseline.filter(name => retiredFormationChannels.includes(name)).sort());
  });

  it('retires host-owned 6-table and LLM graph snapshot channels in favor of ONTOLOGY.md', () => {
    const cognition = fs.readFileSync(path.join(ROOT, 'src/main/ipc/cognition.ts'), 'utf8');
    const main = fs.readFileSync(path.join(ROOT, 'src/main/ipc/index.ts'), 'utf8');
    const preload = fs.readFileSync(path.join(ROOT, 'src/main/preload.js'), 'utf8');
    for (const retired of [
      'cognition.ontology.graph.snapshot',
      'cognition.ontology.graph.generate',
      'cognition.ontology.snapshot',
      'cognition.ontology.command.commit',
      'recall.candidates.recheckOntologyFormation',
      'kstar.episode.read',
      'kstar.episodes.list',
      'kstar.review.confirm',
      'kstar.review.read',
      'kstar.trace.read',
    ]) {
      expect(cognition).not.toContain(`'${retired}':`);
      expect(main).not.toContain(`'${retired}':`);
    }
    expect(cognition).toContain("'cognition.observability.summary':");
    expect(main).toContain("invokeHandlers as cognitionHandlers, ontologyErrorDetails } from './cognition'");
    expect(main).toContain('...(cognitionHandlers as Record<string, unknown>)');
    // Invoke channel names travel in the envelope; preload has no per-name invoke list.
    expect(preload).toMatch(/function invoke\(channel, payload\)\s*\{\s*return ipcRenderer\.invoke\('cogseed\.invoke', \{ channel, payload: payload \|\| \{\} \}\);\s*\}/);
    expect(preload).toMatch(/const cogseedApi = \{[\s\S]*?\n  invoke,/);
    expect(preload).toContain("contextBridge.exposeInMainWorld('cogseed', cogseedApi)");
    expect(main).toContain('const handler = invokeHandlers[channel]');
  });
});
