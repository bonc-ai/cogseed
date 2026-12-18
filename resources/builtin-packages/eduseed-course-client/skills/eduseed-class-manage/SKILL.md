---
name: eduseed-class-manage
description: ① 管理机构班级与席位（写操作，仅机构管理员）：把学生加进班级、给学生/教师开通课程席位；两步确认——先预览影响，用户确认后才执行;② 适合"把张三转到 A 班""给这 5 个学生开课程席位";③ 触发词:加人、转班、开席位、开通课程、调整班级
---

> 宿主工具（0.7.11 起）：如果当前宿主提供 `edu_read` / `edu_write` 工具，读命令（不需要用户确认的，含 when=apply 的 preview）请用 `edu_read`，需要用户确认的写命令必须用 `edu_write`；不提供 bash / run_skill 的会话（如 CogSeed BOT 的个人助手）只能通过这两个工具执行。没有这两个工具时，再按本文件下面的 run-skill / bash 方式调用。


# EduSeed 班级管理（写操作 · 仅机构管理员）

**教师不可用。** 教师调用会返回 `TOOL_FORBIDDEN`，这是预期行为。

运行时为 `scripts/runtime.js`（与其它技能同一份自包含运行时）。

## 运行时调用方式

```bash
"$COGSEED_NODE" "$COGSEED_PC_DIR/bin/run-skill.cjs" eduseed-class-manage runtime -- <命令> '<JSON载荷>'
```

## 写操作确认（硬门，0.7.11 起）

写命令由 runtime 代码强制确认，不再只靠提示词。始终需要确认：`submit-project`、`submit-and-track`、`submit-review`、`notify`、`publish-challenge`、`publish-from-draft`、`claim-challenge`、`agent-send`；仅 `"mode":"apply"` 时确认（preview 不需要）：`class-add-members`、`seat-grant`。

规则：

- 先做预览/预检（如 `prepare-submission`，或 `class-add-members` / `seat-grant` 的 `"mode":"preview"`），向用户展示将要发生的内容并等待**明确确认**；
- 宿主提供写操作工具（`edu_write`）时，**必须**通过它提交写命令；宿主负责弹确认卡、签发批准文件并执行；
- **不要**自己设置 `EDUSEED_WRITE_APPROVAL_FILE`，**不要**伪造批准文件；
- runtime 返回 `CONFIRM_REQUIRED` / `CONFIRM_EXPIRED` / `CONFIRM_MISMATCH` / `CONFIRM_INVALID` 说明尚无有效确认：停下来向用户重新确认，不要绕过；
- 用户取消或参数变化后必须重新确认。

## 命令面

| 命令 | 作用 | 关键载荷 |
|---|---|---|
| `class-add-members` | 把学生加入班级（已在别班按转班处理） | `{"classId","studentIds":[...],"mode":"preview\|apply",...}` |
| `seat-grant` | 开通课程席位 | `{"classId","courseId","seatKind","personIds":[...],"mode":"preview\|apply",...}` |

## 参数契约

| 命令 | 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|---|
| `class-add-members` | `classId` | string | ✅ | 目标班级 |
| | `studentIds` | string \| string[] | ✅ | 学生 ID，支持逗号分隔 |
| | `mode` | `preview` \| `apply` | — | **默认 `preview`** |
| | `approvalId` | string | apply 时 ✅ | preview 返回的审批 ID |
| | `idempotencyKey` | string | apply 时 ✅ | 重试复用同一个键 |
| `seat-grant` | `classId` | string | ✅ | 目标班级 |
| | `courseId` | string | ✅ | 课程 ID（须为该机构已开通课程） |
| | `seatKind` | `student-seat` \| `teacher-seat` | ✅ | 席位类型 |
| | `personIds` | string \| string[] | ✅ | 学生/教师 ID |
| | `expiresAt` | string | — | ISO 8601；不传表示长期有效 |
| | `note` | string | — | 备注（进入审计） |
| | `mode` | `preview` \| `apply` | — | **默认 `preview`** |
| | `approvalId` / `idempotencyKey` | string | apply 时 ✅ | 同 `class-add-members` |

## 两步纪律（不可省略）

写操作必须：

1. `mode=preview` → 返回影响预览与 `approvalId`（含容量、已开通、跳过原因）；
2. **把预览展示给用户，得到明确确认**；
3. `mode=apply` + `approvalId` + `idempotencyKey` 执行。

跳过 preview 直接 apply 会被服务端拒绝（`APPROVAL_REQUIRED`）。**预览不等于同意。**

## 权限范围

- 仅**机构管理员**；
- 仅**本机构**，跨机构一律拒绝；
- 平台超管首期只读，不授予写权限。

## 失败处理

| 错误码 | 含义 | 处置 |
|---|---|---|
| `TOOL_FORBIDDEN` | 当前身份无写权限 | 不要重试，告知用户找管理员 |
| `APPROVAL_REQUIRED` | 跳过了预览 | 回到第 1 步 |
| `VALIDATION_FAILED` | 参数不合法 | 按返回的 issue 修正后重试 |
