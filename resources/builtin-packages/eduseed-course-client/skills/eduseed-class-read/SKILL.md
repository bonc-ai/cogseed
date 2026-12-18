---
name: eduseed-class-read
description: ① 查看班级与学员（只读）：我教/管的班级、班级成员、按学号姓名查学生、席位开通情况；教师只看任教班，机构管理员看本机构，平台超管只看选中机构;② 适合"我教哪几个班""这个班有哪些学生""查一下这个学号""我们班席位开够没";③ 触发词:班级、学生名单、花名册、席位、查学生
---

> 宿主工具（0.7.11 起）：如果当前宿主提供 `edu_read` / `edu_write` 工具，读命令（不需要用户确认的，含 when=apply 的 preview）请用 `edu_read`，需要用户确认的写命令必须用 `edu_write`；不提供 bash / run_skill 的会话（如 CogSeed BOT 的个人助手）只能通过这两个工具执行。没有这两个工具时，再按本文件下面的 run-skill / bash 方式调用。


# EduSeed 班级查看（只读）

本技能只做查询，不含任何写操作。写操作在 `eduseed-class-manage`（仅机构管理员）。

运行时为 `scripts/runtime.js`（与其它技能同一份自包含运行时）。

## 运行时调用方式

```bash
"$COGSEED_NODE" "$COGSEED_PC_DIR/bin/run-skill.cjs" eduseed-class-read runtime -- <命令> '<JSON载荷>'
```

run_skill 工具等价形式：`{skill_id:"eduseed-class-read", script:"runtime", args:["<命令>","<JSON>"]}`

> ⚠️ 不要用 `node scripts/runtime.js` 直接跑——绕过 `run-skill.cjs` 就拿不到凭证。

## 命令面

| 命令 | 作用 | 关键载荷 |
|---|---|---|
| `class-list` | 查我任教 / 可管理的班级 | — |
| `class-roster` | 查班级成员与席位状态 | `{"classId":"..."}` |
| `student-search` | 按学号或姓名搜学生 | `{"query":"...","classId?":"...","limit?":20}` |
| `seat-summary` | 查班级席位开通情况 | `{"classId":"..."}` |

## 参数契约

参数名以本表为准，写错字段会被平台拒绝。

| 命令 | 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|---|
| `class-list` | — | — | — | 无需参数 |
| `class-roster` | `classId` | string | ✅ | 班级 ID |
| `student-search` | `query` | string | ✅ | 学号或姓名（支持部分匹配） |
| | `classId` | string | — | 限定在某个班内搜索 |
| | `limit` | number | — | 返回条数上限，1–50，默认 20 |
| `seat-summary` | `classId` | string | ✅ | 班级 ID |

## 权限范围（服务端判定，不是界面隐藏）

| 角色 | 可见范围 |
|---|---|
| 教师 | 仅**自己任教**的班级；查别的班返回 `ORG_FORBIDDEN` |
| 机构管理员 | 本机构全部班级 |
| 平台超管 | **当前选中的那一个机构**，不是全平台 |

越权会被拒绝，这是预期行为，**不要重试**。

## 身份红线

- 学生身份调用本技能的命令 → `TOOL_FORBIDDEN`，不要尝试绕过；
- 只读技能，任何"帮我改一下"的请求都应引导到 `eduseed-class-manage`（管理员）或教师技能。
