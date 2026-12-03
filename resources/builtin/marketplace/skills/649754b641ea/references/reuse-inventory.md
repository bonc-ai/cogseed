# 外部可复用资产清单

> 目的：优先复用成熟资产以减少从零设计和返工；只有许可证、适配成本和预期收益都清楚时才带入 Forge 包。
>
> 核对日期：2026-11-05（v0.5.0 更新）

## 已采用：Superpowers

| 上游资产 | 许可证 | Forge 中的去向 | 保留内容 | 必须删改的内容 | 预期收益 |
|---|---|---|---|---|---|
| `skills/brainstorming/SKILL.md` | MIT | `skills/brainstorming.md` | 开放问题、逐步复述、用户卡住时再给候选、按任务大小形成设计、设计确认关口 | Git、代码、可视化伴侣、子智能体审查、软件实现细节 | 少走“逐题采访”的弯路，减少用户补背景和反复纠正 |
| `skills/writing-plans/SKILL.md` | MIT | `skills/agent-build-and-integration.md`、`templates/implementation-plan.md` | 将多步工作拆成可执行、可检查的计划项，先定义接口/前置/预期再执行 | 代码文件、测试命令、Git 提交和软件分支管理 | 让 Task Agent 的配置、接口接入和联调可交接 |
| `skills/executing-plans/SKILL.md` | MIT | `skills/agent-build-and-integration.md`、`templates/progress-ledger.md` | 逐项执行、记录偏差、完成一项再进入下一项、阶段性复验 | worktree、子 Agent 调度、代码实现专用步骤 | 防止平台依赖未通时继续“假跑” |
| `skills/verification-before-completion/SKILL.md` | MIT | `skills/acceptance.md` | “证据先于完成声明”、先定义证据再判断结果、反对凭感觉宣布成功 | 测试命令、构建、PR、代码提交等软件术语 | 防止把“生成了结果”误称为“业务完成”或“方法论有效” |
| `skills/writing-skills/SKILL.md` | MIT | 包目录和维护规则 | `SKILL.md + supporting files + templates` 的包组织、技能应可验证的思想 | TDD/子智能体压力测试等实现机制 | 让材料可发现、可调用、可迭代，而不是只留一篇长文 |
| `skills/diagnosing-superpowers/SKILL.md`、上游技能行为 eval 思路 | MIT / 上游评测资料 | `skills/method-review.md`、`references/method-evaluation.md`、`templates/method-evaluation.md` | 以会话证据复盘、固定案例和逐项标准评估技能表现 | Coding Agent 专属的 transcript 扫描、子 Agent 分析、GitHub issue 自动化和运行时 eval harness | 让方法包改版有可比较的行为证据，并把方法问题与平台/前置问题分开 |
| `skills/subagent-driven-development/`（SKILL.md 和三份提示词模板） | MIT | `skills/execution.md`、`prompts/implementer.md`、`prompts/reviewer.md`、`prompts/re-review.md` | 一个任务一个实现子 Agent、独立审查、修复后复审、四种回报状态、主 Agent 不信报告自己核 | Git worktree 专用步骤；改写成中文并加上模式文件、必测项和"不许自补业务规则" | 让重型 Agent 的代码由互不知道对方想法的两方写和审，减少同一偏差两边都有 |
| `skills/writing-plans/SKILL.md`（v0.5.0 重新采用） | MIT | `skills/implementation-plan.md`、`templates/implementation-plan.md` | 小任务、每个任务带文件和先写的测试、禁止"TODO/和上面类似"、计划自查 | 改为按模式分三层，加必测项对照和闸门 3 | 子 Agent 拿到单个任务就能开工 |
| `skills/verification-before-completion/SKILL.md`（v0.5.0 重新采用） | MIT | `skills/verification.md` | 铁律、五步、说法和证据表、念头表 | 加 `forge/verification.md` 记录格式和必测项构造方法 | 防止用旧结果或子 Agent 自述宣布完成 |

使用方式：上述 Forge 文件属于**派生改编**，遵循 `NOTICE.md` 中保留的 MIT 版权和许可。上游地址：<https://github.com/obra/superpowers>。

## 只借思想，不直接纳入

| 项目 | 当前许可证/限制 | 不直接带入的原因 | 本轮可借的点 |
|---|---|---|---|
| n8n | Sustainable Use License；含内部/非商业分发限制 | 不是宽松开源许可证，且其工作流运行时与 CogSeed 重叠 | 过程验收、结果验收、执行记录分离 |
| Dify | 修改版 Apache 2.0，含多租户和前端标识附加条件 | 平台运行时较重，直接嵌入会改变现有架构和许可边界 | 工作流节点、可观测性作为参考 |
| Langflow | MIT | 可以复用，但其主要资产是可视化编排平台；个人日报这轮不需要新增编排前端 | 流程展示和组件化思路 |
| AgentScope | Apache-2.0 | 可以复用，但属于 Agent 运行/评测框架；此时接入会引入另一套运行时 | 评估和可观测性思路 |
| Agent Skills 开放规范 | 规范代码 Apache-2.0；规范文档 CC-BY-4.0 | 不把规范当 CogSeed 运行时；不复制不必要的规范正文 | 模块化目录、渐进披露、SKILL.md + supporting files |
| Anthropic Skills 示例仓库 | README 说明许可并不统一，部分内容 source-available | 不整库复制；逐目录核对许可证和第三方声明 | 只观察 Skill 组织与示例写法 |

## 采用门槛

每个候选资产只有同时满足以下条件才进入 Forge 包：

1. 许可证允许预期使用，并能保留必要声明；
2. 直接复用后不引入第二套 Agent 运行时、流程平台或权限体系；
3. 能明确减少一次需求澄清、方案设计、验收或维护的成本；
4. 能用真实案例验证收益，而不是因为“看起来成熟”就加入。

## 当前结论

v0.5.0：重型路径改为照 Superpowers 的计划、子 Agent 执行和完成前验证三部分改编，原来在 v0.4.x 删掉的"代码文件、测试命令、子智能体调度"重新纳入，因为本版的目标是让 Agent 真正写出代码并测试。仍不引入任何第三方运行代码或 Agent runtime。下面一段是 v0.4.3 时的结论，保留作历史。

v0.4.3 延续 v0.4.0 起对 Superpowers **阶段流程和计划/执行/验收节奏**的采用，并吸收其技能行为评测与会话诊断的思路，改为人工、证据驱动的 Forge 评测流程；同时借鉴 Agent Skills 的模块化组织方式。不直接采用任何第三方平台代码、自动评测运行时或 Agent runtime。原因是当前 Forge 需要先积累可比较的业务 Agent 使用样本，而非另起一个运行平台。若后续 CogSeed 的实测接口和案例规模证明自动评测有收益，再单独评估实现与维护成本。新增材料是基于上游方法的改编，继续遵循 `NOTICE.md` 中的 MIT 声明要求。

