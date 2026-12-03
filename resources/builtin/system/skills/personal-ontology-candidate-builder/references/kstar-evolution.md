# KSTAR Evolution（进化记录）

Skill: `personal-ontology-candidate-builder`  ·  Level: `L3`  ·  Owner: `CogSeed Team`

本文件说明两件事，不要混为一谈：

1. **本技能自己的写入边界**：单次运行只写候选池与阻断项，不直接改本体或技能包。
2. **宿主侧 KSTAR 演进**：任务收口后由宿主统一消费学习记录，自动写本体内容、结构一次人审、版本化晋升自建 SKILL。

判断"系统能不能自进化"看「宿主侧演进」一节，不要用本技能的文件写入边界推断系统能力。

## KSTAR 框架

**K（知识）**:
- 个人本体 TBox/RBox/ABox 切片（`ontology/personal_ontology/`）。
- 本技能包（SKILL.md + references + schemas.json）。
- 当前候选池与记忆版本。
- 记忆与回放引用。

**S（情景）**:
- 用户请求把个人记忆整理成结构化候选。
- 约束：`local_only`、`candidate_only`、用户确认制、脱敏必须、来源必带。

**T（任务）**:
- 产出有用的候选更新（candidates.md）和阻断项（blocked_items.md）。
- 保留来源追溯与边界声明。

**ProblemSpace（问题空间）**:
- 算子：分类记忆、识别候选类型、判断去向、验证脱敏、验证来源支撑、阻断边界违规。
- 约束：无未经确认的写入、无团队共享输出、无未脱敏敏感数据。

## 预测记录（Forecast Required）

重要提炼前记录:
- `A_hat`：计划执行的提炼与校验动作。
- `R_hat`：预期候选数、阻断数、置信度分布、用户确认负担、预期边界风险。
- `FeedbackMountPoint`：出错时反馈应挂载的位置（类型误判/来源不足/脱敏失败/过度泛化）。

## 实际记录（Actual Required）

执行后记录:
- `A`：实际采取的动作。
- `R`：接受候选、驳回候选、阻断项、用户意见。
- `DeltaA`：预期动作是否实际执行。
- `DeltaR`：结果偏差（类型判错、缺来源、脱敏漏检、规则过度泛化）。
- `DeltaA` 门控 `DeltaR`（动作没执行到位时，结果偏差不可信）。

## 归因目标（Attribution Targets）

- 类型判错 → SKILL.md 或 TBox。
- 边界漏拦 → RBox 或治理边界。
- 敏感数据漏检 → 治理边界或输出契约。
- 缺来源追溯 → 工作流或输出契约。
- 用户觉得输出太重 → 工作流或评测。

## 宿主侧演进（KSTAR 驱动）

- **触发**：requirement 收口且复盘落库后，宿主创建一张 evolution card（`kev-<requirementId>`）。夜间 KSTAR 子链路只补跑已收口 requirement 的 card 与回归观察，不创建 capture 候选。
- **归因到本体**：内容（规则/事实/断言）经取证后由宿主自动写入；结构（模块/定义/引用）保留一次人工确认。
- **归因到 SKILL**：只对本次真实调用过、且为本机自建的技能。有界补丁过 eval-cases 结构门、安全扫描、staged 封顶后，由 KSTAR 晋升为 live 版本；晋升前保留 pre-image，观察期内复盘退化（`worse_than_expected` + `skill_gap` + 置信度 ≥ 0.7）回滚到晋升前版本。
- **旧链路退役**：capture 引擎与夜间自动审批不再是写入方。
- **实现为准**：`src/main/features/kstar/evolution-card.ts`、`evolution-ontology.ts`、`evolution-skill.ts`、`nightly-evolution.ts`、`src/main/features/skill_evolution/service.ts`。

## 本技能的输出边界

- 单次运行仍只产出候选池/阻断项；候选是否进入记忆由用户在确认面板决定。
- `auto_adopt: false` 只约束本技能的输出，不描述宿主侧 KSTAR 演进。
- 持续变更不再要求"至少 3 条 episode"或 EvolutionCampaign；宿主以一次已收口的 requirement 为最小学习单元。

## 运行台账

- 候选与阻断：`$COGSEED_WORKSPACE_ROOT/$COGSEED_UID/local/ontology_candidates/`（candidates.md / blocked_items.md）。
- 台账为人读 markdown，追加不覆盖。

