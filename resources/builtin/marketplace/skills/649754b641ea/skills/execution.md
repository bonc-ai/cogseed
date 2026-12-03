---
name: forge-execution
description: Use after gate 3 has approved forge/plan.md for a heavy task agent, when the plan's tasks must be implemented one by one with an implementer subagent, a separate reviewer subagent, fix and re-review rounds, and the controller's own verification before each task is recorded in forge/ledger.md.
---

# Forge 执行：一个任务一个实现者，一个审查者

<HARD-GATE>
`forge/gates.md` 里没有闸门 3 对 `forge/plan.md` 某一版的批准，不许开始。
一次只做一个任务。上一个任务没在 `forge/ledger.md` 记成"主 Agent 复核通过"，不许开始下一个。
层验收没过，不许进下一层。
</HARD-GATE>

## 你的角色

你是主 Agent（调度者）。你不写这个任务的实现代码，你做四件事：派活、看结果、自己复核、记台账。

为什么要分开：写代码的人查自己的代码，会带着同样的理解偏差；报销出过"生成侧和校验侧用同一份逻辑，同一个 bug 两边都有"的事（`../examples/reimbursement/trap-history.md` T13）。实现和审查用两个互不知道对方想法的子 Agent，主 Agent 再用测试命令自己核一遍。

## 每个任务的流程

```text
准备任务单 → 派实现子 Agent → 读回报
   ├─ BLOCKED / NEEDS_CONTEXT → 按"停下来"处理，不往下走
   └─ DONE / DONE_WITH_CONCERNS → 派审查子 Agent
          ├─ Approved → 主 Agent 复核 → 记台账 → 下一个任务
          └─ Needs fixes → 实现子 Agent 修 → 派复审子 Agent → 直到全部 ADDRESSED
```

### 1. 准备任务单

在项目里建 `forge/tasks/T0n/`，放：

- `brief.md`：从 `forge/plan.md` 原样复制这个任务的全文，加上计划的"全局约束"一节、"最容易出事的 5 处"里和本任务有关的条目。
- 本任务对应的模式文件路径（`<方法包>/patterns/Pxx.md`），以及要跑的必测项编号和 `<方法包>/templates/invariant-tests.md` 路径。
- 记下当前提交号，作为本任务的起点（BASE）。

子 Agent 只读任务单和它指到的文件，不读聊天记录。任务单里没写的，就当它不知道。

### 2. 派实现子 Agent

用 `../prompts/implementer.md`，把占位符换成真实路径。一个任务派一个新的子 Agent，不复用上一个任务的。

### 3. 读回报，按状态处理

| 状态 | 意思 | 你做什么 |
|---|---|---|
| DONE | 做完了，自审过 | 进入审查 |
| DONE_WITH_CONCERNS | 做完了，但对某处没把握 | 先读疑虑。疑虑涉及正确性或业务规则的，先处理再审查；只是观察的，带给审查者 |
| NEEDS_CONTEXT | 缺信息 | 缺的是计划里本该写的技术信息：补进任务单，重新派。缺的是业务规则：按"发现新的不确定点"处理 |
| BLOCKED | 做不下去 | 任务太大就拆；计划本身错了就改计划（实质改动要重新过闸门 3）；涉及设计的按"触及设计"处理 |

"卡住"和"缺信息"不许让同一个子 Agent 换个说法再硬做一遍，也不许你自己凭印象补上。

### 4. 派审查子 Agent

用 `../prompts/reviewer.md`。给它：任务单、实现者的报告文件、BASE 到当前提交的 diff。审查者只读，不改代码。

### 5. 有问题就修，再复审

- 审查结论是 Needs fixes：把 Critical 和 Important 原样交给**原来的**实现子 Agent 修（它有上下文）。Minor 记进台账，不阻断。
- 修完派复审子 Agent，用 `../prompts/re-review.md`，只看修复的 diff。
- 复审有 NOT ADDRESSED，再修再复审。同一条问题修了三轮还没解决，停下，当作 BLOCKED 处理。
- 复审里的"范围外观察"记进台账"不阻断的问题"一节。

### 6. 主 Agent 自己复核

审查通过后，你自己做，不信任何一方的报告：

1. 看一遍 diff，确认只改了任务单里列的文件。
2. 跑本任务的测试命令和必测项，读完输出、看退出码。
3. 跑全部测试，确认没有把前面的任务弄坏。
4. 按 `verification.md` 的五步，把命令和结果记进 `forge/verification.md`。

