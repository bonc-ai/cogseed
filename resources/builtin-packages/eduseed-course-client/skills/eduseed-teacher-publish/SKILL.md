---
name: eduseed-teacher-publish
description: ① 教师用自然语言创建挑战：补全必填项→展示发布摘要→等待人工确认→写入平台+飞书→返回挑战编号；学生身份调用会被运行时拒绝;② 适合"创建一个新挑战""把这份作业发下去""周五截止的个人作品集作业";③ 触发词:发布、发作业、新挑战、建挑战
---

> 宿主工具（0.7.11 起）：如果当前宿主提供 `edu_read` / `edu_write` 工具，读命令（不需要用户确认的，含 when=apply 的 preview）请用 `edu_read`，需要用户确认的写命令必须用 `edu_write`；不提供 bash / run_skill 的会话（如 CogSeed BOT 的个人助手）只能通过这两个工具执行。没有这两个工具时，再按本文件下面的 run-skill / bash 方式调用。


# EduSeed 教师发布｜自然语言建挑战（Plugin 版，MVP US-1）

本 Skill 是 EduSeed 课程客户端（Course Plugin）的教师侧入口。运行时为
`scripts/runtime.js`（与其它技能同一份自包含运行时，角色由 `EDUSEED_ROLE=teacher` 决定）。

## 运行时调用方式

唯一受支持的方式：

```bash
"$COGSEED_NODE" "$COGSEED_PC_DIR/bin/run-skill.cjs" eduseed-teacher-publish runtime -- <命令> '<JSON载荷>'
```

run_skill 工具等价形式：`{skill_id:"eduseed-teacher-publish", script:"runtime", args:["<命令>","<JSON>"]}`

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
- 报 `AUTH_FAILED` 时，正确处置是引导教师在 CogSeed 里重新授权（连接 → 插件 → EduSeed 教育平台 → 重新授权）。

## 命令面（教师视角）

| 命令 | 作用 | 关键载荷 |
|---|---|---|
| `publish-challenge` | **发布挑战（唯一写入命令）** | `{"title","deadline","deliverables","rubric","brief?","objective?","requiredDeliverables?","rubricDimensions?"}` |
| `list-challenges` / `get-challenge` | 查已有挑战（避免重复） | `{"challengeId":...}` |
| `get-challenge-content` | 挑战正文全文（G3） | `{"challengeId":...}` 可选 `workdir` |
| `export-challenge-pack` | 一键导出挑战完整资料包（任务卡+正文+材料） | `{"challengeId":...,"workdir":"/abs/path"}` |
| `list-challenge-materials` / `download-challenge-materials` | 挑战材料清单/下载（G4，自动过滤 `._*` 垃圾件） | `{"challengeId":...,"workdir":"/abs/path"}` |
| `list-course-materials` / `download-course-materials` | 课程级公共资料清单/下载（P3：system-docs/prereq/reference） | `{"scope":"system-docs","workdir":"/abs/path"}` |
| `get-dashboard` | 班级统计（学生进度/提交） | — |
| `submit-review` | 教师终审（accept/return） | `{"evaluatorType":"teacher","submissionId","score","feedback","action","submissionRecordId?"}` |
| `notify` | 飞书通知（class_group/student_dm/teacher_dm） | `{"target":"class_group","text":...}` |
| `agent-send` / `agent-inbox` / `agent-contacts` | P3394 师生互通 | — |
| `health` | 平台连接检查 | — |

> 班级 / 学员 / 席位相关命令已拆到 `eduseed-class-read`（只读）与
> `eduseed-class-manage`（管理），本技能只负责教学。

## 发布工作流（MVP US-1：自然语言建挑战 + 人工确认）

1. **解析意图** — 从教师自然语言提取：标题 / 截止时间 / 交付物 / 评分标准 / 背景 / 目标
2. **查重** — `list-challenges` / `get-challenge` 确认没有同题挑战（有则提示，不重复发布）
3. **补全必填项** — 缺 deadline / deliverables / rubric 时逐个问教师补齐；
   rubric 可选用 4 套类型模板（build/explore/research/product）帮教师生成初稿。
   **`rubric` 只写自由文本不够**：必须同时传结构化 `rubricDimensions`，否则平台
   预检把文字 rubric 当 JSON 解析失败 → 0 个维度 → 判定「权重合计必须为 100（当前 0）」。
   当前 shadow 模式只告警放行，切到 enforce 后这类发布会**直接被拒**。

   `rubricDimensions` 的平台硬性规则（`lib/server/challenge-rubric.ts` 的 `validateRubric`）：
   - **至少 3 个维度**（2 个维度即使分数配平也不合格）
   - 每维必须有 **`id`**（缺 `id` 的整行会被丢弃）、`label`、`weight`
   - **权重合计必须正好 100**
   - 每维至少 **2 个正面信号**（`signals`）+ **1 个负面信号**（`negativeSignals`）
   - `id` 不可重复

   形态：可直接传数组，也可传 JSON 字符串（两者都接受）。示例：
   ```json
   [
     {"id":"runnable","label":"可运行性","weight":40,"signals":["双击能打开","无控制台报错"],"negativeSignals":["白屏"]},
     {"id":"complete","label":"交付齐全","weight":30,"signals":["三件齐全","命名清晰"],"negativeSignals":["缺文件"]},
     {"id":"readable","label":"说明可读","weight":20,"signals":["讲清做了什么","讲清怎么开"],"negativeSignals":["只有一句话"]},
     {"id":"evidence","label":"证据真实","weight":10,"signals":["截图是实际运行画面"],"negativeSignals":["截图是设计稿"]}
   ]
   ```
