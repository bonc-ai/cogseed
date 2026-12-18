---
name: eduseed-platform-overview
description: ① 平台超管的总览：全部机构规模、跨机构对比、操作审计查询;② 适合"平台现在几个机构""哪个机构学生最多""最近谁改了东西";③ 触发词:平台概览、机构对比、审计、操作记录、全平台
---

> 宿主工具（0.7.11 起）：如果当前宿主提供 `edu_read` / `edu_write` 工具，读命令（不需要用户确认的，含 when=apply 的 preview）请用 `edu_read`，需要用户确认的写命令必须用 `edu_write`；不提供 bash / run_skill 的会话（如 CogSeed BOT 的个人助手）只能通过这两个工具执行。没有这两个工具时，再按本文件下面的 run-skill / bash 方式调用。


# EduSeed 平台运营概览（仅平台超管）

三个只读命令，全部跨机构。**不含任何写操作**——平台超管首期只读。

## 运行时调用方式

```bash
"$COGSEED_NODE" "$COGSEED_PC_DIR/bin/run-skill.cjs" eduseed-platform-overview runtime -- <命令> '<JSON载荷>'
```

## 命令面

| 命令 | 作用 | 关键载荷 |
|---|---|---|
| `org-list` | 全部机构概览 | — |
| `platform-stats` | 跨机构对比 | — |
| `audit-search` | 查询操作审计 | `{"action?":"publish","limit?":20}` |

## 参数契约

| 命令 | 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|---|
| `org-list` | — | — | — | 返回机构名、状态、班级数、学生数 |
| `platform-stats` | — | — | — | 返回各机构的班级/学生/提交/有效席位 |
| `audit-search` | `action` | string | — | 按动作名模糊筛选 |
| | `limit` | number | — | 返回条数，1–100，默认 20 |

## 返回示例

```json
// org-list
{ "ok": true, "orgs": [ { "org_id": "dfgx", "org_name": "东方国信", "status": "active", "classes": 5, "students": 128 } ] }

// audit-search
{ "ok": true, "entries": [ { "occurred_at": "2026-12-12T05:34:00Z", "action": "oauth.edu_connect_authorized", "risk_level": "low" } ] }
```

## 红线

- **不返回**参数原文、令牌、密码哈希、学生姓名等敏感信息，只返回摘要字段；
- 仅 `platform_admin` 可用；机构管理员调用 → `TOOL_FORBIDDEN`；
- 只读，任何"帮我改一下"的请求都应引导到管理员技能或平台后台。
