// React marketplace catalog read-only page fixture. Synthetic catalog rows and a fake Hub
// account status; no network, no real account data.
const { openBotModule } = require('./bot-workbench-nav.cjs');
const { app, BrowserWindow, ipcMain, session } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '../../..');
const rendererEntry = path.resolve(process.argv[2]);
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-react-marketplace-catalog-'));
process.env.COGSEED_WORKSPACE_ROOT = path.join(temporary, 'data');
process.env.COGSEED_VARIANT_BASE_DIR = path.join(temporary, 'variants');
process.env.NODE_ENV = 'test';
app.setPath('userData', path.join(temporary, 'electron'));
require('tsx/cjs');
require('tsx/esm/api').register();
const load = file => require(path.join(root, 'src/main', file));
const uid = 'react-marketplace-catalog-fixture';
const tables = Object.fromEntries(['zh', 'en'].map(lang => [lang,
  JSON.parse(fs.readFileSync(path.join(root, `src/renderer/locales/${lang}.json`), 'utf8'))]));
let window;

const categories = [
  { code: 'office', name_zh: '办公', name_en: 'Office', sort_order: 1 },
  { code: 'writing', name_zh: '写作', name_en: 'Writing', sort_order: 2 },
];

const skillRows = [
  {
    id: 'hub-skill-alpha', name: 'Alpha Skill', description_zh: '把表格整理成清单', description_en: 'Tidy a table',
    category: 'office', version: '1.2.0', create_uid: 'u_author', download_count: 12,
    published_at: 1764547200000, updated_at: 1764547200000,
    tags: ['表格', '整理'], examples: ['帮我把这张表整理一下', { prompt: '总结这一列的重名条目' }],
    does: ['整理表格', '生成摘要'], status: 'approved',
  },
  {
    id: 'hub-skill-beta', name: 'Beta Skill', description_zh: '润色一段文字', description_en: 'Polish a paragraph',
    category: 'writing', version: '0.1.0', create_uid: '0', download_count: 3,
    published_at: 1764547200000, updated_at: 1764547200000, tags: ['文案'], examples: [], does: ['润色文字'],
    status: 'approved',
  },
];

const agentRows = [
  {
    id: 'hub-agent-alpha', name: 'Alpha Agent', description_zh: '检查报销材料', description_en: 'Check expense receipts',
    category: 'office', version: '2.0.0', create_uid: 'u_author', download_count: 5,
    published_at: 1764547200000, updated_at: 1764547200000,
    tags: ['报销'], examples: ['帮我核对报销材料'], does: ['核对金额', '找缺失材料'],
    skill_refs: [{ content_id: 'hub-skill-alpha', availability: 'available' }, { content_id: 'hub-skill-beta' }],
    bundled_skills: [{ name: 'invoice-ocr' }], builtin_refs: [{ id: 'builtin:coding' }],
    status: 'approved',
  },
];

const myAgents = [{
  agent_id: 'my-custom-agent', name: 'My Custom Agent', description_zh: '我自建的助手',
  description_en: 'My own agent', source: 'custom', enabled: true, category: 'general',
  icon: 'bot', color: 'blue', runtime: { kind: 'inprocess' }, skill_list: ['my-custom-skill'],
}];
const mySkillRows = [{
  id: 'my-custom-skill', name: 'My Custom Skill', description_zh: '我自建的技能',
  description_en: 'My own skill', source: 'custom', category: '', enabled: true,
}];
const openSkillRows = [
  { id: 'global-skill', name: 'Global Skill', description: '来自全局文件夹', source: 'global', enabled: true },
  { id: 'package-skill', name: 'Package Skill', description: '来自外部包', source: 'external', enabled: true, package_name: 'demo-package' },
];
let globalRootsEnabled = true;

const calls = {
  skillList: [], agentList: [], categories: 0, accountStatus: 0,
  installSkill: [], installAgent: [], uninstallSkill: [], uninstallAgent: [],
  setSkillEnabled: [], setAgentEnabled: [], agentPlan: [], requestCheck: 0, setGlobalRoots: [],
  createSkill: [], createAgent: [], createSkillUrl: [], createSkillDir: [], pickSkillDir: 0,
  updateSkill: [], updateAgent: [], agentGet: [], packageAction: [],
  skillTree: 0, skillRead: [], skillWrite: [],
  skillVersionsSummary: 0, skillVersionsDiff: [], skillRollbackPreview: [], skillRollback: [],
  contributionPreflight: 0, contributionStart: [], contributionDeclare: [],
  contributionComplete: [], contributionRecheck: [],
  contributionConfirm: [], contributionSubmit: [], contributionCancel: [],
  contributionMine: [], contributionWithdrawPending: [], contributionWithdrawalRequest: [], contributionWithdrawalHistory: [],
  contributionReadFile: [],
  agentContributionStart: [], agentContributionConfirm: [], agentContributionSubmit: [],
};
let account = { signed_in: true, release_enabled: true, hub_reachable: true };
let catalogFailure = false;
let failNextInstall = false;
let blockAgentPlan = false;
let contributionSubmissionStatus = 'PENDING_REVIEW';
let nextBlockedInstall = null;
let customSkillFileContent = '# My Custom Skill\nInitial content\n';
let skillRolledBack = false;
let publishedWithdrawalRequest = null;
let recheckPassed = false;
let previewDigest = 'b'.repeat(64);
let contributionConfirmAttempts = 0;
const installedSkills = new Map();
const installedAgents = new Map();

function installedSkillRows() {
  return [...installedSkills.entries()].map(([id, meta]) => {
    const row = skillRows.find(item => item.id === id);
    return {
      id, name: row?.name || id, description_zh: row?.description_zh || '', description_en: row?.description_en || '',
      source: 'marketplace', enabled: meta.enabled, version: meta.version,
      category: row?.category, marketplace_published_at: row?.published_at, marketplace_updated_at: row?.updated_at,
    };
  });
}

function installedAgentRows() {
  return [...installedAgents.entries()].map(([id, meta]) => {
    const row = agentRows.find(item => item.id === id);
    return {
      agent_id: id, name: row?.name || id, description_zh: row?.description_zh || '',
      description_en: row?.description_en || '', source: 'marketplace', enabled: meta.enabled,
      version: meta.version, category: row?.category, icon: 'bot', color: 'blue',
      runtime: { kind: 'inprocess' }, marketplace_published_at: row?.published_at,
      marketplace_updated_at: row?.updated_at,
    };
  });
}

function filterRows(rows, payload) {
  const q = String(payload?.q || '').trim().toLowerCase();
  return rows.filter(row => {
    if (payload?.category && row.category !== payload.category) return false;
    if (q && !`${row.name} ${row.description_zh || ''} ${row.description_en || ''}`.toLowerCase().includes(q)) return false;
    return true;
  });
}

function page(rows, payload) {
  const size = Number(payload?.size) > 0 ? Number(payload.size) : 50;
  const pageNo = Number(payload?.page) > 0 ? Number(payload.page) : 1;
  const start = (pageNo - 1) * size;
  return { list: rows.slice(start, start + size), total: rows.length };
}

