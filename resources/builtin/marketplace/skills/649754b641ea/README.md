# Forge 智能体开发方法包 v0.5.0

Forge 是一套给 Agent 读的工作方法，形式和 Superpowers 一样是 Skill：`SKILL.md` 加阶段文件、模板和例子。Codex、Claude 这类 Agent 读完后，拿到一个新的业务智能体需求，和人配合，从需求澄清一路做到设计、计划、写代码、测试和验收。遇到要客户拍板的地方，Agent 必须停下来问。

本包不替 Agent 写代码，也不是运行框架。报销智能体是一个已经做成的例子，每一步都能看到报销当时怎么定的、代码落在哪里、踩过什么坑。

固定机器标识 `skill.cogseed.forge-agent-methodology`，版本读 `VERSION`。改安装名不影响身份，规则见 `references/identity-and-discovery.md`。

## 怎么用

- **Agent**：从 `SKILL.md` 开始。它先判断轻量、中量还是重型；重型按主链路一步步走，每步读对应的 skill 文件，在新项目的 `forge/` 目录留下文件。
- **人**：负责回答 Agent 的问题、在三道闸门明确批准、最后验收。不懂技术也可以，Agent 会用三五句话说明要你决定什么。
- **测试这个包**：看 `evals/README.md`。用"做一个合同审批助手"这一句需求，人按 `evals/client-script.md` 扮演客户，按 `evals/scorecard.md` 打分。

## 重型主链路

```text
需求澄清 →【闸门1】→ 领域设计 →【闸门2】→ 模式选型 → 实施计划 →【闸门3】
→ 执行（子 Agent 写 + 子 Agent 审）→ 验证（铁律）→ 验收报告 → 方法复盘
```

| 步骤 | 读 | 产出 |
|---|---|---|
| 需求澄清 | `skills/brainstorming.md` | `forge/brief.md`、`forge/open-decisions.md` |
| 领域设计 | `skills/task-agent-design.md` | `forge/design.md` |
| 模式选型 | `skills/pattern-selection.md`、`patterns/` | `forge/pattern-selection.md` |
| 实施计划 | `skills/implementation-plan.md` | `forge/plan.md` |
| 执行 | `skills/execution.md`、`prompts/` | 代码、测试、`forge/ledger.md` |
| 验证 | `skills/verification.md`、`templates/invariant-tests.md` | `forge/verification.md` |
| 验收 | `skills/acceptance.md` | `forge/acceptance.md` |
| 全程 | `SKILL.md` | `forge/gates.md` |

轻量和中量路径仍用 `skills/design.md`、`skills/implementation-path.md`、`skills/agent-build-and-integration.md`。

## 目录

| 目录 | 内容 |
|---|---|
| `SKILL.md` | 入口：判断路径、主链路、三道闸门、铁律、什么时候必须停下来问 |
| `skills/` | 每一步怎么做。重型新增 `pattern-selection`、`implementation-plan`、`execution`、`verification` |
| `patterns/` | 从报销提炼的 14 个设计模式 P01 到 P14，每个写了解决什么问题、报销代码在哪、什么时候不用、对应的必测项 |
| `prompts/` | 派子 Agent 用的三份提示词：实现、审查、复审 |
| `templates/` | 各步产出文件的空模板，含 `invariant-tests.md`（必测项 I01 到 I18）、`gates.md`、`ledger.md` |
| `examples/reimbursement/` | 报销案例：设计、代码对照 `code-map.md`、踩坑史 `trap-history.md`（T01 到 T21）、待确认清单样例 |
| `examples/document-preflight/` | 一个轻量迁移案例 |
| `evals/` | 方法包评测：场景、客户底稿、打分表、运行记录模板 |
| `references/` | 权限等级、复杂度判断、证据规则、红旗表、复用来源等参考 |

## v0.5.0 本轮改进

