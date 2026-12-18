---
name: eduseed-admin-overview
description: ① 机构管理员的本机构概览：班级数、学生数、提交量、挑战数一眼看全;② 适合"我们机构现在什么情况""这个学期有多少班多少人""提交量怎么样";③ 触发词:机构概览、管理概览、总览、我们机构
---

> 宿主工具（0.7.11 起）：如果当前宿主提供 `edu_read` / `edu_write` 工具，读命令（不需要用户确认的，含 when=apply 的 preview）请用 `edu_read`，需要用户确认的写命令必须用 `edu_write`；不提供 bash / run_skill 的会话（如 CogSeed BOT 的个人助手）只能通过这两个工具执行。没有这两个工具时，再按本文件下面的 run-skill / bash 方式调用。


# EduSeed 管理端概览（仅机构管理员）

本技能只做**本机构**的总体查看。要下钻到具体班级看名单，用 `eduseed-class-read`；
要改人/开席位，用 `eduseed-class-manage`。

## 运行时调用方式

```bash
"$COGSEED_NODE" "$COGSEED_PC_DIR/bin/run-skill.cjs" eduseed-admin-overview runtime -- admin-overview '{}'
```

## 命令面

| 命令 | 作用 | 关键载荷 |
|---|---|---|
| `admin-overview` | 本机构规模概览 | — |

## 参数契约

`admin-overview` 不接受参数。范围由服务端按令牌里的机构强制限定，**不能指定别的机构**。

## 返回

```json
{ "ok": true, "org_id": "dfgx", "classes": 5, "students": 128, "submissions": 342, "challenges": 20 }
```

## 权限

- 仅**机构管理员**；
- 平台超管看的是跨机构数据，用 `eduseed-platform-overview`；
- 教师调用 → `TOOL_FORBIDDEN`，属预期行为。