ipcMain.handle('cogseed.env', () => ({ ok: true, platform: process.platform, isDev: true }));
ipcMain.handle('cogseed.ping', () => ({ ok: true }));
ipcMain.on('cogseed:bootI18n', event => { event.returnValue = { ok: true, lang: 'zh', tables }; });
ipcMain.handle('cogseed.invoke', async (event, { channel, payload }) => {
  if (event.sender !== window?.webContents) throw new Error('unexpected sender');
  if (channel === 'personal_bot.list_bots') return {
    ok: true,
    bots: [{ agent_id: 'fixture-assistant', name: 'Fixture assistant', description: '', enabled: true }],
    hidden_agent_ids: [],
  };
  if (channel === 'personal_bot.workspaces_list') return { spaces: [] };
  if (channel === 'spaces.list') return { ok: true, spaces: [] };
  if (channel === 'config.getUiLanguage') return { ok: true, uiLanguage: 'zh' };
  if (channel === 'prefs.getOnboarding') return { ok: true, completed: true };
  if (channel === 'log.record') return { ok: true };
  if (channel === 'p3394.external.list') return { ok: true, entries: [], gateways: [], peers: [] };
  if (channel === 'p3394.remote.list') return { ok: true, nodes: [] };
  if (channel === 'connectors.list') return { ok: true, instances: [] };
  if (channel === 'connectors.catalog') return { ok: true, catalog: [] };
  if (channel === 'agents.list') return { ok: true, agents: [...installedAgentRows(), ...myAgents] };
  if (channel === 'skills.list') return { ok: true, skills: [...installedSkillRows(), ...mySkillRows] };
  if (channel === 'skills.listOpen') {
    return { ok: true, skills: openSkillRows.filter(row => globalRootsEnabled || row.source !== 'global') };
  }
  if (channel === 'skills.getGlobalRootsEnabled') return { enabled: globalRootsEnabled };
  if (channel === 'skills.setGlobalRootsEnabled') {
    calls.setGlobalRoots.push({ ...payload });
    globalRootsEnabled = payload.enabled === true;
    return { ok: true, enabled: globalRootsEnabled };
  }
  if (channel === 'hub-account.status') {
    calls.accountStatus += 1;
    return { ok: true, status: account };
  }
  if (channel === 'marketplace.categories') {
    calls.categories += 1;
    return { ok: true, list: categories };
  }
  if (channel === 'marketplace.requestCheck') {
    calls.requestCheck += 1;
    return { ok: true, accepted: true };
  }
  if (channel === 'skills.create') {
    calls.createSkill.push({ ...payload });
    const id = `created-skill-${calls.createSkill.length}`;
    mySkillRows.push({
      id, name: payload.name, description_zh: payload.description || '', description_en: payload.description || '',
      source: 'custom', category: payload.category || '', enabled: true,
    });
    return { ok: true, skill: { id, name: payload.name, source: 'custom', enabled: true } };
  }
  if (channel === 'skills.pickImportDir') {
    calls.pickSkillDir += 1;
    return { cancelled: false, path: '/tmp/synthetic-skill-dir' };
  }
  if (channel === 'skills.createFromUrl') {
    calls.createSkillUrl.push({ ...payload });
    const id = `created-skill-url-${calls.createSkillUrl.length}`;
    mySkillRows.push({
      id, name: payload.name || id, description_zh: payload.description || '', description_en: payload.description || '',
      source: 'custom', category: '', enabled: true,
    });
    return { ok: true, skill: { id, name: payload.name || id, source: 'custom', enabled: true } };
  }
  if (channel === 'skills.createFromDir') {
    calls.createSkillDir.push({ ...payload });
    const id = `created-skill-dir-${calls.createSkillDir.length}`;
    mySkillRows.push({
      id, name: payload.name || id, description_zh: payload.description || '', description_en: payload.description || '',
      source: 'custom', category: '', enabled: true,
    });
    return { ok: true, skill: { id, name: payload.name || id, source: 'custom', enabled: true } };
  }
  if (channel === 'skills.update') {
    calls.updateSkill.push({ ...payload });
    const row = mySkillRows.find(item => item.id === payload.id);
    if (!row) return { ok: false, error: 'skill not found' };
    const updates = payload.updates || {};
    if (typeof updates.name === 'string' && updates.name.trim()) row.name = updates.name.trim();
    if (typeof updates.description === 'string') {
      row.description_zh = updates.description;
      row.description_en = updates.description;
    }
    if (typeof updates.category === 'string') row.category = updates.category;
    return { ok: true, skill: row };
  }
  if (channel === 'agents.create') {
    calls.createAgent.push({ ...payload });
    const id = `created-agent-${calls.createAgent.length}`;
    const agent = {
      agent_id: id, name: payload.name, description_zh: payload.description || '', description_en: payload.description || '',
      source: 'custom', enabled: true, category: payload.category || '', icon: 'bot', color: 'blue',
      runtime: { kind: 'inprocess' },
    };
    myAgents.push(agent);
    return { ok: true, agent };
  }
  if (channel === 'agents.get') {
    calls.agentGet.push({ ...payload });
    const row = [...installedAgentRows(), ...myAgents].find(item => item.agent_id === payload.agent_id);
    if (!row) return { ok: false, error: 'agent not found' };
    return { ok: true, agent: row };
  }
  if (channel === 'agents.update') {
    calls.updateAgent.push({ ...payload });
    const row = myAgents.find(item => item.agent_id === payload.agent_id);
    if (!row) return { ok: false, error: 'agent not found' };
    const updates = payload.updates || {};
    if (typeof updates.name === 'string' && updates.name.trim()) row.name = updates.name.trim();
    if (typeof updates.description === 'string') {
      row.description_zh = updates.description;
      row.description_en = updates.description;
    }
    return { ok: true, agent: row };
  }
  if (channel === 'marketplace.listSkills' || channel === 'marketplace.listAgents') {
    const isSkill = channel === 'marketplace.listSkills';
    (isSkill ? calls.skillList : calls.agentList).push({ ...payload });
    if (catalogFailure) return { ok: false, error: 'catalog unavailable' };
    const rows = filterRows(isSkill ? skillRows : agentRows, payload);
    return { ok: true, ...page(rows, payload) };
  }
  if (channel === 'marketplace.agentInstallPlan') {
    calls.agentPlan.push({ ...payload });
    if (blockAgentPlan) {
      return { ok: true, items: [{ id: 'blocked-skill', kind: 'hub', action: 'blocked_disabled', name: 'Blocked Skill' }], readiness: 'deps_blocked', appUpdateRequired: false, minAppVersion: '' };
    }
    return { ok: true, items: [], readiness: 'ready', appUpdateRequired: false, minAppVersion: '' };
  }
  if (channel === 'marketplace.installSkill' || channel === 'marketplace.installAgent') {
    const isSkill = channel === 'marketplace.installSkill';
    (isSkill ? calls.installSkill : calls.installAgent).push({ ...payload });
    if (nextBlockedInstall && nextBlockedInstall.id === payload.id && payload.acceptSecurityRisk !== true) {
      const blocked = nextBlockedInstall;
      nextBlockedInstall = null;
      return blocked.result;
    }
    if (failNextInstall) {
      failNextInstall = false;
      return { ok: false, error: 'install exploded', code: 'E_TEST' };
    }
    const row = (isSkill ? skillRows : agentRows).find(item => item.id === payload.id);
    if (!row) return { ok: false, error: 'content not found' };
    (isSkill ? installedSkills : installedAgents).set(payload.id, { enabled: true, version: payload.version });
    return { ok: true, id: payload.id };
  }
  if (channel === 'marketplace.uninstallSkill' || channel === 'marketplace.uninstallAgent') {
    const isSkill = channel === 'marketplace.uninstallSkill';
    (isSkill ? calls.uninstallSkill : calls.uninstallAgent).push({ ...payload });
    (isSkill ? installedSkills : installedAgents).delete(payload.id);
    return { ok: true, id: payload.id };
  }
  if (channel === 'skills.setEnabled' || channel === 'agents.setEnabled') {
    const isSkill = channel === 'skills.setEnabled';
    const id = isSkill ? payload.id : payload.agent_id;
    (isSkill ? calls.setSkillEnabled : calls.setAgentEnabled).push({ ...payload });
    if (isSkill) {
      const current = installedSkills.get(id) || mySkillRows.find(row => row.id === id);
      if (!current) return { ok: false, error: 'not installed' };
      current.enabled = payload.enabled === true;
      return { ok: true, enabled: current.enabled };
    }
    const current = installedAgents.get(id);
    if (!current) return { ok: false, error: 'not installed' };
    current.enabled = payload.enabled === true;
    return { ok: true, enabled: current.enabled };
  }
  if (channel === 'packages.action') {
    calls.packageAction.push({ ...payload });
    if (payload.command === 'remove' && payload.name === 'demo-package') {
      for (let i = openSkillRows.length - 1; i >= 0; i -= 1) {
        if (openSkillRows[i].package_name === payload.name) openSkillRows.splice(i, 1);
      }
      return { ok: true, stdout: '' };
    }
    return { ok: false, error: 'package remove failed' };
  }
  if (channel === 'skills.versions.summary') {
    calls.skillVersionsSummary += 1;
    const versions = skillRolledBack
      ? [
        { version: '1.3.0', revisionId: 'rev-3', at: '2026-12-23T11:10:00.000Z', note: 'Rolled back',
          operation: 'rollback', manifestHash: 'd'.repeat(64), rollbackScope: 'full_tree', canRollback: false,
          restoredFromVersion: '1.0.0' },
        { version: '1.2.0', revisionId: 'rev-2', at: '2026-12-23T10:00:00.000Z', note: 'Edited skill metadata',
          operation: 'manual_edit', manifestHash: 'a'.repeat(64), rollbackScope: 'full_tree', canRollback: true },
        { version: '1.0.0', revisionId: 'rev-1', at: '2026-12-22T10:00:00.000Z', note: 'Initial version',
          operation: 'install', manifestHash: 'b'.repeat(64), rollbackScope: 'full_tree', canRollback: false },
      ]
      : [
        { version: '1.2.0', revisionId: 'rev-2', at: '2026-12-23T10:00:00.000Z', note: 'Edited skill metadata',
          operation: 'manual_edit', manifestHash: 'a'.repeat(64), rollbackScope: 'full_tree', canRollback: false },
        { version: '1.0.0', revisionId: 'rev-1', at: '2026-12-22T10:00:00.000Z', note: 'Initial version',
          operation: 'install', manifestHash: 'b'.repeat(64), rollbackScope: 'full_tree', canRollback: true },
      ];
    return {
      ok: true,
      summary: {
        skillId: payload.skillId, version: skillRolledBack ? '1.3.0' : '1.2.0',
        currentRevisionId: skillRolledBack ? 'rev-3' : 'rev-2',
        currentManifestHash: (skillRolledBack ? 'd' : 'a').repeat(64),
        baselineStatus: 'available', versions,
      },
    };
  }
  if (channel === 'skills.versions.diff') {
    calls.skillVersionsDiff.push({ ...payload });
    return {
      ok: true,
      diff: { added: 1, modified: 2, deleted: 0, unchanged: 3, files: [{ path: 'SKILL.md', status: 'modified' }] },
    };
  }
  if (channel === 'skills.versions.rollback.preview') {
    calls.skillRollbackPreview.push({ ...payload });
    return {
      ok: true,
      preview: {
        skillId: payload.skillId, currentVersion: '1.2.0', currentRevisionId: 'rev-2',
        currentManifestHash: 'a'.repeat(64), targetVersion: payload.version,
        targetRevisionId: 'rev-1', targetManifestHash: 'b'.repeat(64), nextVersion: '1.3.0',
        rollbackScope: 'full_tree',
        diff: { added: 1, modified: 2, deleted: 0, unchanged: 3, files: [{ path: 'SKILL.md', status: 'modified' }] },
      },
    };
  }
  if (channel === 'skills.versions.rollback') {
    calls.skillRollback.push({ ...payload });
    if (payload.version !== '1.0.0' || payload.expectedManifestHash !== 'a'.repeat(64)
      || payload.expectedRevisionId !== 'rev-2') return { ok: false, error: 'stale rollback expectation' };
    skillRolledBack = true;
    return { ok: true, result: { version: '1.3.0' } };
  }
  if (channel === 'skills.tree') {
    calls.skillTree += 1;
    return {
      ok: true,
      tree: [
        { name: 'SKILL.md', path: 'SKILL.md', type: 'file', ext: 'md' },
        { name: 'references', path: 'references', type: 'dir', children: [
          { name: 'guide.md', path: 'references/guide.md', type: 'file', ext: 'md' },
        ] },
      ],
    };
  }
  if (channel === 'skills.read') {
    calls.skillRead.push({ ...payload });
    if (payload.source === 'custom' && payload.id === 'my-custom-skill' && payload.file === 'SKILL.md') {
      return { ok: true, content: customSkillFileContent, ext: 'md', path: 'SKILL.md' };
    }
    return { ok: false, error: 'file not found' };
  }
  if (channel === 'skills.writeFile') {
    calls.skillWrite.push({ ...payload });
    if (payload.id === 'my-custom-skill' && payload.file === 'SKILL.md') {
      customSkillFileContent = payload.content;
      return { written: true };
    }
    throw new Error('file write failed');
  }
  if (channel === 'contribution.preflight') {
    calls.contributionPreflight += 1;
    return { identity: { outcome: 'ready' }, components: { ready: true, blocking: [] } };
  }
  if (channel === 'contribution.start') {
    calls.contributionStart.push({ ...payload });
    if (process.argv[3] === 'recheck' && !recheckPassed) {
      return {
        identity: { outcome: 'ready' }, token: 'aaaaaaaaaaaa',
        declarations: { origin: null, terms: null, maintenance: null },
        admission: { outcome: 'blocked', reason: 'instruction_risk' },
        completion: { present: { name: 'My Custom Skill', description: 'Edited skill description', version: '1.0.0' }, missing: [], conflicts: [] },
        preview: null,
      };
    }
    if (process.argv[3] === 'security') {
      // 2026-12-24 真实 Hub: a new Skill has no version and no security-manifest.yaml.
      return {
        identity: { outcome: 'ready' }, token: 'aaaaaaaaaaaa',
        declarations: { origin: null, terms: null, maintenance: null },
        admission: { outcome: 'blocked', reason: 'declaration_absent' },
        completion: {
          present: { name: 'My Custom Skill', description: 'Edited skill description' },
          missing: ['version', 'security_manifest'], conflicts: [],
        },
        preview: null,
      };
    }
    return {
      identity: { outcome: 'ready' }, token: 'aaaaaaaaaaaa',
      declarations: { origin: null, terms: null, maintenance: null },
      admission: { outcome: 'pass' },
      completion: { present: { name: 'My Custom Skill', description: 'Edited skill description' }, missing: ['version'], conflicts: [] },
      preview: null,
    };
  }
  if (channel === 'contribution.complete') {
    calls.contributionComplete.push({ ...payload });
    if (process.argv[3] === 'security') {
      if (!payload.security_declaration) {
        return {
          admission: { outcome: 'blocked', reason: 'declaration_absent' },
          completion: {
            present: { name: payload.name, description: payload.description },
            missing: ['security_manifest'], conflicts: [],
          },
          preview: null,
        };
      }
      return {
        // 2026-12-25 real Hub run: main's renderableAdmission always includes
        // `reason`, and it is null when the outcome is pass. The renderer
        // schema must accept that real envelope rather than only a string.
        admission: { outcome: 'pass', reason: null },
        completion: { present: { name: payload.name, description: payload.description, version: payload.version }, missing: [], conflicts: [] },
        preview: { files: [{ path: 'SKILL.md', size: 123, sha256: 'a'.repeat(64) }], totalBytes: 123, digest: previewDigest },
      };
    }
    return {
      admission: { outcome: 'pass' },
      completion: { present: { name: payload.name, description: payload.description, version: payload.version }, missing: [], conflicts: [] },
      preview: { files: [{ path: 'SKILL.md', size: 123, sha256: 'a'.repeat(64) }], totalBytes: 123, digest: previewDigest },
    };
  }
  if (channel === 'contribution.recheck') {
    calls.contributionRecheck.push({ ...payload });
    if (payload.token !== 'aaaaaaaaaaaa') throw new Error('session not found');
    recheckPassed = true;
    if (process.argv[3] !== 'recheck') previewDigest = 'e'.repeat(64);
    return {
      admission: { outcome: 'pass' },
      completion: { present: { name: 'My Custom Skill', description: 'Edited skill description', version: '1.0.0' }, missing: [], conflicts: [] },
      preview: { files: [{ path: 'SKILL.md', size: 123, sha256: 'a'.repeat(64) }], totalBytes: 123, digest: previewDigest },
    };
  }
  if (channel === 'contribution.declare') {
    calls.contributionDeclare.push({ ...payload });
    return { declarations: { origin: {}, terms: {}, maintenance: {} }, missing: [] };
  }
  if (channel === 'contribution.readFile') {
    calls.contributionReadFile.push({ ...payload });
    if (payload.path === 'SKILL.md') {
      return { content: '# My Custom Skill\nEdited skill description', binary: false, size: 47 };
    }
    return { content: null, binary: true, size: 7 };
  }
  if (channel === 'contribution.confirm') {
    calls.contributionConfirm.push({ ...payload });
    if (payload.token !== 'aaaaaaaaaaaa') return { confirmed: false };
    if (contributionConfirmAttempts === 0) {
      contributionConfirmAttempts = 1;
      previewDigest = 'e'.repeat(64);
      return {
        confirmed: false, reason: 'digest_mismatch',
        preview: { files: [{ path: 'SKILL.md', size: 123, sha256: 'a'.repeat(64) }], totalBytes: 123, digest: previewDigest },
      };
    }
    return { confirmed: payload.digest === previewDigest };
  }
  if (channel === 'contribution.submit') {
    calls.contributionSubmit.push({ ...payload });
    if (payload.target_content_id && payload.replace_confirmed !== true) {
      return { ok: false, reason: 'replacement_confirmation_required' };
    }
    return { ok: true, delivery: 'arrived', result: { submission_id: 'sub_fixture' } };
  }
  if (channel === 'contribution.cancel') {
    calls.contributionCancel.push({ ...payload });
    return { cancelled: true };
  }
  if (channel === 'contribution.mine') {
    calls.contributionMine.push({ ...payload });
    return {
      ok: true, stale: false,
      cache: {
        generated_at: '2026-12-23T10:00:00.000Z',
        last_success_at: '2026-12-23T10:00:00.000Z',
        items: {
          'entry-1': {
            entry_id: 'entry-1', content_id: 'content-1', content_type: 'skill', name: 'My Custom Skill',
            current_published_version: '1.0.0', content_status: 'published', updated_at: '2026-12-23T10:00:00.000Z',
            latest_submission: {
              submission_id: 'sub_fixture', status: contributionSubmissionStatus, version: '1.0.1',
              submitted_at: '2026-12-23T09:00:00.000Z',
            },
          },
          'entry-2': {
            entry_id: 'entry-2', content_id: 'content-2', content_type: 'agent', name: 'Published Agent',
            current_published_version: '2.0.0', content_status: 'published', updated_at: '2026-12-22T10:00:00.000Z',
            ...(publishedWithdrawalRequest ? { withdrawal_request: publishedWithdrawalRequest } : {}),
            latest_submission: {
              submission_id: 'sub_agent_published', status: 'ACCEPTED', version: '2.0.0',
              submitted_at: '2026-12-22T09:00:00.000Z',
            },
          },
        },
      },
    };
  }
  if (channel === 'contribution.withdrawPending') {
    calls.contributionWithdrawPending.push({ ...payload });
    if (payload.submission_id !== 'sub_fixture') return { ok: false, reason: 'not_found' };
    contributionSubmissionStatus = 'WITHDRAWN';
    return { ok: true, result: { submission_id: 'sub_fixture', status: 'WITHDRAWN' } };
  }
  if (channel === 'contribution.requestWithdrawal') {
    calls.contributionWithdrawalRequest.push({ ...payload });
    if (payload.content_id !== 'content-2' || !payload.reason) return { ok: false, reason: 'invalid_reason' };
    publishedWithdrawalRequest = { status: 'PENDING', reason: payload.reason };
    return { ok: true, result: { status: 'PENDING' } };
  }
  if (channel === 'contribution.withdrawalHistory') {
    calls.contributionWithdrawalHistory.push({ ...payload });
    if (payload.content_id !== 'content-2') return { ok: false, reason: 'not_found' };
    return {
      ok: true,
      result: {
        items: publishedWithdrawalRequest ? [{
          request_id: 'wr_fixture', status: publishedWithdrawalRequest.status,
          reason: publishedWithdrawalRequest.reason, requested_at: '2026-12-23T12:00:00.000Z',
        }] : [],
      },
    };
  }
  if (channel === 'contribution.agent.start') {
    calls.agentContributionStart.push({ ...payload });
    if (process.argv[3] === 'security') {
      // 2026-12-24 真实 Hub: a new Agent's default squirrel portrait is not in AGENT_ICONS.
      return {
        identity: { outcome: 'ready' }, token: 'bbbbbbbbbbbb',
        declarations: { origin: null, terms: null, maintenance: null },
        admission: {
          outcome: 'blocked',
          blocking: [{ code: 'AGENT_SCHEMA_INVALID', rule: 'agent.field.invalid', path: 'icon', message: 'Invalid enum value' }],
        },
        preview: null,
        handled: [], bundledSkills: [], hubRefs: [], builtinRefs: [], hints: [], hubRefNames: {},
      };
    }
    return {
      identity: { outcome: 'ready' }, token: 'bbbbbbbbbbbb',
      declarations: { origin: null, terms: null, maintenance: null },
      admission: { outcome: 'pass' },
      preview: { files: [{ path: 'agent.json', size: 42, sha256: 'd'.repeat(64) }], totalBytes: 42, digest: 'c'.repeat(64) },
      hints: [{ kind: 'local_path', file: 'agent.json', line: 1, excerpt: '/Users/example' }],
      bundledSkills: ['private-skill'], hubRefs: [],
    };
  }
  if (channel === 'contribution.agent.confirm') {
    calls.agentContributionConfirm.push({ ...payload });
    if (payload.acknowledge_hints !== true) {
      return { confirmed: false, reason: 'hints_unacknowledged', count: 1 };
    }
    return { confirmed: payload.token === 'bbbbbbbbbbbb' && payload.digest === 'c'.repeat(64) };
  }
  if (channel === 'contribution.agent.submit') {
    calls.agentContributionSubmit.push({ ...payload });
    if (payload.target_content_id && payload.replace_confirmed !== true) {
      return { ok: false, reason: 'replacement_confirmation_required' };
    }
    return { ok: true, delivery: 'arrived', result: { submission_id: 'agent_sub_fixture' } };
  }
  return { ok: false, error: `unsupported isolated channel: ${channel}` };
});