v0.4.3 能帮 Agent 写出设计方案，但撑不起重型 Agent 的开发：没有强制停下来问客户的闸门，计划只写阶段不写任务，没有统一的验证步骤，报销例子只有设计没有代码和教训。本版改动：

- **三道闸门和铁律**：待确认清单清零、设计获批、计划获批，才能写产品代码；没有这一轮的验证证据，不许说完成。批准只认客户原话，记进 `forge/gates.md`。
- **需求澄清**：`skills/brainstorming.md` 按 11 类（C01 到 C11）生成待确认清单，一次最多问 5 条，每条带默认建议。
- **模式库**：`patterns/` 14 个模式，`skills/pattern-selection.md` 要求逐个写"用/不用/改"和理由，防止照抄报销。
- **实施计划**：`skills/implementation-plan.md` 按三层拆小任务，每个任务带文件、接口、先写的测试和完成标准，写明最容易出事的 5 处。
- **执行**：`skills/execution.md` 和 `prompts/` 一个任务派一个实现子 Agent、一个审查子 Agent，主 Agent 自己复核再记台账。
- **验证**：`skills/verification.md` 五步法；`templates/invariant-tests.md` 18 条必测项，每条写怎么构造、期望结果和报销对应的代码。
- **验收**：`skills/acceptance.md` 新增重型验收：四栏（设计 / 实现 / 历史测试 / 本轮验证）、已提交 / 已验证 / 已验收分开、"不能证明什么"、G1 到 G5 上线门禁。
- **报销例子**：新增 `code-map.md` 和 `trap-history.md`，每个坑对应到模式和必测项。
- **评测**：`evals/` 合同审批助手场景，10 项打分，v0.5.0 合格线 9 分。

要如实说明的：

- I12 到 I18 是本版新定的必测项编号，报销里没有同名测试，"报销对应"指向代码。
- 报销 develop 包只带了 8 个运行时测试文件（686 行），完整开发测试不在包里；`test_doc_consistency.py` 也不在，I11 无法核对报销的写法。
- `evals/` 还没有人跑过，本版没有评测分数。

## 历史版本

## v0.4.3 本轮改进

新增轻量方法评测案例集与人工评分表，覆盖需求澄清、路径裁剪、未知处理、平台边界、Task Agent 设计和验收证据；新增基于会话证据的问题复盘流程，区分方法缺口、平台/环境限制、前置不足和说明不清；补充 CogSeed 导入/更新后的身份、版本、文件、实际加载与调用自检。此版不引入自动评测服务或 Agent runtime，先用可复查的人工评测积累样本。

## v0.4.2 本轮改进

根据 2026-10-27“每日 AI 情报官”实测反馈，增加三路径裁剪表，避免单人自用短流程被完整 Task Agent 材料压垮；将关键数据源和平台能力探针前移到设计冻结前；把确认关口分为必须独立确认和可合并确认；限制单次待确认项不超过 5 条并要求推荐默认值；增加提交契约、禁止无意义空标签、提交后回读和“已提交/已落盘/已生效/已验证”四级状态；新增 L0-L5 证据等级，防止用一次成功运行证明重型 Task Agent 已验证。

## v0.4.1 修复

修复导入时修改技能名称后可能无法按原名定位的问题：增加固定机器标识 `skill.cogseed.forge-agent-methodology`、稳定检索别名和改名后的查找/验收规则。安装名仍允许用户编辑，但不再作为唯一身份依据。

## v0.4.0 主要改进

本版将目标从“形成设计和验收材料”扩展为“指导用户做出类似报销的 Task Agent”：增加复杂度判断、任务生命周期、材料与规则追溯、能力组合、实施计划/进度、逐项联调和分层验收材料；并补充报销阶段 A/B 的示例口径。v0.3.0 及更早版本保留不变。

本版仍是方法包，不是 CogSeed runtime；没有引入 LangGraph、OpenAI Agents SDK 或其他第二套运行平台。一次案例通过也不能单独证明方法包已普遍可迁移。