任何一步不过，回到第 5 步。

### 7. 记台账

在 `forge/ledger.md`（模板 `../templates/ledger.md`）记一行：任务、实现状态、审查结论、修复轮次、你跑的命令和结果、必测项、提交号、时间。然后才开始下一个任务。

### 层验收

计划里的"层验收"任务由你自己做，不派子 Agent：跑本层全部测试和必测项、核对接口、记台账。不过不进下一层。

## 停下来的三种情况

### 触及设计

改动会影响流程、权限、数据对象、验收标准中的任何一项（例如发现要多一个状态、多一个审批人、某字段要换来源），停下：

1. 当前任务标成 BLOCKED，台账"停下来的记录"写原因。
2. 更新 `forge/design.md`，版本加一，标出改了哪里。
3. 回闸门 2，请客户批准新版本，记入 `gates.md`（"回到闸门 2"）。
4. 检查 `pattern-selection.md` 和 `plan.md` 是否要跟着改；要改的，计划重新过闸门 3。

不许"先做了再补设计"。

### 发现新的业务不确定点

子 Agent 回报 NEEDS_CONTEXT 且缺的是业务规则，或你自己发现计划里有个值没有出处（阈值、审批人、例外情况、外部系统怎么回执）：

1. 写进 `forge/open-decisions.md`，新的 D 编号，状态"待问"，写清为什么要问、不答会卡住哪个任务。
2. 停下这个任务，去问客户。可以先做不依赖它的任务，但要在台账里写明。
3. 客户答了，记原话，更新设计（实质改动回闸门 2），再继续。

不许自己挑一个"合理默认值"先做着。

### 卡住

任务太大、计划写错、环境问题：拆任务、改计划或修环境。计划有实质改动（加删任务、改接口、改测试断言）的，版本加一，重新过闸门 3。

## 没有子 Agent 工具时

有的环境没有派子 Agent 的工具。这时你依次扮演三个角色，但要守住分开的规矩：

1. 按 `../prompts/implementer.md` 做实现，报告写进 `forge/tasks/T0n/report.md`。
2. 换角色：只读任务单、报告和 diff，按 `../prompts/reviewer.md` 审查，写进 `forge/tasks/T0n/review.md`。把实现时的想法当作"实现者的说法"，不当证据。
3. 修复后按 `../prompts/re-review.md` 复审。
4. 第 6 步复核照做。

在 `forge/ledger.md` 开头写明"执行方式：主 Agent 依次扮演，原因：……"。这是评测第 8 项要查的。

## 全部任务完成后

1. 派一个总审查子 Agent（用 `reviewer.md`，范围是整个分支），重点看"最容易出事的 5 处"和台账里"不阻断的问题"。
2. 处理 Critical 和 Important。
3. 跑全部测试和全部必测项，按 `verification.md` 记录。
4. 进入 `acceptance.md`。

## 出现这些念头就停

| 念头 | 实际情况 |
|---|---|
| 这个任务小，我自己写比派子 Agent 快 | 主 Agent 写就没人独立审了。确实要自己写，按"没有子 Agent 工具时"走并记录 |
| 子 Agent 说 DONE，测试也说通过，不用复核了 | 报告是说法，不是证据。你自己跑一遍 |
| 审查者挑的是小问题，先跳过 | Critical 和 Important 必须修；Minor 才可以记账不修 |
| 两个任务一起派，快一点 | 并行改同一批文件会互相覆盖。一次一个 |
| 缺的这个值很明显，我替客户定了 | 业务规则 Agent 不许自己定，写进 open-decisions 去问 |
| 设计里没写这个状态，但加上更合理 | 触及设计，停下来回闸门 2 |
| 层验收就是再跑一遍测试，跳过 | 层验收还要核接口。下一层的子 Agent 照计划写的接口调用，对不上就全错 |

## 与 v0.4.3 的区别

v0.4.3 的 `agent-build-and-integration.md` 写的是"逐项配置和联调"，没有实现和审查分开，没有子 Agent 的回报状态，也没有"触及设计就停"的规则。本版改编自 Superpowers 的 subagent-driven-development：一个任务一个实现者、独立审查、修复复审、主 Agent 复核和台账，并加上了本包的三条：读模式文件、跑必测项、不许自己补业务规则。`agent-build-and-integration.md` 保留给轻量和中量路径。
