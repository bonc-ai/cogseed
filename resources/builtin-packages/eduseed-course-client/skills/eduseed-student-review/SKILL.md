---
name: eduseed-student-review
description: ① 按 rubric 维度评审他人提交（同伴评审/教师终审），评审前强制读真实代码并做评语质量预检;② 适合"帮我评审这个提交""终审张三的 C3""看看待评审的作业";③ 触发词:评审、终审、打分、反馈、待评审
---

> 宿主工具（0.7.11 起）：如果当前宿主提供 `edu_read` / `edu_write` 工具，读命令（不需要用户确认的，含 when=apply 的 preview）请用 `edu_read`，需要用户确认的写命令必须用 `edu_write`；不提供 bash / run_skill 的会话（如 CogSeed BOT 的个人助手）只能通过这两个工具执行。没有这两个工具时，再按本文件下面的 run-skill / bash 方式调用。


# EduSeed 评审｜同伴评审与教师终审（Plugin 版）

本 Skill 是 EduSeed 课程客户端（Course Plugin）的评审技能，与 `eduseed-student-submit`
共用运行时 `scripts/runtime.js`。评审者读真实代码、按 rubric 反馈，结果回传平台。

## 运行时调用方式

唯一受支持的方式：

```bash
"$COGSEED_NODE" "$COGSEED_PC_DIR/bin/run-skill.cjs" eduseed-student-review runtime -- <命令> '<JSON载荷>'
```

> ⚠️ **不要**用 `node scripts/runtime.js …` 之类的方式直接跑脚本——`run-skill.cjs` 是宿主注入运行时凭证的唯一入口，绕过它就拿不到凭证，需要鉴权的命令会全部 `AUTH_FAILED`。

## 写操作确认（硬门，0.7.11 起）

写命令由 runtime 代码强制确认，不再只靠提示词。始终需要确认：`submit-project`、`submit-and-track`、`submit-review`、`notify`、`publish-challenge`、`publish-from-draft`、`claim-challenge`、`agent-send`；仅 `"mode":"apply"` 时确认（preview 不需要）：`class-add-members`、`seat-grant`。

规则：

- 先做预览/预检（如 `prepare-submission`，或 `class-add-members` / `seat-grant` 的 `"mode":"preview"`），向用户展示将要发生的内容并等待**明确确认**；
- 宿主提供写操作工具（`edu_write`）时，**必须**通过它提交写命令；宿主负责弹确认卡、签发批准文件并执行；
- **不要**自己设置 `EDUSEED_WRITE_APPROVAL_FILE`，**不要**伪造批准文件；
- runtime 返回 `CONFIRM_REQUIRED` / `CONFIRM_EXPIRED` / `CONFIRM_MISMATCH` / `CONFIRM_INVALID` 说明尚无有效确认：停下来向用户重新确认，不要绕过；
- 用户取消或参数变化后必须重新确认。

## 凭证由宿主注入（不要自行查找）

`EDUSEED_*`（SERVER_URL / API_KEY / STUDENT_ID / ROLE）由 CogSeed 在**技能运行的那一刻**注入技能进程，随本次运行结束即收回。因此：

- bash 里 `printenv` 看不到 `EDUSEED_*` **是正常的**，不代表凭证缺失；
- **不要**用环境变量判断凭证是否存在，**不要**全盘 `find` / `grep` 搜凭证文件，**不要**用桌面或下载目录里的历史 `*-config-*.json`（可能是别的学号的旧配置）；
- 需要鉴权的命令**只用上面那条命令**即可，凭证会自动到位；`health` 是免鉴权端点，通过**不代表**凭证有效；
- 报 `AUTH_FAILED` 时，正确处置是引导学生在 CogSeed 里重新授权（连接 → 插件 → EduSeed 教育平台 → 重新授权）。

## 本技能常用命令

| 命令 | 评审中的用途 |
|---|---|
| `get-dashboard` | 看待评审队列/统计 |
| `get-evaluation` | 确认目标提交的 AI 初评（`{"submissionId":...}`） |
| `get-challenge` | 拿 rubric_dimensions（逐维度打分依据） |
| `submit-review` | **提交评审（唯一写入命令）**：`{"evaluatorType":"peer","submissionId","score","feedback"}` 或教师 `{"evaluatorType":"teacher",...,"action":"accept|return","submissionRecordId?"}` |

## 评审工作流

1. **确认分配** — 同伴评审：平台校验分配关系（未被分配 → 403，不要尝试评任意提交）
2. **读真实代码（强制）** — clone 到本地 worktree，用文件工具查看源码/README/提交历史；
   **不允许只读项目摘要就打分**
3. **按 rubric 打分** — 逐维度给分，汇总 0-100
4. **结构化反馈** — 每个维度一句话评语 + 具体到代码位置/函数名
5. **提交评审** — `submit-review`：
   - 同伴：`evaluatorType:"peer"`（平台校验分配关系）
   - 教师：`evaluatorType:"teacher"` + `action`（accept→COMPLETED；return→RETURNED_FOR_REVISION），走消息总线

## 评语质量预检（提交前自检）

- ✅ ≥50 字，具体到代码（"src/main.py 硬编码 API key"，不是"挺好的"）
- ✅ 有建设性建议（"建议改成环境变量"）
- ❌ 全维度满分（疑似橡皮图章，需说明理由）
- ❌ 复制粘贴模板评语

## 教师终审附加规则（教师反馈最终优先级）

- AI 初评是参考，教师裁定是权威
- 分差 >15 分时平台标注"高偏差请复核"——教师应说明调整理由
- 教师终审会由运行时自动记录 KSTAR episode（读代码/采纳建议/ΔR 视角）

## 停止规则

未被分配评审（平台 403）；代码无法访问（报告而非编造）；用户取消。

## 失败行为

never_review_without_reading_code；never_score_without_rubric；
never_fabricate_code_references；return_completed_and_uncompleted_parts

## 版本检查（skill 自动更新）

开始评审前执行 `plugin-version`：`update_required` 为 true 时先升级插件再继续；`update_available` 提示可升级。
