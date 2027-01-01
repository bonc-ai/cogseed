export type KnowledgeHome = 'ontology' | 'skill';

export interface KnowledgeInjectionSource {
  id: string;
  label: string;
  surface: 'system_prompt' | 'recall_projection' | 'kstar_projection' | 'role_profile';
  home: KnowledgeHome | 'legacy';
  status: 'allowed' | 'legacy';
  /** Files whose forbidden markers must be covered by this entry. */
  modules: readonly string[];
  /** Source-side markers that prove this legacy path still exists. */
  markers: readonly string[];
  /** Migration phase; 'keep' for allowed sources. */
  migration: string;
}

export const KNOWLEDGE_INJECTION_SOURCES: readonly KnowledgeInjectionSource[] = [
  {
    id: 'skills_block',
    label: '技能包正文清单',
    surface: 'system_prompt',
    home: 'skill',
    status: 'allowed',
    modules: ['src/main/model/core-agent/skill-registry.ts'],
    markers: ['## Available skills', 'renderSkillLines'],
    migration: 'keep',
  },
  {
    id: 'cognition_pinned_context',
    label: '会话显式钉住认知（本体 / 技能）',
    surface: 'recall_projection',
    home: 'ontology',
    status: 'allowed',
    modules: [
      'src/main/features/cognition/pinned-context.ts',
      'src/main/features/cognition/harness/context-block.ts',
      'src/main/features/cognition/asset-read-filter.ts',
    ],
    markers: ['resolveConversationPinnedContext', 'buildDispatchedAssetsPromptBlock'],
    migration: 'keep',
  },
  {
    id: 'profile_asset_block',
    label: '画像块（本体 personal assertion）',
    surface: 'system_prompt',
    home: 'ontology',
    status: 'allowed',
    modules: ['src/main/features/cognition/profile-block.ts', 'src/main/model/core-agent/runner.ts'],
    markers: ['loadAssetProfileEntriesWithAvailability', 'assetProfileEntries'],
    migration: 'keep（无本体事实时画像为空，不再回退旧资产）',
  },
  {
    id: 'memory_files',
    label: 'USER/MEMORY 旧记忆',
    surface: 'system_prompt',
    home: 'legacy',
    status: 'legacy',
    modules: ['src/main/features/memory.ts', 'src/main/model/core-agent/runner.ts'],
    markers: ['formatForSystemPrompt', 'userProfileFile', 'userMemoryFile'],
    migration: '阶段 2b 已完成：USER/MEMORY 独立条目分别迁入个人/共享断言，真实数据已写标记并停读；未迁移账号仍兼容读取',
  },
  {
    id: 'personal_ontology_role_profile',
    label: '个人本体角色模板画像',
    surface: 'role_profile',
    home: 'legacy',
    status: 'legacy',
    modules: [
      'src/main/features/personal_ontology_contract.ts',
      'src/main/features/spaces.ts',
      'src/main/model/core-agent/runner.ts',
    ],
    markers: ['getRoleProfileForRuntime', 'formatRoleProfileForSystemPrompt', 'loadPoDocSync'],
    migration: '阶段 4 代码就绪：模板为 schema，空字段值来自本体 personal assertion；模板已有值保留',
  },
];

export const KNOWLEDGE_INJECTION_HOME_WHITELIST: readonly KnowledgeHome[] = ['ontology', 'skill'];