4. **发布摘要人工确认（硬性）** — 展示完整摘要：标题/背景/目标/截止/交付物（含通配符）/Rubric 摘要/
   GitHub pointer/提交方式，然后问"确认发布吗？";**只在教师明确确认后**执行发布。
   失败行为：`never_publish_without_user_confirm`
5. **发布** — `publish-challenge`（平台校验教师身份；学生调用返回 `ROLE_DENIED`）
6. **读取结果并按原样回报** — `publish-challenge` 成功后**直接**返回真实挑战编号：
   - `challengeId` 即平台编号（形如 `ch_mxj5wiqy`），**直接回报教师，不需要再查任何接口**
   - 若返回里带 `warning`（同名多条 / 回读失败），如实转达并建议用 `list-challenges` 核对
   - **不要再调用 `get-task` 取编号**：发布任务的 `student_id` 为空，教师令牌查它必然
     返回 403「无权访问此任务」，那是任务归属模型的限制，不是发布失败
   - **飞书群公告由平台在发布成功时自动发出**，不需要调用 `notify`；
     `notify` 只用于教师额外主动通知（例如单独提醒某个学生）
   - 发布失败时按平台返回的 `error.message` 如实转达，不臆造原因


### 确认卡片（GUI 模式，硬性要求）

**具备 create_artifact 工具时必须使用「确认卡片」，禁止退化为纯文字确认**。仅当卡片创建失败或工具不可用时才允许文字确认，且必须在回复中明确说明原因：

1. 创建 artifact（title=「待确认：发布挑战」），含两个文件：
   - `index.html`：确认卡片宿主模板（附录 A，**原样使用**，不要增删改动）
   - `confirm-config.json`：`{"op":"publish-challenge","payload":{…完整写入载荷…}}`
2. 对话中会渲染出插件确认面板（载荷摘要 + 确认/取消按钮）；
3. 等待用户操作：
   - 收到 `{"action":"plugin-confirm","op":"publish-challenge","payload":…}` → 用该 payload 执行第 5 步 `publish-challenge`；
   - 收到 `{"action":"plugin-cancel",…}` 或用户文字取消 → 停止写入，按用户意见修改；
4. 用户未点击时**不得**执行写入。

### 附录 A：确认卡片宿主（index.html 模板）

```html
<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>确认卡片</title>
</head>
<body style="margin:0;background:transparent">
<script src="__cogseed/bridge.js"></script>
<script>
(function () {
  'use strict';
  var frame = document.createElement('iframe');
  frame.style.cssText = 'width:100%;border:0;display:block;min-height:340px';
  frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  document.body.appendChild(frame);

  function sendToChat(payload) {
    if (window.cogseedArtifact && typeof window.cogseedArtifact.send === 'function') {
      window.cogseedArtifact.send(payload);
      return;
    }
    try { parent.postMessage({ __cogseedArtifact: true, type: 'submit', payload: payload }, '*'); } catch (e) {}
  }

  fetch('./confirm-config.json')
    .then(function (r) { if (!r.ok) throw new Error('no config'); return r.json(); })
    .then(function (c) {
      var q = new URLSearchParams();
      q.set('op', String((c && c.op) || ''));
      q.set('payload', JSON.stringify((c && c.payload) || {}));
      frame.src = 'cogseed-plugin://eduseed-course-client/ui/confirm.html?' + q.toString();
    })
    .catch(function () { frame.remove(); });

  window.addEventListener('message', function (ev) {
    var d = ev.data;
    if (!d || typeof d !== 'object' || d.__cogseedPlugin !== true) return;
    try { if (ev.source !== frame.contentWindow) return; } catch (e) { return; }
    if (d.type === 'resize') {
      var h = Number(d.height);
      if (isFinite(h) && h > 0) frame.style.height = Math.min(Math.max(h, 120), 900) + 'px';
      return;
    }
    if (d.type === 'confirm') {
      sendToChat({ action: 'plugin-confirm', op: String(d.op || ''), payload: d.payload });
      return;
    }
    if (d.type === 'cancel') {
      sendToChat({ action: 'plugin-cancel', op: String(d.op || '') });
      return;
    }
  });
})();
</script>
</body>
</html>```

## 缺失字段处理（不直接发布）

- 缺 deadline → 提示补充
- 缺 rubric → 提示补充（或选类型模板）
- 缺 required_deliverables → 提示补充（支持 * 通配符）
- 缺 GitHub pointer → 提示补充

## 付费授权（激活门，硬性）

- 命令执行前不再做课程席位校验（2026-12-12 移除：收费在发账号环节，插件内不再设第二道许可门）。

## 版本检查（skill 自动更新，硬性）

- 每次开始课程任务前，先执行 `plugin-version`：
  - `update_required: true` → **立即停止**，告知必须升级（`cogseed-pkg update aix-course-elite20`，用 PLUGIN_TOKEN）；
  - `update_available: true` → 提示可升级，不阻塞当前任务；
  - 已是最新 → 继续。

## 身份红线

- 本 Skill 只在教师 Agent（EDUSEED_ROLE=teacher + 教师 api_key）下工作；
- 学生身份调用 `publish-challenge` 会被运行时拒绝（ROLE_DENIED）——不要尝试绕过；
- AI 只生成发布草稿，最终发布决定权在教师（人工确认步骤）。

## 停止规则

metadata 缺失且教师未补充；教师未确认发布摘要；用户取消。

## 失败行为

never_publish_incomplete_metadata；never_fabricate_deadline_or_rubric；
never_publish_without_user_confirm；return_completed_and_uncompleted_parts
