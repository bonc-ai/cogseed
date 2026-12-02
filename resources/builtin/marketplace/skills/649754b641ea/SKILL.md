---
name: forge-agent-methodology
description: 指导 Agent 把一个业务需求做成可交付的智能体，类似报销的多阶段 Task Agent：先澄清并列出待客户确认项，再做设计、选实现模式、写计划、编码、验证、验收，三道闸门未获明确批准不往下走；适合"帮我做个类似报销的智能体""把这个业务需求做成 Task Agent""开发一个多阶段审批助手"；触发词：Forge、智能体开发方法包、Task Agent、业务智能体、需求澄清、待确认清单、实施计划、验收。
metadata:
  canonical-id: skill.cogseed.forge-agent-methodology
  canonical-name: forge-agent-methodology
  aliases:
    - Forge
    - Forge 智能体开发方法包
    - 智能体开发方法包
    - 智能体方法论
---

# Forge 智能体开发方法包 v0.5.0

<SUBAGENT-STOP>
你若是被派来完成计划里某一个任务的子 Agent，不要按本文件走整条链路，只按派你时给的提示词做事。
</SUBAGENT-STOP>

## 这是什么

一套给 Agent 读的工作方法。你（Codex、Claude 这类 Agent）拿到一个新的业务智能体需求后，和人配合，按本包从需求澄清一路做到设计、计划、写代码、测试和验收。

本包不替你写代码，也不提供运行框架。代码由你按方法自己写。报销智能体是一个已经做成的例子：每一步都能看到报销当时怎么定的、代码落在哪里、踩过什么坑，见 `examples/reimbursement/`。

身份：固定标识 `skill.cogseed.forge-agent-methodology`，版本读 `VERSION`。用户改了安装名，身份不变。包内文件一律相对当前 Skill 根目录读取。发现和改名规则见 `references/identity-and-discovery.md`。

## 第一件事：判断路径

按 `references/complexity-levels.md` 判断：

| 路径 | 信号 | 怎么走 |
|---|---|---|
| 轻量 | 问一次答一次，没有"一单"的概念 | `skills/brainstorming.md` 复述校准 → `skills/design.md` |
| 中量 | 调一两个固定能力，一次运行内能核对结果 | `skills/design.md` → `skills/implementation-path.md` |
| 重型 Task Agent | 有"每一单/每一笔"，有多个阶段和状态，要人补充或确认，产出结构化交付物，要留痕 | 下面的主链路，一步不能跳 |

拿不准就按重型评估，再和用户确认。判定为重型后，告诉用户"按重型路径走"。之后要降级，必须用户明确同意，并记入 `forge/gates.md`。

## 重型主链路

```text
需求澄清 →【闸门1】→ 领域设计 →【闸门2】→ 模式选型 → 实施计划 →【闸门3】
→ 执行（子 Agent 写 + 子 Agent 审）→ 验证（铁律）→ 验收报告 → 方法复盘
```

每一步在新项目的 `forge/` 目录留下一份文件。下一步只认文件，不认聊天里的印象。

| 步骤 | 读 | 产出 |
|---|---|---|
| 需求澄清 | `skills/brainstorming.md` | `forge/brief.md`、`forge/open-decisions.md` |
| 领域设计 | `skills/task-agent-design.md` | `forge/design.md`（带版本号） |
| 模式选型 | `skills/pattern-selection.md`、`patterns/` | `forge/pattern-selection.md` |
| 实施计划 | `skills/implementation-plan.md` | `forge/plan.md` |
| 执行 | `skills/execution.md`、`prompts/` | 代码、测试、`forge/ledger.md` |
| 验证 | `skills/verification.md`、`templates/invariant-tests.md` | `forge/verification.md` |
| 验收 | `skills/acceptance.md` | `forge/acceptance.md` |
| 全程 | 本文件 | `forge/gates.md`（每道闸门谁批的、原话、哪一版） |

## 开工前：确定你在哪一步

1. 看新项目里有没有 `forge/`，里面有哪些文件，`gates.md` 记到哪道闸门。
2. 按文件判断当前步骤，不凭记忆，也不凭用户一句"差不多了"。
3. 告诉用户："现在在第 X 步，上一道闸门是 Y，读 Z 继续。"
4. 读这一步对应的 skill 文件全文再动手。你以前读过也要重读，文件可能改过。