app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, callback) => callback({ cancel: true }));
  load('features/users.ts').activateUser(uid);
  window = new BrowserWindow({ show: false, width: 1280, height: 800, webPreferences: {
    sandbox: true, contextIsolation: true, backgroundThrottling: false,
    preload: path.join(root, 'src/main/preload.js'),
  } });
  const run = code => window.webContents.executeJavaScript(code, true);
  const waitFor = async (label, condition, timeout = 8000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await condition()) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error(`${label} did not settle`);
  };
  const query = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const click = selector => run(`${query(selector)}.click()`);
  const fill = (selector, value) => run(`(() => {
    const field = ${query(selector)};
    const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(field, ${JSON.stringify(value)});
    field.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const choose = (selector, value) => run(`(() => {
    const field = ${query(selector)};
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(field, ${JSON.stringify(value)});
    field.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  const report = { failed: [], passes: [], calls };
  const pass = (label, condition) => { if (condition) report.passes.push(label); else report.failed.push({ label }); };
  async function capture(file) {
    const evidence = process.env.COGSEED_REACT_EVIDENCE_DIR;
    if (!evidence) return;
    fs.mkdirSync(evidence, { recursive: true });
    await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    const image = await window.webContents.capturePage();
    fs.writeFileSync(path.join(evidence, file + '.png'), image.toPNG());
  }
  const stateOf = kind => run(`${query(`[data-marketplace-catalog="${kind}"]`)}?.dataset.marketplaceState || ''`);
  const waitState = (kind, state) => waitFor(`${kind} catalog ${state}`,
    () => run(`${query(`[data-marketplace-catalog="${kind}"]`)}?.dataset.marketplaceState === ${JSON.stringify(state)}`));
  try {
    await window.loadFile(rendererEntry);
    await waitFor('rail', () => run(`Boolean(${query('#bot-account-menu-trigger')})`));
    await openBotModule(run, 'connections');
    await waitFor('connections page', () => run(`Boolean(${query('[data-connections-page]')})`));
    if (process.argv[3] === 'recheck') {
      await click('[data-bot-connections-tab="skills"]');
      await waitFor('skills view switch for recheck', () => run(`Boolean(${query('[data-skills-view="mine"]')})`));
      await click('[data-skills-view="mine"]');
      await waitFor('my skills ready for recheck', () => run(`
        Boolean(${query('[data-my-skill-id="my-custom-skill"]')})`));
      await click('[data-my-skill-id="my-custom-skill"] [data-my-skill-contribute]');
      await waitFor('blocked contribution shown', () => run(`
        Boolean(${query('[data-skill-contribution-blocked]')} && ${query('[data-skill-contribution-retry]')})`));
      pass('a blocked contribution offers recheck of the same staging token',
        calls.contributionStart.length === 1 && calls.contributionRecheck.length === 0);
      await click('[data-skill-contribution-retry]');
      await waitFor('rechecked contribution preview', () => run(`
        Boolean(${query('[data-skill-contribution-preview]')} && ${query('#skill-contribution-form')})`));
      pass('recheck uses contribution.recheck with the same token rather than start/cancel',
        calls.contributionRecheck.length === 1 && calls.contributionRecheck[0].token === 'aaaaaaaaaaaa'
          && calls.contributionStart.length === 1 && calls.contributionCancel.length === 0);
      console.log(JSON.stringify(report));
      process.exit(report.failed.length ? 1 : 0);
      return;
    }
    if (process.argv[3] === 'security') {
      await click('[data-bot-connections-tab="skills"]');
      await waitFor('skills view switch for security', () => run(`Boolean(${query('[data-skills-view="mine"]')})`));
      await click('[data-skills-view="mine"]');
      await waitFor('my skills ready for security', () => run(`
        Boolean(${query('[data-my-skill-id="my-custom-skill"]')})`));
      await click('[data-my-skill-id="my-custom-skill"] [data-my-skill-contribute]');
      await waitFor('security declaration completion shown', () => run(`
        Boolean(${query('[data-skill-contribution-complete-security]')})`));
      pass('missing security_manifest opens the structured completion form instead of a dead end',
        await run(`Boolean(${query('[data-skill-contribution-complete]')})`)
          && await run(`Boolean(${query('[data-skill-contribution-complete-network-access]')})`));
      await fill('[data-skill-contribution-complete-version]', '1.0.0');
      await click('[data-skill-contribution-complete-submit]');
      await waitFor('security answers required error', () => run(`
        Boolean(${query('[data-skill-contribution-error]')})`));
      pass('submitting without security answers never sends contribution.complete',
        calls.contributionComplete.length === 0
          && await run(`(${query('[data-skill-contribution-error]')}?.textContent || '').includes('安全说明')`));
      await choose('[data-skill-contribution-complete-network-access]', 'restricted');
      await choose('[data-skill-contribution-complete-file-access]', 'read_selected');
      await choose('[data-skill-contribution-complete-command-access]', 'declared_tools');
      await choose('[data-skill-contribution-complete-sensitive-data]', 'none');
      await fill('[data-skill-contribution-complete-network-allowlist]', 'api.example.com');
      await fill('[data-skill-contribution-complete-external-tools]', 'git');
      await click('[data-skill-contribution-complete-submit]');
      await waitFor('security declaration preview', () => run(`
        Boolean(${query('[data-skill-contribution-preview]')})`));
      const completed = calls.contributionComplete.at(-1) || {};
      pass('the structured security answers are sent as security_declaration',
        calls.contributionComplete.length === 1
          && completed.token === 'aaaaaaaaaaaa'
          && completed.version === '1.0.0'
          && JSON.stringify(completed.security_declaration) === JSON.stringify({
            network_access: 'restricted', network_allowlist: 'api.example.com',
            file_access: 'read_selected', command_access: 'declared_tools',
            external_tools: 'git', sensitive_data: 'none',
          }));
      await click('[data-skill-contribution-close]');
      await waitFor('security contribution dialog closed', () => run(`!${query('[data-skill-contribution]')}`));

      await click('[data-bot-connections-tab="agents"]');
      await waitFor('agents view after skill security', () => run(`Boolean(${query('[data-agents-view="mine"]')})`));
      await click('[data-agents-view="mine"]');
      await waitFor('my agents ready for blocking display', () => run(`
        Boolean(${query('[data-my-agent-id="my-custom-agent"]')})`));
      await click('[data-my-agent-contribute="my-custom-agent"]');
      await waitFor('blocked agent contribution details', () => run(`
        Boolean(${query('[data-agent-contribution-blocked]')} && ${query('[data-agent-contribution-blocking]')})`));
      pass('blocked agent admission shows the code, field path and localized rule',
        await run(`(${query('[data-agent-contribution-blocking]')}?.textContent || '').includes('AGENT_SCHEMA_INVALID')`)
          && await run(`(${query('[data-agent-contribution-blocking]')}?.textContent || '').includes('icon')`)
          && await run(`(${query('[data-agent-contribution-blocking]')}?.textContent || '').includes('智能体有字段取值不合法')`));
      await click('[data-agent-contribution-close]');
      await waitFor('blocked agent dialog closed', () => run(`!${query('[data-agent-contribution]')}`));
      console.log(JSON.stringify(report));
      process.exit(report.failed.length ? 1 : 0);
      return;
    }
    await click('[data-bot-connections-tab="skills"]');
    await waitFor('skill catalog mounted', () => run(`Boolean(${query('[data-marketplace-catalog="skill"]')})`));
    await waitState('skill', 'ready');
    await capture('01-s4-platform-skill-catalog');
    if (process.argv[3] === 'override') {
      nextBlockedInstall = {
        id: 'hub-skill-beta',
        result: {
          ok: false, error: 'Quality validation rejected skill hub-skill-beta (untrusted_script: Remove the inline script)',
          qualityReport: {
            ok: false,
            violations: [{ rule: 'untrusted_script', level: 'EXTREME', suggested_fix: 'Remove the inline script' }],
          },
        },
      };
      await click('[data-marketplace-install="hub-skill-beta"]');
      await waitFor('quality override dialog', () => run(`
        Boolean(${query('[data-marketplace-override-confirm]')})`));
      pass('quality-blocked install offers explicit override instead of silently failing',
        await run(`(${query('[data-contacts-dialog]')}?.textContent || '').includes('Beta Skill')`)
          && calls.installSkill.at(-1).id === 'hub-skill-beta'
          && calls.installSkill.at(-1).acceptSecurityRisk !== true);
      await click('[data-marketplace-override-confirm]');
      await waitFor('skill installed after quality override', () => run(`
        ${query('[data-marketplace-id="hub-skill-beta"]')}?.dataset.marketplaceInstalled === 'true'`));
      pass('confirming a quality override retries with acceptSecurityRisk',
        calls.installSkill.at(-1).acceptSecurityRisk === true
          && calls.installSkill.at(-1).id === 'hub-skill-beta');
      nextBlockedInstall = {
        id: 'hub-skill-alpha',
        result: {
          ok: false, error: 'Security scan rejected skill Alpha Skill (EXFILTRATION)',
          securityBlocked: true, securityOverridable: true, securityRuleIds: ['EXFILTRATION'],
          securityScan: { outcome: 'blocked' },
        },
      };
      await click('[data-marketplace-install="hub-skill-alpha"]');
      await waitFor('security override dialog', () => run(`
        Boolean(${query('[data-marketplace-override-confirm]')})`));
      pass('security-blocked install shows the risky rule and requires confirmation',
        await run(`(${query('[data-contacts-dialog]')}?.textContent || '').includes('EXFILTRATION')`));
      await click('[data-marketplace-override-confirm]');
      await waitFor('skill installed after security override', () => run(`
        ${query('[data-marketplace-id="hub-skill-alpha"]')}?.dataset.marketplaceInstalled === 'true'`));
      pass('confirming a security override retries with acceptSecurityRisk',
        calls.installSkill.at(-1).acceptSecurityRisk === true
          && calls.installSkill.at(-1).id === 'hub-skill-alpha');
      console.log(JSON.stringify(report));
      process.exit(report.failed.length ? 1 : 0);
      return;
    }
    pass('platform skill list shows both catalog rows', await run(`
      Boolean(${query('[data-marketplace-id="hub-skill-alpha"]')})
        && Boolean(${query('[data-marketplace-id="hub-skill-beta"]')})`));
    pass('catalog requests start at page 1 with 50 rows', calls.skillList.length > 0
      && calls.skillList[0].page === 1 && calls.skillList[0].size === 50);
    pass('opening the catalog asks main to run its frequency-gated reconcile check', calls.requestCheck > 0);

    failNextInstall = true;
    await click('[data-marketplace-install="hub-skill-alpha"]');
    await waitFor('install failure', () => run(`
      Boolean(${query('[data-marketplace-operation-error="hub-skill-alpha"]')})`));
    pass('a failed install shows its reason and stays installable', await run(`
      ${query('[data-marketplace-operation-error="hub-skill-alpha"]')}.textContent.includes('install exploded')
        && Boolean(${query('[data-marketplace-install="hub-skill-alpha"]')})`));
    await click('[data-marketplace-install="hub-skill-alpha"]');
    await waitFor('skill installed after retry', () => run(`
      ${query('[data-marketplace-id="hub-skill-alpha"]')}?.dataset.marketplaceInstalled === 'true'`));
    pass('install sends the canonical marketplace.installSkill payload', calls.installSkill.length === 2
      && calls.installSkill[1].id === 'hub-skill-alpha'
      && calls.installSkill[1].name === 'Alpha Skill'
      && calls.installSkill[1].version === '1.2.0'
      && calls.installSkill[1].published_at === 1764547200000);
    pass('the local skills list reloads after an install',
      await run(`(${query('[data-skills]')}.textContent || '').includes('Alpha Skill')`));

    await click('[data-marketplace-open="hub-skill-alpha"]');
    await waitFor('installed skill detail', () => run(`
      Boolean(${query('[data-contacts-dialog]')})
        && Boolean(${query('[data-marketplace-detail-toggle="disable"]')})`));
    await capture('02-s1-installed-skill-detail');
    await click('[data-marketplace-detail-toggle="disable"]');
    await waitFor('skill disabled state', () => run(`
      ${query('[data-marketplace-id="hub-skill-alpha"]')}?.dataset.marketplaceEnabled === 'false'
        && Boolean(${query('[data-marketplace-detail-toggle="enable"]')})`));
    pass('disabling uses skills.setEnabled and reads back the new state',
      calls.setSkillEnabled.length === 1 && calls.setSkillEnabled[0].enabled === false);
    await click('[data-marketplace-detail-toggle="enable"]');
    await waitFor('skill re-enabled state', () => run(`
      ${query('[data-marketplace-id="hub-skill-alpha"]')}?.dataset.marketplaceEnabled === 'true'`));
    pass('re-enabling uses skills.setEnabled', calls.setSkillEnabled.length === 2
      && calls.setSkillEnabled[1].enabled === true);

    installedSkills.get('hub-skill-alpha').version = '1.0.0';
    await click('[data-contacts-dialog] [data-marketplace-detail-close]');
    await waitFor('detail dialog closed', () => run(`!${query('[data-contacts-dialog]')}`));
    await click('[data-marketplace-catalog="skill"] [data-marketplace-refresh]');
    await waitState('skill', 'ready');
    await waitFor('skill update offered', () => run(`
      ${query('[data-marketplace-id="hub-skill-alpha"]')}?.dataset.marketplaceUpdate === 'true'
        && Boolean(${query('[data-marketplace-update="hub-skill-alpha"]')})`));
    await click('[data-marketplace-update="hub-skill-alpha"]');
    await waitFor('skill updated', () => run(`
      ${query('[data-marketplace-id="hub-skill-alpha"]')}?.dataset.marketplaceUpdate === 'false'
        && ${query('[data-marketplace-id="hub-skill-alpha"]')}?.dataset.marketplaceInstalled === 'true'`));
    pass('updating goes through the same install channel', calls.installSkill.length === 3
      && calls.installSkill[2].id === 'hub-skill-alpha');

    await click('[data-marketplace-open="hub-skill-alpha"]');
    await waitFor('detail uninstall action', () => run(`Boolean(${query('[data-marketplace-detail-uninstall]')})`));
    await click('[data-marketplace-detail-uninstall]');
    await waitFor('skill uninstalled', () => run(`
      ${query('[data-marketplace-id="hub-skill-alpha"]')}?.dataset.marketplaceInstalled === 'false'
        && Boolean(${query('[data-marketplace-install="hub-skill-alpha"]')})`));
    pass('uninstall uses the marketplace uninstall channel and restores install', calls.uninstallSkill.length === 1
      && calls.uninstallSkill[0].id === 'hub-skill-alpha');
    await click('[data-contacts-dialog] [data-marketplace-detail-close]');
    await waitFor('detail dialog closed after uninstall', () => run(`!${query('[data-contacts-dialog]')}`));

    await click('[data-marketplace-catalog="skill"] [data-marketplace-category="writing"]');
    await waitFor('category filter', () => run(`
      ${query('[data-marketplace-catalog="skill"]')}?.dataset.marketplaceState === 'ready'
        && !!${query('[data-marketplace-id="hub-skill-beta"]')}
        && !${query('[data-marketplace-id="hub-skill-alpha"]')}`));
    pass('category filter is sent to the existing list channel', calls.skillList.some(row => row.category === 'writing'));

    await click('[data-marketplace-catalog="skill"] [data-marketplace-category=""]');
    await waitState('skill', 'ready');
    await run(`(() => {
      const input = ${query('[data-marketplace-catalog="skill"] [data-marketplace-search]')};
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'Beta');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitFor('search filter', () => run(`
      ${query('[data-marketplace-catalog="skill"]')}?.dataset.marketplaceState === 'ready'
        && !!${query('[data-marketplace-id="hub-skill-beta"]')}
        && !${query('[data-marketplace-id="hub-skill-alpha"]')}`));
    pass('search term is sent to the existing list channel', calls.skillList.some(row => row.q === 'Beta'));

    await run(`(() => {
      const input = ${query('[data-marketplace-catalog="skill"] [data-marketplace-search]')};
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'no-such-skill');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitFor('empty search state', () => run(`
      ${query('[data-marketplace-catalog="skill"]')}?.dataset.marketplaceState === 'ready'
        && Boolean(${query('[data-marketplace-catalog="skill"] [data-marketplace-empty]')})`));
    pass('empty search state offers to clear the filter', await run(`
      Boolean(${query('[data-marketplace-catalog="skill"] [data-marketplace-clear]')})`));
    await click('[data-marketplace-catalog="skill"] [data-marketplace-clear]');
    await waitState('skill', 'ready');
    await waitFor('search reset', () => run(`Boolean(${query('[data-marketplace-id="hub-skill-alpha"]')})`));

    await click('[data-marketplace-open="hub-skill-beta"]');
    await waitFor('skill detail dialog', () => run(`
      Boolean(${query('[data-contacts-dialog]')})
        && document.querySelector('[data-contacts-dialog]').textContent.includes('Beta Skill')`));
    pass('detail dialog shows description, tags, does and examples', await run(`
      (() => {
        const text = ${query('[data-contacts-dialog]')}.textContent;
        return text.includes('润色一段文字') && text.includes('文案') && text.includes('润色文字')
          && text.includes('润色一段文字');
      })()`));
    window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    await waitFor('Escape closes the detail dialog', () => run(`!${query('[data-contacts-dialog]')}`));

    await run(`(() => {
      const input = ${query('[data-marketplace-catalog="skill"] [data-marketplace-search]')};
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, '');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitState('skill', 'ready');

    catalogFailure = true;
    await click('[data-marketplace-catalog="skill"] [data-marketplace-refresh]');
    await waitState('skill', 'error');
    pass('catalog failure is visible and retryable', await run(`
      ${query('[data-marketplace-catalog="skill"]')}.textContent.includes('catalog unavailable')
        && Boolean(${query('[data-marketplace-catalog="skill"] [data-marketplace-retry]')})`));
    catalogFailure = false;
    await click('[data-marketplace-catalog="skill"] [data-marketplace-retry]');
    await waitState('skill', 'ready');

    account = { signed_in: false, release_enabled: true, hub_reachable: true };
    await click('[data-marketplace-catalog="skill"] [data-marketplace-refresh]');
    await waitState('skill', 'signed-out');
    pass('signed-out state shows the login hint without dropping the tab', await run(`
      ${query('[data-marketplace-catalog="skill"]')}.textContent.includes('登录后查看更多平台内容')`));
    account = { signed_in: true, release_enabled: true, hub_reachable: true };

    await click('[data-bot-connections-tab="agents"]');
    await waitFor('agent catalog mounted', () => run(`Boolean(${query('[data-marketplace-catalog="agent"]')})`));
    await waitState('agent', 'ready');
    pass('agent catalog lists hub agents', await run(`Boolean(${query('[data-marketplace-id="hub-agent-alpha"]')})`));
    await capture('03-s4-platform-agent-catalog');
    await click('[data-marketplace-open="hub-agent-alpha"]');
    await waitFor('agent detail dialog', () => run(`
      Boolean(${query('[data-contacts-dialog]')})
        && document.querySelector('[data-contacts-dialog]').textContent.includes('Alpha Agent')`));
    await capture('04-s4-platform-agent-detail');
    pass('agent detail lists the skills it will use', await run(`
      document.querySelector('[data-contacts-dialog]').textContent.includes('invoice-ocr')
        && document.querySelector('[data-contacts-dialog]').textContent.includes('coding')`));
    await run(`document.querySelector('[data-contacts-dialog]')?.querySelector('[data-marketplace-detail-close]')?.click()`);
    await waitFor('detail close button', () => run(`!${query('[data-contacts-dialog]')}`));

    await click('[data-marketplace-install="hub-agent-alpha"]');
    await waitFor('agent installed state', () => run(`
      ${query('[data-marketplace-id="hub-agent-alpha"]')}?.dataset.marketplaceInstalled === 'true'`));
    pass('agent install previews its dependency plan before installing', calls.agentPlan.length === 1
      && calls.installAgent.length === 1 && calls.installAgent[0].id === 'hub-agent-alpha');
    await waitFor('refreshed installed agent list', () => run(`
      Boolean(${query('[data-connection-agent-id="hub-agent-alpha"]')})`));
    pass('the installed agent appears in the existing local agent list', true);

    await click('[data-marketplace-open="hub-agent-alpha"]');
    await waitFor('installed agent detail actions', () => run(`
      Boolean(${query('[data-marketplace-detail-toggle="disable"]')})`));
    await click('[data-marketplace-detail-toggle="disable"]');
    await waitFor('agent disabled state', () => run(`
      ${query('[data-marketplace-id="hub-agent-alpha"]')}?.dataset.marketplaceEnabled === 'false'`));
    pass('disabling an agent uses agents.setEnabled', calls.setAgentEnabled.length === 1
      && calls.setAgentEnabled[0].agent_id === 'hub-agent-alpha' && calls.setAgentEnabled[0].enabled === false);
    await click('[data-marketplace-detail-uninstall]');
    await waitFor('agent uninstalled', () => run(`
      ${query('[data-marketplace-id="hub-agent-alpha"]')}?.dataset.marketplaceInstalled === 'false'`));
    pass('agent uninstall uses the marketplace uninstall channel', calls.uninstallAgent.length === 1
      && calls.uninstallAgent[0].id === 'hub-agent-alpha');
    await click('[data-contacts-dialog] [data-marketplace-detail-close]');
    await waitFor('agent detail closed after uninstall', () => run(`!${query('[data-contacts-dialog]')}`));

    blockAgentPlan = true;
    await click('[data-marketplace-install="hub-agent-alpha"]');
    await waitFor('blocked agent plan shown', () => run(`
      Boolean(${query('[data-marketplace-operation-error="hub-agent-alpha"]')})`));
    pass('a blocked agent dependency is shown without calling install', await run(`
      ${query('[data-marketplace-operation-error="hub-agent-alpha"]')}.textContent.includes('这个智能体现在无法安装')
        && ${query('[data-marketplace-operation-error="hub-agent-alpha"]')}.textContent.includes('Blocked Skill')`)
      && calls.installAgent.length === 1);
    blockAgentPlan = false;

    // M3: My / Installed subviews.
    await click('[data-agents-view="mine"]');
    await waitFor('my agents view', () => run(`Boolean(${query('[data-my-agent-id="my-custom-agent"]')})`));
    await capture('06-s4-my-agents');
    pass('agent "mine" only lists user-created agents', await run(`
      Boolean(${query('[data-my-agent-id="my-custom-agent"]')})
        && !${query('[data-my-agent-id="hub-agent-alpha"]')}
        && !${query('[data-marketplace-id="hub-agent-alpha"]')}`));
    await click('[data-my-agents-create]');
    await waitFor('create agent dialog', () => run(`Boolean(${query('#my-agent-create-form')})`));
    await fill('[data-my-agent-create-name]', 'Created Agent');
    await fill('[data-my-agent-create-description]', 'Created from the My agents view');
    await click('[data-my-agent-create-submit]');
    await waitFor('created agent in my agents', () => run(`Boolean(${query('[data-my-agent-id="created-agent-1"]')})`));
    await waitFor('create agent dialog closed', () => run(`!${query('[data-contacts-dialog]')}`));
    pass('creating an agent uses agents.create and refreshes the list', calls.createAgent.length === 1
      && calls.createAgent[0].name === 'Created Agent'
      && calls.createAgent[0].description === 'Created from the My agents view');
    await click('[data-agents-view="installed"]');
    await waitFor('installed agents empty state', () => run(`Boolean(${query('[data-installed-agents-empty]')})`));
    pass('installed agents view excludes custom agents', await run(`
      !${query('[data-installed-agent-id="my-custom-agent"]')}`));
    await click('[data-agents-view="all"]');
    await waitState('agent', 'ready');
    await click('[data-marketplace-install="hub-agent-alpha"]');
    await waitFor('agent installed for the installed view', () => run(`
      ${query('[data-marketplace-id="hub-agent-alpha"]')}?.dataset.marketplaceInstalled === 'true'`));
    installedAgents.get('hub-agent-alpha').version = '1.0.0';
    await click('[data-agents-view="installed"]');
    await waitFor('installed agent row', () => run(`Boolean(${query('[data-installed-agent-id="hub-agent-alpha"]')})`));
    await waitFor('installed agent update detected', () => run(`
      ${query('[data-installed-agent-id="hub-agent-alpha"]')}?.dataset.installedAgentUpdate === 'true'`));
    await capture('05-s1-installed-agents');
    pass('installed agents view shows a summary and status filters', await run(`
      (${query('[data-installed-agents-summary]')}?.textContent || '').includes('1 个从平台安装的智能体')
        && Boolean(${query('[data-installed-agents-filter="update"]')})
        && Boolean(${query('[data-installed-agents-filter="off"]')})
        && ${query('[data-installed-agents] .connections-toolbar')}?.firstElementChild?.matches('.react-shared-field')`));
    await fill('[data-installed-agents-search]', 'no-such-agent');
    await waitFor('installed agents search no match', () => run(`
      Boolean(${query('[data-installed-agents-no-match]')})`));
    await click('[data-installed-agents-clear]');
    await waitFor('installed agents search cleared', () => run(`
      Boolean(${query('[data-installed-agent-id="hub-agent-alpha"]')})`));
    await click('[data-installed-agents-filter="update"]');
    await waitFor('installed agents update filter shows the agent', () => run(`
      Boolean(${query('[data-installed-agent-id="hub-agent-alpha"]')})`));
    await click('[data-installed-agent-toggle="hub-agent-alpha"]');
    await waitFor('installed agent disabled', () => run(`
      ${query('[data-installed-agent-id="hub-agent-alpha"]')}?.dataset.installedAgentEnabled === 'false'`));
    pass('the installed agent view toggles enable state through agents.setEnabled',
      calls.setAgentEnabled.length === 2 && calls.setAgentEnabled[1].agent_id === 'hub-agent-alpha'
        && calls.setAgentEnabled[1].enabled === false);
    await click('[data-installed-agents-filter="off"]');
    await waitFor('installed agents off filter shows the disabled agent', () => run(`
      Boolean(${query('[data-installed-agent-id="hub-agent-alpha"]')})`));
    await click('[data-installed-agent-uninstall="hub-agent-alpha"]');
    await waitFor('installed agents empty after uninstall', () => run(`
      Boolean(${query('[data-installed-agents-empty]')})`));
    pass('the installed agent view uninstalls through marketplace.uninstallAgent',
      calls.uninstallAgent.length === 2 && calls.uninstallAgent[1].id === 'hub-agent-alpha');

    await click('[data-bot-connections-tab="skills"]');
    await waitFor('skill view switch', () => run(`Boolean(${query('[data-skills-view="mine"]')})`));
    await click('[data-skills-view="mine"]');
    await waitFor('my skills loaded', () => run(`Boolean(${query('[data-my-skill-id="my-custom-skill"]')})`));
    await capture('07-s4-my-skills');
    pass('my skills removes the duplicate eyebrow and exposes the shared search/filter toolbar', await run(`
      !${query('[data-my-skills] .eyebrow')}
        && Boolean(${query('[data-my-skills] .connections-toolbar .react-shared-field')})
        && Boolean(${query('[data-my-skills-search]')})`));
    pass('my skills actions use shared buttons', await run(`
      [...document.querySelectorAll('[data-my-skills] button')].every(button =>
        button.matches('.ui-button, .ui-icon-button, .ui-segmented-control > button'))`));
    await fill('[data-my-skills-search]', 'no-such-skill');
    await waitFor('my skills search no match', () => run(`Boolean(${query('[data-my-skills-no-match]')})`));
    await click('[data-my-skills-clear]');
    await waitFor('my skills search cleared', () => run(`Boolean(${query('[data-my-skill-id="my-custom-skill"]')})`));
    pass('my skills shows custom and local-existing skills', await run(`
      ${query('[data-my-skill-id="my-custom-skill"]')}?.dataset.mySkillOrigin === 'custom'
        && Boolean(${query('[data-my-skill-id="global-skill"]')})
        && Boolean(${query('[data-my-skill-id="package-skill"]')})`));
    await click('[data-my-skills-create]');
    await waitFor('create skill dialog', () => run(`Boolean(${query('#my-skill-create-form')})`));
    await fill('[data-my-skill-create-name]', 'created-skill');
    await fill('[data-my-skill-create-description]', 'Created from the My skills view');
    await fill('[data-my-skill-create-category]', 'office');
    await click('[data-my-skill-create-submit]');
    await waitFor('created skill in my skills', () => run(`Boolean(${query('[data-my-skill-id="created-skill-1"]')})`));
    await waitFor('create skill dialog closed', () => run(`!${query('[data-contacts-dialog]')}`));
    pass('creating a skill uses skills.create and reloads my skills', calls.createSkill.length === 1
      && calls.createSkill[0].name === 'created-skill'
      && calls.createSkill[0].description === 'Created from the My skills view'
      && calls.createSkill[0].category === 'office');
    await click('[data-my-skills-create]');
    await waitFor('create skill dialog for URL import', () => run(`Boolean(${query('#my-skill-create-form')})`));
    await click('[data-my-skill-create-mode="url"]');
    await waitFor('URL import field shown', () => run(`Boolean(${query('[data-my-skill-create-url]')})`));
    await fill('[data-my-skill-create-name]', 'url-skill');
    await fill('[data-my-skill-create-url]', 'https://example.invalid/skill.md');
    await fill('[data-my-skill-create-description]', 'Imported from URL');
    await click('[data-my-skill-create-submit]');
    await waitFor('URL-imported skill in my skills', () => run(`
      Boolean(${query('[data-my-skill-id="created-skill-url-1"]')})`));
    await waitFor('URL import dialog closed', () => run(`!${query('[data-contacts-dialog]')}`));
    pass('URL import uses skills.createFromUrl and reloads my skills', calls.createSkillUrl.length === 1
      && calls.createSkillUrl[0].url === 'https://example.invalid/skill.md'
      && calls.createSkillUrl[0].name === 'url-skill');
    await click('[data-my-skills-create]');
    await waitFor('create skill dialog for directory import', () => run(`Boolean(${query('#my-skill-create-form')})`));
    await click('[data-my-skill-create-mode="dir"]');
    await waitFor('directory import field shown', () => run(`Boolean(${query('[data-my-skill-create-dir]')})`));
    await click('[data-my-skill-create-dir-pick]');
    await waitFor('directory picker result shown', () => run(`
      ${query('[data-my-skill-create-dir]')}?.value === '/tmp/synthetic-skill-dir'`));
    await fill('[data-my-skill-create-name]', 'dir-skill');
    await click('[data-my-skill-create-submit]');
    await waitFor('directory-imported skill in my skills', () => run(`
      Boolean(${query('[data-my-skill-id="created-skill-dir-1"]')})`));
    await waitFor('directory import dialog closed', () => run(`!${query('[data-contacts-dialog]')}`));
    pass('directory import picks a folder and calls skills.createFromDir', calls.pickSkillDir === 1
      && calls.createSkillDir.length === 1 && calls.createSkillDir[0].srcDir === '/tmp/synthetic-skill-dir'
      && calls.createSkillDir[0].name === 'dir-skill');
    await click('[data-my-skill-id="my-custom-skill"] [data-my-skill-edit]');
    await waitFor('skill edit dialog', () => run(`Boolean(${query('#my-skill-edit-form')})`));
    await fill('[data-my-skill-edit-description]', 'Edited skill description');
    await fill('[data-my-skill-edit-category]', 'writing');
    await click('[data-my-skill-edit-submit]');
    await waitFor('edited skill metadata shown', () => run(`
      (${query('[data-my-skill-id="my-custom-skill"]')}?.textContent || '').includes('Edited skill description')`));
    await waitFor('skill edit dialog closed', () => run(`!${query('[data-contacts-dialog]')}`));
    pass('editing a skill uses skills.update and reloads my skills', calls.updateSkill.length === 1
      && calls.updateSkill[0].id === 'my-custom-skill'
      && calls.updateSkill[0].updates.description === 'Edited skill description'
      && calls.updateSkill[0].updates.category === 'writing');
    await click('[data-my-skill-id="my-custom-skill"] [data-my-skill-files]');
    await waitFor('skill file editor loaded', () => run(`
      Boolean(${query('[data-skill-files]')} && ${query('[data-skill-file-content]')}?.value.includes('Initial content'))`));
    pass('skill file editor lists and loads the custom skill files', await run(`
      Boolean(${query('[data-skill-file="references/guide.md"]')})`)
      && calls.skillTree === 1 && calls.skillRead[0].source === 'custom'
      && calls.skillRead[0].file === 'SKILL.md');
    await fill('[data-skill-file-content]', 'Edited SKILL.md body\n');
    await click('[data-skill-file-save]');
    await waitFor('skill file saved', () => run(`Boolean(${query('[data-skill-file-saved]')})`));
    pass('saving a skill file calls skills.writeFile with the edited content',
      calls.skillWrite.length === 1 && calls.skillWrite[0].id === 'my-custom-skill'
        && calls.skillWrite[0].file === 'SKILL.md' && calls.skillWrite[0].content === 'Edited SKILL.md body\n');
    await click('[data-skill-files-close]');
    await waitFor('skill file editor closed', () => run(`!${query('[data-skill-files]')}`));
    await click('[data-my-skill-id="my-custom-skill"] [data-my-skill-versions]');
    await waitFor('skill version history', () => run(`
      Boolean(${query('[data-skill-version="1.2.0"]')} && ${query('[data-skill-version-rollback="1.0.0"]')})`));
    pass('skill version history shows the current version and rollbackable entries',
      await run(`(${query('[data-skill-version-current]')}?.textContent || '').includes('1.2.0')`)
        && await run(`Boolean(${query('[data-skill-version="1.0.0"] [data-skill-version-rollback]')})`)
        && await run(`!${query('[data-skill-version="1.2.0"] [data-skill-version-rollback]')}`));
    await click('[data-skill-version-diff="1.0.0"]');
    await waitFor('skill version diff', () => run(`
      Boolean(${query('[data-skill-version-diff-view="1.0.0"]')})`));
    pass('viewing a version diff uses skills.versions.diff', calls.skillVersionsDiff.length === 1
      && calls.skillVersionsDiff[0].fromVersion === '1.2.0' && calls.skillVersionsDiff[0].toVersion === '1.0.0');
    await click('[data-skill-version-rollback="1.0.0"]');
    await waitFor('skill rollback preview', () => run(`
      Boolean(${query('[data-skill-version-preview]')})`));
    pass('rollback preview requests the selected version', calls.skillRollbackPreview.length === 1
      && calls.skillRollbackPreview[0].skillId === 'my-custom-skill'
      && calls.skillRollbackPreview[0].version === '1.0.0');
    await click('[data-skill-version-confirm]');
    await waitFor('skill rolled back', () => run(`
      (${query('[data-skill-version-notice]')}?.textContent || '').includes('1.0.0')
        && ${query('[data-skill-version-current]')}?.textContent.includes('1.3.0')`));
    pass('confirming rollback sends current manifest and revision expectations', calls.skillRollback.length === 1
      && calls.skillRollback[0].version === '1.0.0'
      && calls.skillRollback[0].expectedManifestHash === 'a'.repeat(64)
      && calls.skillRollback[0].expectedRevisionId === 'rev-2');
    await click('[data-skill-versions-close]');
    await waitFor('skill version dialog closed', () => run(`!${query('[data-skill-versions]')}`));
    await click('[data-my-skill-id="my-custom-skill"] [data-my-skill-contribute]');
    await waitFor('contribution metadata completion', () => run(`
      Boolean(${query('[data-skill-contribution-complete]')})`));
    pass('missing skill metadata opens completion with existing values prefilled', await run(`
      ${query('[data-skill-contribution-complete-name]')}?.value === 'My Custom Skill'
        && ${query('[data-skill-contribution-complete-description]')}?.value === 'Edited skill description'
        && ${query('[data-skill-contribution-complete-version]')}?.value === ''`));
    await fill('[data-skill-contribution-complete-version]', '1.0.0');
    await click('[data-skill-contribution-complete-submit]');
    await waitFor('contribution preview after metadata', () => run(`
      Boolean(${query('[data-skill-contribution-preview]')} && ${query('#skill-contribution-form')})`));
    await capture('08-s2-skill-contribution');
    pass('completing metadata re-evaluates the staging copy and reaches preview',
      calls.contributionComplete.length === 1 && calls.contributionComplete[0].token === 'aaaaaaaaaaaa'
        && calls.contributionComplete[0].version === '1.0.0'
        && calls.contributionComplete[0].name === 'My Custom Skill'
        && calls.contributionComplete[0].security_declaration === undefined);
    pass('contribution preview and declaration form show for a custom skill', await run(`
      ${query('[data-skill-contribution-preview]')}.textContent.includes('SKILL.md')`));
    await click('[data-contribution-file="SKILL.md"]');
    await waitFor('contribution preview file content', () => run(`
      (${query('[data-contribution-file-preview]')}?.textContent || '').includes('# My Custom Skill')`));
    pass('contribution preview opens one file read-only using the preview token',
      calls.contributionReadFile.length === 1
        && calls.contributionReadFile[0].token === 'aaaaaaaaaaaa'
        && calls.contributionReadFile[0].path === 'SKILL.md');
    await click('[data-skill-contribution-close]');
    await waitFor('contribution dialog closed', () => run(`!${query('[data-skill-contribution]')}`));
    await waitFor('contribution session cancelled', async () => calls.contributionCancel.length === 1);
    pass('closing an unsubmitted contribution cancels its staging session',
      calls.contributionCancel[0].token === 'aaaaaaaaaaaa');
    await click('[data-my-skill-id="my-custom-skill"] [data-my-skill-contribute]');
    await waitFor('contribution metadata completion reopened', () => run(`
      Boolean(${query('[data-skill-contribution-complete]')})`));
    await fill('[data-skill-contribution-complete-version]', '1.0.0');
    await click('[data-skill-contribution-complete-submit]');
    await waitFor('contribution preview reopened', () => run(`
      Boolean(${query('[data-skill-contribution-preview]')} && ${query('#skill-contribution-form')})`));
    await click('[data-skill-contribution-terms]');
    await click('[data-skill-contribution-maintenance]');
    await click('[data-skill-contribution-submit]');
    await waitFor('snapshot changed after confirm', () => run(`
      Boolean(${query('[data-skill-contribution-error]')})`));
    pass('digest mismatch rechecks the staging copy before another confirmation',
      calls.contributionConfirm.length === 1 && calls.contributionConfirm[0].digest === 'b'.repeat(64)
        && calls.contributionRecheck.length === 1 && calls.contributionRecheck[0].token === 'aaaaaaaaaaaa');
    await click('[data-skill-contribution-submit]');
    await waitFor('contribution submitted', () => run(`Boolean(${query('[data-skill-contribution-submitted]')})`));
    pass('declarations, confirm and submit use the preview digest and token',
      calls.contributionPreflight >= 2 && calls.contributionStart.length === 2
        && calls.contributionStart[1].skill_id === 'my-custom-skill'
        && calls.contributionDeclare.map(call => call.kind).join(',') === 'origin,terms,maintenance,origin,terms,maintenance'
        && calls.contributionConfirm.length === 2
        && calls.contributionConfirm[0].token === 'aaaaaaaaaaaa' && calls.contributionConfirm[0].digest === 'b'.repeat(64)
        && calls.contributionConfirm[1].digest === 'e'.repeat(64)
        && calls.contributionSubmit[0].token === 'aaaaaaaaaaaa');
    await click('[data-skill-contribution-close]');
    await waitFor('submitted contribution dialog closed', () => run(`!${query('[data-skill-contribution]')}`));
    await click('[data-my-skills-contributions]');
    await waitFor('my contributions list', () => run(`
      Boolean(${query('[data-my-contributions]')})
        && (${query('[data-my-contribution-id="entry-1"]')}?.textContent || '').includes('My Custom Skill')`));
    await capture('09-s2-my-contributions');
    pass('my contributions dialog shows the pending submission status', await run(`
      (${query('[data-my-contribution-id="entry-1"]')}?.textContent || '').includes('待审核')
        && Boolean(${query('[data-contribution-withdraw-pending="sub_fixture"]')})`));
    await click('[data-contribution-withdraw-pending="sub_fixture"]');
    await waitFor('withdraw contribution confirmation', () => run(`
      Boolean(${query('[data-contribution-withdraw-confirm]')})`));
    await click('[data-contribution-withdraw-confirm]');
    await waitFor('withdraw contribution response', async () => calls.contributionWithdrawPending.length === 1);
    await waitFor('withdrawn contribution status shown', () => run(`
      (${query('[data-my-contribution-id="entry-1"]')}?.textContent || '').includes('已撤回')`));
    pass('withdrawing a pending contribution uses its submission id and reloads the list',
      calls.contributionWithdrawPending[0].submission_id === 'sub_fixture'
        && calls.contributionMine.length >= 2);
    await click('[data-my-contributions-type="agent"]');
    await waitFor('my contributions type filter', () => run(`
      Boolean(${query('[data-my-contribution-id="entry-2"]')})
        && !${query('[data-my-contribution-id="entry-1"]')}`));
    pass('my contributions type filter shows only agent contributions', await run(`
      (${query('[data-my-contribution-id="entry-2"]')}?.textContent || '').includes('Published Agent')`));
    await click('[data-my-contributions-type="all"]');
    await fill('[data-my-contributions-search]', 'Published Agent');
    await waitFor('my contributions search', () => run(`
      Boolean(${query('[data-my-contribution-id="entry-2"]')})
        && !${query('[data-my-contribution-id="entry-1"]')}`));
    pass('my contributions search filters by title', true);
    await fill('[data-my-contributions-search]', '');
    await waitFor('my contributions search cleared', () => run(`
      Boolean(${query('[data-my-contribution-id="entry-1"]')})`));
    await click('[data-my-contributions-filter="pending"]');
    await waitFor('my contributions pending filter no match', () => run(`
      Boolean(${query('[data-my-contributions-no-match]')})`));
    await click('[data-my-contributions-filter="all"]');
    await waitFor('my contributions all rows restored', () => run(`
      Boolean(${query('[data-my-contribution-id="entry-2"]')})`));
    await click('[data-my-contribution-detail="entry-2"]');
    await waitFor('my contribution detail', () => run(`
      Boolean(${query('[data-my-contribution-detail-panel="entry-2"]')})`));
    pass('my contribution detail exposes a published item withdrawal request',
      await run(`Boolean(${query('[data-my-contribution-withdraw-request="content-2"]')})`));
    await click('[data-my-contribution-withdraw-request="content-2"]');
    await waitFor('withdrawal request dialog', () => run(`
      Boolean(${query('[data-my-contribution-withdrawal-confirm]')})`));
    await click('[data-my-contribution-withdrawal-confirm]');
    await waitFor('withdrawal reason validation', () => run(`
      Boolean(${query('[data-my-contribution-withdrawal-error]')})`));
    pass('withdrawal request requires a reason before calling main', calls.contributionWithdrawalRequest.length === 0);
    await fill('[data-my-contribution-withdrawal-reason]', 'Published content is outdated');
    await click('[data-my-contribution-withdrawal-confirm]');
    await waitFor('withdrawal request recorded', async () => calls.contributionWithdrawalRequest.length === 1);
    await waitFor('withdrawal request status shown after reload', () => run(`
      (${query('[data-my-contribution-withdrawal-status]')}?.textContent || '').includes('待处置')`));
    pass('published content withdrawal request sends a content id and reason',
      calls.contributionWithdrawalRequest[0].content_id === 'content-2'
        && calls.contributionWithdrawalRequest[0].reason === 'Published content is outdated');
    await click('[data-my-contribution-detail="entry-1"]');
    await waitFor('entry-1 new version entry', () => run(`
      Boolean(${query('[data-my-contribution-new-version="content-1"]')})`));
    await click('[data-my-contribution-new-version="content-1"]');
    await waitFor('new version source picker', () => run(`
      Boolean(${query('[data-my-contribution-new-version-skill="my-custom-skill"]')})`));
    await click('[data-my-contribution-new-version-skill="my-custom-skill"]');
    await waitFor('new version contribution metadata', () => run(`
      Boolean(${query('[data-skill-contribution-complete]')})`));
    pass('new version reopens contribution for the chosen local skill and target content',
      calls.contributionStart.at(-1).skill_id === 'my-custom-skill'
        && await run(`(${query('[data-skill-contribution]')}?.closest('[data-contacts-dialog]')?.textContent || '').includes('content-1')`));
    await fill('[data-skill-contribution-complete-version]', '1.1.0');
    await click('[data-skill-contribution-complete-submit]');
    await waitFor('new version contribution preview', () => run(`
      Boolean(${query('[data-skill-contribution-preview]')} && ${query('#skill-contribution-form')})`));
    await click('[data-skill-contribution-terms]');
    await click('[data-skill-contribution-maintenance]');
    await click('[data-skill-contribution-submit]');
    await waitFor('new version replacement confirmation', () => run(`
      Boolean(${query('[data-skill-contribution-error]')} && ${query('[data-skill-contribution-replace-confirm]')})`));
    pass('new version submission asks to confirm replacing a pending submission',
      calls.contributionSubmit.length === 2
        && calls.contributionSubmit[1].target_content_id === 'content-1'
        && calls.contributionSubmit[1].replace_confirmed !== true);
    await click('[data-skill-contribution-replace-confirm]');
    await waitFor('new version replacement confirmed', () => run(`
      ${query('[data-skill-contribution-replace-confirm]')}?.checked === true`));
    await click('[data-skill-contribution-submit]');
    await waitFor('new version contribution submitted', () => run(`
      Boolean(${query('[data-skill-contribution-submitted]')})`));
    pass('confirmed new version submit carries target_content_id and replace_confirmed',
      calls.contributionSubmit.length === 3
        && calls.contributionSubmit[2].target_content_id === 'content-1'
        && calls.contributionSubmit[2].replace_confirmed === true);
    await click('[data-skill-contribution-close]');
    await waitFor('new version contribution closed', () => run(`
      !${query('[data-skill-contribution]')}`));
    await waitFor('entry-2 detail available after new version', () => run(`
      Boolean(${query('[data-my-contribution-detail="entry-2"]')})`));
    await click('[data-my-contribution-detail="entry-2"]');
    await waitFor('entry-2 new version entry', () => run(`
      Boolean(${query('[data-my-contribution-new-version="content-2"]')})`));
    await click('[data-my-contribution-new-version="content-2"]');
    await waitFor('agent new version source picker', () => run(`
      Boolean(${query('[data-my-contribution-new-version-agent="my-custom-agent"]')})`));
    await click('[data-my-contribution-new-version-agent="my-custom-agent"]');
    await waitFor('agent new version preview', () => run(`
      Boolean(${query('[data-agent-contribution-preview]')})`));
    pass('agent new version contribution targets the chosen content', await run(`
      (${query('[data-agent-contribution]')}?.closest('[data-contacts-dialog]')?.textContent || '').includes('content-2')`));
    await fill('[data-agent-contribution-version]', '2.1.0');
    await click('[data-agent-contribution-terms]');
    await click('[data-agent-contribution-maintenance]');
    await click('[data-agent-contribution-ack-hints]');
    await click('[data-agent-contribution-submit]');
    await waitFor('agent replacement confirmation', () => run(`
      Boolean(${query('[data-agent-contribution-replace-confirm]')})`));
    pass('agent new version asks to confirm replacing a pending submission',
      calls.agentContributionSubmit.length === 1
        && calls.agentContributionSubmit[0].target_content_id === 'content-2'
        && calls.agentContributionSubmit[0].replace_confirmed !== true);
    await click('[data-agent-contribution-replace-confirm]');
    await waitFor('agent replacement confirmed', () => run(`
      ${query('[data-agent-contribution-replace-confirm]')}?.checked === true`));
    await click('[data-agent-contribution-submit]');
    await waitFor('agent new version submitted', () => run(`
      Boolean(${query('[data-agent-contribution-submitted]')})`));
    pass('confirmed agent new version submit sends replace_confirmed and target_content_id',
      calls.agentContributionSubmit.length === 2
        && calls.agentContributionSubmit[1].target_content_id === 'content-2'
        && calls.agentContributionSubmit[1].replace_confirmed === true);
    await click('[data-agent-contribution-close]');
    await waitFor('agent new version dialog closed', () => run(`
      !${query('[data-agent-contribution]')}`));
    await waitFor('withdrawal history action available', () => run(`
      Boolean(${query('[data-my-contribution-withdrawal-history="content-2"]')})`));
    await click('[data-my-contribution-withdrawal-history="content-2"]');
    await waitFor('withdrawal history dialog', () => run(`
      Boolean(${query('[data-my-contribution-withdrawal-history-dialog="content-2"]')}
        && ${query('[data-my-contribution-withdrawal-history-item]')})`));
    pass('withdrawal history lists requests for the selected content',
      calls.contributionWithdrawalHistory.length === 1
        && calls.contributionWithdrawalHistory[0].content_id === 'content-2'
        && await run(`(${query('[data-my-contribution-withdrawal-history-dialog="content-2"]')}?.textContent || '').includes('待处置')`)
        && await run(`(${query('[data-my-contribution-withdrawal-history-dialog="content-2"]')}?.textContent || '').includes('Published content is outdated')`));
    await click('[data-my-contribution-withdrawal-history-close]');
    await waitFor('withdrawal history dialog closed', () => run(`
      !${query('[data-my-contribution-withdrawal-history-dialog]')}`));
    await click('[data-my-contributions-close]');
    await waitFor('my contributions dialog closed', () => run(`!${query('[data-my-contributions]')}`));
    await click('[data-my-skills-origin="local"]');
    await waitFor('local-origin filter', () => run(`
      !${query('[data-my-skill-id="my-custom-skill"]')}
        && Boolean(${query('[data-my-skill-id="global-skill"]')})`));
    await click('[data-my-skills-origin="custom"]');
    await waitFor('custom-origin filter', () => run(`
      Boolean(${query('[data-my-skill-id="my-custom-skill"]')})
        && !${query('[data-my-skill-id="global-skill"]')}`));
    await click('[data-my-skills-origin="all"]');
    await waitFor('all-origin filter', () => run(`
      Boolean(${query('[data-my-skill-id="my-custom-skill"]')})
        && Boolean(${query('[data-my-skill-id="global-skill"]')})`));

    await click('[data-skills-global-roots]');
    await waitFor('global roots hidden', () => run(`
      !${query('[data-my-skill-id="global-skill"]')}
        && Boolean(${query('[data-my-skill-id="package-skill"]')})`));
    pass('turning off global skill roots hides global skills through the preference channel',
      calls.setGlobalRoots.length === 1 && calls.setGlobalRoots[0].enabled === false);
    await click('[data-skills-global-roots]');
    await waitFor('global roots shown again', () => run(`
      Boolean(${query('[data-my-skill-id="global-skill"]')})`));
    pass('global roots are restored without touching files', calls.setGlobalRoots.length === 2
      && calls.setGlobalRoots[1].enabled === true);

    await click('[data-my-skill-id="package-skill"] [data-my-skill-package-remove]');
    await waitFor('package remove dialog', () => run(`Boolean(${query('[data-package-remove-dialog]')})`));
    pass('package remove dialog warns before removing the external package', await run(`
      (${query('[data-contacts-dialog]')}?.textContent || '').includes('demo-package')`));
    await click('[data-package-remove-cancel]');
    await waitFor('package remove cancelled', () => run(`!${query('[data-package-remove-dialog]')}`));
    await click('[data-my-skill-id="package-skill"] [data-my-skill-package-remove]');
    await waitFor('package remove dialog reopened', () => run(`
      Boolean(${query('[data-package-remove-dialog]')})`));
    await click('[data-package-remove-confirm]');
    await waitFor('removed package skill disappears', () => run(`
      !${query('[data-my-skill-id="package-skill"]')}`));
    pass('removing an external package calls packages.action remove and reloads',
      calls.packageAction.length === 1 && calls.packageAction[0].command === 'remove'
        && calls.packageAction[0].name === 'demo-package');

    installedSkills.set('hub-skill-beta', { enabled: true, version: '0.1.0' });
    await click('[data-skills-view="installed"]');
    await waitFor('installed skill row', () => run(`Boolean(${query('[data-installed-skill-id="hub-skill-beta"]')})`));
    await capture('07b-s1-installed-skills');
    pass('installed skills removes the duplicate eyebrow and uses the search-first toolbar', await run(`
      !${query('[data-installed-skills] .eyebrow')}
        && ${query('[data-installed-skills] .connections-toolbar')}?.firstElementChild?.matches('.react-shared-field')
        && Boolean(${query('[data-installed-skill-uninstall="hub-skill-beta"]')}?.classList.contains('connection-action-danger'))`));
    pass('installed skills actions use shared buttons', await run(`
      [...document.querySelectorAll('[data-installed-skills] button')].every(button =>
        button.matches('.ui-button, .ui-icon-button, .ui-segmented-control > button'))`));
    pass('installed skills only lists marketplace installs',
      await run(`!${query('[data-installed-skill-id="my-custom-skill"]')}`));
    pass('installed skills view shows a summary and status filters', await run(`
      (${query('[data-installed-skills-summary]')}?.textContent || '').includes('1 个从平台安装的技能')
        && Boolean(${query('[data-installed-skills-filter="update"]')})
        && Boolean(${query('[data-installed-skills-filter="off"]')})`));
    await fill('[data-installed-skills-search]', 'no-such-installed');
    await waitFor('installed skills search no match', () => run(`
      Boolean(${query('[data-installed-skills-no-match]')})`));
    await click('[data-installed-skills-clear]');
    await waitFor('installed skills search cleared', () => run(`
      Boolean(${query('[data-installed-skill-id="hub-skill-beta"]')})`));
    await click('[data-installed-skill-toggle="hub-skill-beta"]');
    await waitFor('installed skill disabled', () => run(`
      ${query('[data-installed-skill-id="hub-skill-beta"]')}?.dataset.installedSkillEnabled === 'false'`));
    pass('the installed skill view toggles enable state through skills.setEnabled',
      calls.setSkillEnabled.length === 3 && calls.setSkillEnabled[2].id === 'hub-skill-beta'
        && calls.setSkillEnabled[2].enabled === false);
    await click('[data-installed-skills-filter="off"]');
    await waitFor('off filter shows the disabled installed skill', () => run(`
      Boolean(${query('[data-installed-skill-id="hub-skill-beta"]')})`));
    installedSkills.get('hub-skill-beta').version = '0.0.1';
    await click('[data-installed-skills-refresh]');
    await waitFor('installed skill offers an update', () => run(`
      ${query('[data-installed-skill-id="hub-skill-beta"]')}?.dataset.installedSkillUpdate === 'true'`));
    await click('[data-installed-skills-filter="update"]');
    await waitFor('update filter shows the outdated installed skill', () => run(`
      Boolean(${query('[data-installed-skill-id="hub-skill-beta"]')})`));
    await click('[data-installed-skill-uninstall="hub-skill-beta"]');
    await waitFor('installed skills empty', () => run(`Boolean(${query('[data-installed-skills-empty]')})`));
    pass('the installed skill view uninstalls through marketplace.uninstallSkill',
      calls.uninstallSkill.length === 2 && calls.uninstallSkill[1].id === 'hub-skill-beta');

    await click('[data-skills-view="all"]');
    await waitFor('skills all view after installed', () => run(`
      Boolean(${query('[data-skill-id="my-custom-skill"]')})`));
    await new Promise(resolve => setTimeout(resolve, 150));
    await click('[data-skill-id="my-custom-skill"] [data-skill-toggle]');
    await waitFor('dependent agent warning', () => run(`
      (${query('[data-connection-toggle-dependents]')}?.textContent || '').includes('My Custom Agent')`));
    pass('disabling a referenced skill names the affected agent before committing',
      calls.setSkillEnabled.length === 3 && await run(`${query('[data-skill-id="my-custom-skill"] [data-skill-enabled]')}?.dataset.enabled === 'true'`));
    await click('[data-connection-toggle-cancel]');
    await waitFor('dependent warning cancelled', () => run(`!${query('[data-connection-toggle-dialog="skill"]')}`));
    await click('[data-skill-id="my-custom-skill"] [data-skill-toggle]');
    await waitFor('dependent warning reopened', () => run(`
      Boolean(${query('[data-connection-toggle-dependents]')})`));
    await click('[data-connection-toggle-confirm]');
    await waitFor('referenced skill disabled after confirming', () => run(`
      ${query('[data-skill-id="my-custom-skill"] [data-skill-enabled]')}?.dataset.enabled === 'false'`));
    pass('confirming the dependent warning calls skills.setEnabled with enabled=false',
      calls.setSkillEnabled.length === 4 && calls.setSkillEnabled[3].id === 'my-custom-skill'
        && calls.setSkillEnabled[3].enabled === false);
    await click('[data-bot-connections-tab="agents"]');
    await waitFor('agents tab after skill tests', () => run(`Boolean(${query('[data-agents-view="mine"]')})`));
    await click('[data-agents-view="mine"]');
    await waitFor('my agents before editing', () => run(`Boolean(${query('[data-my-agent-id="my-custom-agent"]')})`));
    await click('[data-my-agent-edit="my-custom-agent"]');
    await waitFor('agent edit dialog loaded', () => run(`
      !${query('[data-my-agent-edit-loading]')}
        && ${query('[data-my-agent-edit-name]')}?.value === 'My Custom Agent'
        && ${query('[data-my-agent-edit-description]')}?.value === '我自建的助手'`));
    await fill('[data-my-agent-edit-name]', 'Renamed Agent');
    await fill('[data-my-agent-edit-description]', 'Edited agent description');
    await click('[data-my-agent-edit-submit]');
    await waitFor('renamed agent shown', () => run(`
      (${query('[data-my-agent-id="my-custom-agent"]')}?.textContent || '').includes('Renamed Agent')`));
    await waitFor('agent edit dialog closed', () => run(`!${query('[data-contacts-dialog]')}`));
    pass('editing an agent uses agents.get and agents.update', calls.agentGet.length === 1
      && calls.updateAgent.length === 1 && calls.updateAgent[0].agent_id === 'my-custom-agent'
      && calls.updateAgent[0].updates.name === 'Renamed Agent'
      && calls.updateAgent[0].updates.description === 'Edited agent description');
    await click('[data-my-agent-contribute="my-custom-agent"]');
    await waitFor('agent contribution preview', () => run(`
      Boolean(${query('[data-agent-contribution-preview]')})`));
    await capture('10-s3-agent-contribution');
    pass('agent contribution preview includes the agent package and bundled skill',
      await run(`${query('[data-agent-contribution-preview]')}?.textContent.includes('agent.json')`)
        && await run(`${query('[data-agent-contribution-bundled]')}?.textContent.includes('private-skill')`)
        && await run(`(${query('[data-agent-contribution-hints]')}?.textContent || '').includes('local_path')
          && (${query('[data-agent-contribution-hints]')}?.textContent || '').includes('agent.json')`));
    await fill('[data-agent-contribution-version]', '2.0.0');
    await click('[data-agent-contribution-terms]');
    await click('[data-agent-contribution-maintenance]');
    await click('[data-agent-contribution-submit]');
    await waitFor('agent hint acknowledgement error', () => run(`
      Boolean(${query('[data-agent-contribution-error]')})`));
    pass('agent contribution requires explicit acknowledgement for sensitive hints',
      calls.agentContributionConfirm.length === 3
        && calls.agentContributionConfirm[2].acknowledge_hints === false
        && calls.agentContributionSubmit.length === 2);
    await click('[data-agent-contribution-ack-hints]');
    await waitFor('agent hints acknowledged', () => run(`
      ${query('[data-agent-contribution-ack-hints]')}?.checked === true`));
    await click('[data-agent-contribution-submit]');
    await waitFor('agent contribution submitted', () => run(`
      Boolean(${query('[data-agent-contribution-submitted]')})`));
    pass('agent contribution uses its own start/confirm/submit channels and a version',
      calls.agentContributionStart.length === 2 && calls.agentContributionStart.at(-1).agent_id === 'my-custom-agent'
        && calls.agentContributionConfirm.length === 4
        && calls.agentContributionConfirm[2].token === 'bbbbbbbbbbbb'
        && calls.agentContributionConfirm[2].digest === 'c'.repeat(64)
        && calls.agentContributionConfirm[2].acknowledge_hints === false
        && calls.agentContributionConfirm[3].acknowledge_hints === true
        && calls.agentContributionSubmit.length === 3
        && calls.agentContributionSubmit[2].token === 'bbbbbbbbbbbb'
        && calls.agentContributionSubmit[2].version === '2.0.0'
        && calls.contributionDeclare.slice(-3).map(call => call.kind).join(',') === 'origin,terms,maintenance');
    await click('[data-agent-contribution-close]');
    await waitFor('agent contribution dialog closed', () => run(`
      !${query('[data-agent-contribution]')}`));

    window.destroy();
    console.log(JSON.stringify(report));
    process.exit(report.failed.length ? 1 : 0);
  } catch (error) {
    report.failed.push({ label: 'fixture exception', detail: String(error?.stack || error) });
    console.log(JSON.stringify(report));
    window?.destroy();
    process.exit(1);
  }
}).catch(error => { console.error(error); process.exit(1); });