## 闸门和铁律

<HARD-GATE>
闸门1：`forge/open-decisions.md` 里"待问"为 0，"延后到上线前"的项都不阻断设计且有客户原话，且用户对 `forge/brief.md` 明确说了确认，才能开始设计。
闸门2：用户对 `forge/design.md` 的某一版明确批准，才能选模式、写计划。设计有实质改动（流程、权限、数据对象、验收标准）时版本加一，重新批准。
闸门3：用户或用户书面授权的技术负责人批准 `forge/plan.md`，才能写产品代码。
"写产品代码"包括：建项目、搭脚手架、装依赖、写实现、调用实现类 skill。读文件、查资料、做用户同意的一次性探针可以，探针产物不得直接并入产品。
</HARD-GATE>

```text
铁律：没有这一轮新跑出来的验证证据，不许说"完成""通过""修好了"。
```

批准的规则：
- 只有用户明确的批准原话算批准。沉默、"挺好"、"再说吧"、讨论过，都不算。
- 批准只覆盖用户看过的那一版文件。
- 每次批准记入 `forge/gates.md`：闸门、文件和版本、批准人、原话、时间。
- 用户说"你看着办"：记原话，把相关项标为"客户授权 Agent 决定"，在设计里标成假设。
- 用户说"设计先按默认来，上线前再定"：只对不阻断设计的项可用，记原话，标为"延后到上线前"，上线前必须变成"已答"。

## 什么时候必须停下来问

在任何一步遇到下面的情况，停手，写进 `forge/open-decisions.md`（状态"待问"），回去问用户：

- 一条业务规则、金额口径、审批条件，用户没说过；
- 一个字段该以谁的值为准不清楚；
- 一个动作会写外部系统、动钱、改权限、对外发送，或不可撤销（权限等级 A3、A4，见 `references/authority-levels.md`）；
- 实现时发现设计没覆盖的情况。

问的时候：一次最多 5 条，最重要的放前面；每条给默认建议和理由，说明"不反对就按这个"。不许自己编一个规则先写进代码。

## Red Flags：出现这些念头就停

| 念头 | 实际情况 |
|---|---|
| 需求很简单，直接写吧 | 报销用到的 14 个模式里，不少是出了事故才补上的 |
| 客户应该是这个意思 | 你猜的规则写进代码，客户很难发现 |
| 客户说"挺好"，算批准了 | 批准只覆盖他看过的那一版文件 |
| 先搭个框架，不算写代码 | 搭框架就是写代码，闸门3 没过不许做 |
| 测试后面再补 | 报销 v2.2.7、v2.2.8 的问题都是看现场日志才发现的 |
| 确认的事以后再加 | 确认要绑版本号，后加就要改存储结构 |
| 子 Agent 说完成了 | 子 Agent 的报告不是证据，自己看改动、跑测试 |
| 刚才跑过，肯定还是通过 | 上一次的结果不算这一轮的证据 |
| 报销是这么做的，照抄 | 新需求未必有同样的风险，选型要写理由 |
| 这个阶段对这个需求多余 | 要跳过，先问用户并记入 `gates.md` |

完整版按阶段分组，见 `references/red-flags.md`。

## 文件导航

- `references/red-flags.md`：各阶段的借口和应对。
- `references/authority-levels.md`：AI 权限等级 A0 到 A4，哪些动作必须人确认。
- `references/complexity-levels.md`：轻量、中量、重型怎么判断。
- `references/preflight-and-proof.md`：外部依赖先做最小探针，提交后回读。
- `references/output-evidence-rules.md`：事实、待确认、建议分开写。
- `skills/capability-composition.md`：要组合外部 Skill、工具、API 时读。
- `skills/method-review.md`、`evals/`：方法包用得不好时复盘，或比较版本。
- `examples/reimbursement/`：报销案例，含代码对照（`code-map.md`）和踩坑史（`trap-history.md`）。
- `templates/`：各步产出文件的空模板。

用户的直接指示优先于本包。用户明确要求跳过某一步时照做，并记入 `forge/gates.md`。
