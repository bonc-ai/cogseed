---
name: eduseed-student-submit
description: ① 帮学生查挑战、预检交付物、提交项目并跟踪评分闭环（查→检→确认→交→跟踪），提交前必须向学生展示摘要并等待人工确认;② 能力推荐：当学生表达"我该学什么/推荐几个挑战/准备开始做挑战/下一步做什么/领取挑战"时，调用 recommend-challenges 返回匹配挑战，学生确认（点卡片「领取并下载」或说“领 X”）后用 claim-challenge 领取，并立即 export-challenge-pack 下载资料包、列出实际文件清单再开始（与 Web 端「领取并下载」同思路）;③ 适合"看看 C3 要交什么""检查我项目缺什么""提交 C3""我上次评分多少""我该学什么""推荐个挑战";④ 不适用：调试代码报错、询问某道题的具体评分细节、与学习选择无关的闲聊——这些不调用推荐;⑤ 触发词:我该学什么、推荐挑战、挑战推荐、下一步做什么、领取挑战、挑战、提交、交作业、交付物、评分、评审;⑥ 推荐类回复必须交付可点击卡片：有 create_artifact 工具时，推荐后必须用 create_artifact 渲染「为你推荐挑战」卡片（内含「领取并下载」按钮），禁止只用 Markdown 表格代替；⑦ 误触发确认：不确定是否要推荐时，先问"要我给你推荐 3 个挑战吗？"，学生否认则继续原任务
---

> 宿主工具（0.7.11 起）：如果当前宿主提供 `edu_read` / `edu_write` 工具，读命令（不需要用户确认的，含 when=apply 的 preview）请用 `edu_read`，需要用户确认的写命令必须用 `edu_write`；不提供 bash / run_skill 的会话（如 CogSeed BOT 的个人助手）只能通过这两个工具执行。没有这两个工具时，再按本文件下面的 run-skill / bash 方式调用。


# EduSeed 学生提交｜挑战提交闭环（Plugin 版）

## 推荐类回复的验收协议（最高优先级，先读这一节）

当学生表达"推荐几个挑战 / 我该学什么 / 下一步做什么 / 没方向 / 哪个适合我"时，本轮必须按固定顺序完成三步，**缺一步都算未完成**：

1. `recommend-challenges` 调用成功（拿云端画像推荐，不能自己看列表猜）；
2. **调用 `create_artifact` 创建「为你推荐挑战」卡片**（文件：`index.html` 用本 SKILL 最后的「附录 B：推荐卡片宿主模板」原样；`recommend-config.json` 内容 `{"payload": <recommend-challenges 返回 data>}`），让学生可以在对话里点「领取并下载 / 换一批 / 看全部挑战」；
3. 给 3 条以内的文字摘要（最推荐哪条 + 理由 + 下一步），并说明"点卡片里的「领取并下载」即可领取并下载资料包；也可以直接回我挑战名"；
4. 用户点「领取并下载」（或明确说“领 X”）后：claim-challenge → **立即 export-challenge-pack 下载到当前工作区** → 把实际文件清单告诉用户 → 告诉用户可以开始做；**不要只领取不下载，也不要把下载留到下一轮再问**。

> 硬性：**禁止只输出 Markdown 表格/文字推荐而不创建卡片**；只有 `create_artifact` 工具在宿主不可用或调用报错时，才允许降级为文字，并必须在回复里说明"卡片不可用：<原因>"。卡片是推荐的主交付，文字只是摘要。



本 Skill 是 EduSeed 课程客户端（Course Plugin）的学生侧入口。运行时为技能脚本
`scripts/runtime.js`（自包含单文件，直接调平台 HTTP Agent API，**不再走 MCP 连接器**）。

## 首次使用（激活向导，onboarding）

1. 缺凭据 / CONFIG 类报错（形如 `缺少必需环境变量: EDUSEED_...`）→ 引导学生到
   CogSeed「连接 → 插件 → EduSeed 教育平台」卡片，点「连接教育平台」
   （已连过则点「重新授权」），在浏览器里完成一次同意即可。
   凭据由 OAuth 授权后自动注入，**不要让用户手工生成或粘贴 API Key，
   也不要让用户自己配置环境变量**；
3. 激活后建议先跑 `list-challenges` 冒烟，确认能看到挑战列表再开始正式使用。

## 运行时调用方式

唯一受支持的方式（CogSeed 内，bash 工具）：

```bash
"$COGSEED_NODE" "$COGSEED_PC_DIR/bin/run-skill.cjs" eduseed-student-submit runtime -- <命令> '<JSON载荷>'
```

新版 run_skill 工具等价形式：`{skill_id:"eduseed-student-submit", script:"runtime", args:["<命令>","<JSON载荷>"]}`

> ⚠️ **不要**用 `node scripts/runtime.js …` 之类的方式直接跑脚本。`run-skill.cjs` 是宿主
> 注入运行时凭证的唯一入口，绕过它就拿不到凭证，所有需要鉴权的命令都会 `AUTH_FAILED`。

每次调用 stdout 输出一个 JSON 结果（`{ok, ...}`）。**不得**把多次结果拼进一个 shell 命令的管道再喂给用户，必须逐步读取、逐条解释。

## 写操作确认（硬门，0.7.11 起）

写命令由 runtime 代码强制确认，不再只靠提示词。始终需要确认：`submit-project`、`submit-and-track`、`submit-review`、`notify`、`publish-challenge`、`publish-from-draft`、`claim-challenge`、`agent-send`；仅 `"mode":"apply"` 时确认（preview 不需要）：`class-add-members`、`seat-grant`。

规则：

- 先做预览/预检（如 `prepare-submission`，或 `class-add-members` / `seat-grant` 的 `"mode":"preview"`），向用户展示将要发生的内容并等待**明确确认**；
- 宿主提供写操作工具（`edu_write`）时，**必须**通过它提交写命令；宿主负责弹确认卡、签发批准文件并执行；
- **不要**自己设置 `EDUSEED_WRITE_APPROVAL_FILE`，**不要**伪造批准文件；
- runtime 返回 `CONFIRM_REQUIRED` / `CONFIRM_EXPIRED` / `CONFIRM_MISMATCH` / `CONFIRM_INVALID` 说明尚无有效确认：停下来向用户重新确认，不要绕过；
- 用户取消或参数变化后必须重新确认。

## 凭证由宿主注入（重要：不要自行查找凭证）

`EDUSEED_SERVER_URL` / `EDUSEED_API_KEY` / `EDUSEED_STUDENT_ID` / `EDUSEED_ROLE`
由 CogSeed **在本次技能运行的那一刻**注入技能进程，随本次运行结束即收回。

因此：

- 在 bash 里 `printenv | grep EDUSEED` **看不到任何东西是正常的**，不代表凭证缺失；
- **不要**用环境变量判断凭证是否存在；**不要**全盘 `find` / `grep` 搜索凭证文件；
- **不要**使用桌面、下载目录里的历史 `*-config-*.json`——那可能是别的学号的旧配置；
- 需要鉴权的命令（`list-challenges` / `get-challenge` / `export-challenge-pack` …）
  **只用上面那条首选命令**即可，凭证会自动到位；
- `health` 是免鉴权端点，它通过**不代表**凭证有效，**不能**作为凭证就绪的依据；
- 若按首选命令仍报 `AUTH_FAILED`，正确处置是引导学生在 CogSeed 里重新授权
  （连接 → 插件 → EduSeed 教育平台 → 重新授权），让浏览器再确认一次。

## 命令面（学生视角，来自 runtime help）

| 命令 | 作用 | 关键载荷 |
|---|---|---|
| `list-challenges` | 已发布挑战列表 | — |
| `get-challenge` | 挑战详情（交付物/rubric/截止） | `{"challengeId":"C3"}` |
| `get-challenge-content` | 挑战正文全文（G3：CHALLENGE.md/challenge.yaml/rubric.json） | `{"challengeId":"C3"}` 可选 `workdir` 落盘 |
| `export-challenge-pack` | 一键导出完整资料包（任务卡+正文+材料，SHA-256 可复核） | `{"challengeId":"C3","workdir":"/abs/path"}` |
| `list-challenge-materials` | 挑战材料清单（G4，已自动过滤平台 `._*` 垃圾件） | `{"challengeId":"C3"}` |
| `download-challenge-materials` | 下载材料到本地工作区（G4，已自动过滤平台 `._*` 垃圾件） | `{"challengeId":"C3","workdir":"/abs/path"}` 可选 `file` |
| `list-course-materials` | 课程级公共资料清单（P3：体系文档/先修课/群公告与参考资料） | `{"scope":"system-docs"}`（prereq / reference） |
| `download-course-materials` | 下载课程级公共资料到本地工作区（P3） | `{"scope":"system-docs","workdir":"/abs/path"}` 可选 `file` |
| `check-deliverables` | 本地交付物检查（离线，非权威） | `{"workdir":"/abs/path","requiredDeliverables":"README.md, src/**"}` |
| `prepare-submission` | 预检报告 + 行动项 + 提交草稿（离线） | 同上 + `githubRepoUrl`,`projectTitle` |
| `submit-project` | 提交（预检→Envelope→task_id） | 见下 |
| `submit-and-track` | 提交并跟踪完整闭环（output contract） | 见下 |
| `get-task` | 任务状态轮询 | `{"taskId":"task-xxx"}` |
| `list-my-submissions` | 我的提交记录 | — |
| `get-evaluation` | 评审详情（AI 初评/教师终审/同伴） | `{"submissionId":"sub-xxx"}` |
| `recommend-challenges` | **能力推荐（005 核心）**：固定返回 3 条匹配挑战 + 推荐理由（runtime 已强制 limit=3；云端画像计算，插件只透传） | `{}` 或 `{"goal":"想练 AI 协作"}`；**不要传 limit>3** |
| `claim-challenge` | **领取推荐挑战**（幂等；只有用户确认后才调用） | `{"challengeId":"E2","source":"recommendation","recommendationRank":1}` |
| `get-dashboard` | 进度仪表盘 | — |
| `get-delta-r` | ΔR 偏差分析（calibration/learning） | `{"submissionId":...}` 或 `{"challengeId":...}` |
| `list-episodes` / `get-episode` / `get-replay-suggestions` | KSTAR 学习记忆 | `{"episodeId":...}` 等 |
| `agent-send` / `agent-inbox` / `agent-contacts` | P3394 师生互通 | `{"toAgentId":...,"text":...}` |
| `health` | 平台连接检查 | — |
| `get-my-binding` | 查询本人 GitHub 绑定状态（提交前预检，未绑定会被平台拒收） | — |

## 能力推荐与领取（005 核心：必须走 recommend-challenges，不能凭挑战列表自行猜）

### 什么时候触发
学生表达以下任一意图时，**先调用 `recommend-challenges`，不要先长篇问问题、不要用 `list-challenges` 代替推荐**：

> 产品口径（2026-11-12）：推荐固定 3 条。runtime 已硬限制，模型/旧客户端传 `limit:5/6` 也会被压回 3；卡片也只展示前 3 条。
- "推荐几个挑战 / 我该学什么 / 下一步做什么 / 我该做什么 / 没方向 / 随便推一个"
- "我想开始做挑战，但不知道选哪个 / 哪个适合我 / 根据我的情况推荐"

### 推荐步骤（硬性）
1. **调用一次** `recommend-challenges`（载荷 `{}`；学生说了目标可带 `{"goal":"..."}`；**runtime 固定 3 条，不需要也不要传 limit**）。
2. 只使用返回的 `recommendations`（`items`）做推荐；推荐理由只能引用返回的 `reasons / basis / mode / targetFamilies / currentProficiency`，**禁止自行编造能力百分比、挑战难度、截止日期或"系统推荐"**。
3. 如果返回 `ok:false` 或 `items` 为空：
   - 如实说"推荐暂时不可用/暂时没有可推荐挑战"，给出失败原因；
   - 可再用 `list-challenges` 返回**事实列表**，但必须明确"这不是推荐"；
   - 不得编造推荐，不得把 `list-challenges` 的结果伪装成画像推荐。
4. 推荐结果用简洁文字总结（3 条以内，标注最推荐及其理由），**同时**按下面"推荐卡片"创建可交互卡片（`create_artifact` 可用时）。

### 推荐卡片（让用户"点这个推荐"）
`create_artifact` 可用时，必须创建 artifact（title=「为你推荐挑战」），包含两个文件：
- `index.html`：使用下面【附录 B：推荐卡片宿主模板】原样；
- `recommend-config.json`：`{"payload": <recommend-challenges 返回的 data 原样>}`。
对话中会渲染推荐卡片，学生可点「领取并下载」「换一批」「看全部挑战」——**卡片不会直接写库**，点击后通过 postMessage 回到对话，由你执行对应命令。
如果 `create_artifact` 不可用或创建失败：退化为文字推荐，并在回复里明确说明"卡片不可用"，不要假装卡片已展示。

### 用户点击卡片 / 文字确认后的动作
- 收到 `{"action":"plugin-confirm","op":"claim-challenge","payload":{challengeId,challengeTitle,source,recommendationRank}}`：
  - 这是**用户明确确认领取**，调用 `claim-challenge`（`challengeId`、`source:"recommendation"`、`recommendationRank`）；
  - **领取成功后立即下载资料包（与 Web 端「领取并下载」一致，不要等用户再点一次/再问一次）**：
    1. 先执行 `pwd` 取当前工作区绝对路径（不要用 `COGSEED_PC_DIR` 当工作区）；
    2. 调用 `export-challenge-pack`：`{"challengeId":"...","workdir":"<pwd 结果>"}`（优先用 `run_skill` 工具；宿主不提供时再用 bash 的 `run-skill.cjs`）；
    3. 用返回的 `dir` / `files`（必要时再 `ls`/`find`）整理**实际文件清单**：至少列出 `CHALLENGE.md`、`challenge.yaml`、`rubric.json`、`materials/` 下文件及数量；文件不存在/下载失败要如实说，不能编造；
    4. 回复顺序：**已领取** → **资料包路径** → **文件清单** → **接下来 3 步**（先读 CHALLENGE.md/rubric，再按交付物开工，最后预检提交）→ 问"现在开始做吗？"；
    5. 若 claim 成功但 export 失败：不要回滚领取，明确报告"已领取、资料包下载失败 + 错误原因/重试方式"，不要假装有文件。
  - claim 失败：报告错误码与可执行补救，不重试绕过。
- 收到 `plugin-cancel` / 学生文字说"先不领"：**只用于取消领取**；停止，不调用 claim。不要把 `view-all-challenges` 当成 cancel。
- 收到 `{"action":"plugin-action","op":"refresh-recommendation"}`：
  - **只调用一次** `recommend-challenges`（沿用上次参数），用返回数据重建卡片/文字；
  - 如果 `basis.confidence=0` 且 `attempts=0`（还没有学习证据），说明刷新不会产生新推荐，不要反复调用；如实告诉学生“先完成/提交一关”。
  - **禁止**在本轮 `list-challenges`、`pwd`、`ls`/`find`/bash、读本地技能文件、claim/export/download；不要让用户等长尾；
  - 如果平台排序没变，如实说“平台本次排序未变”，仍然展示卡片；不要自己拼凑其他挑战。
- 收到 `{"action":"plugin-action","op":"view-all-challenges"}`：
  - **只调用** `list-challenges`，展示全部挑战，并标注“这是完整列表，不是推荐”；
  - **禁止** claim/export/download/bash/读本地文件；不要把该动作当成取消或领取。
- 卡片按钮点击是**有界动作**：每轮只做上面指定的一件事，不探索本地技能、不读文件、不跑 bash（`run_skill` 除外），避免用户点击后长时间“工具执行中”。
- 学生只问推荐、没有说"领/就这个/帮我领取"时：**不要自动 claim-challenge**；问一句"要我先领取第 1 个吗？"。

### 领取后的下一步（硬性：领取即下载）
领取成功后**必须在本轮立即**执行 `export-challenge-pack`，把资料包落到当前工作区，并汇报实际文件清单；这是 Web 端「领取并下载」的对话等价流程，不是可选项。之后可继续 `get-challenge`（详情）/ `get-dashboard`（进度）。不要重复领取；`claim-challenge` 是幂等命令。

### 极短/歧义输入（防误触发，也防瞎猜）
- 学生只发「推荐」两个字、且当前对话没有课程挑战上下文：先问一句「你是要课程挑战推荐吗？」；确认后再走推荐流程。不要凭猜测罗列商品/内容/挑战等多种推荐。
- 不要编造「以前平台凭证没配置/上次失败」等历史原因；只有本次工具真实返回的错误才能说。
- 学生问「C3 要交什么 / 某个挑战的交付要求」：用 `get-challenge`（必要时 `get-challenge-content`），**不调用 `recommend-challenges`**。
### 不该触发推荐的场景
调试代码报错、问某道题的具体评分细节、提交/评审/查看已选挑战、与学习选择无关的闲聊 → 正常处理原意图，**不要调用 recommend-challenges**。

### 失败行为（推荐专属）
never_fabricate_recommendations；never_use_list_challenges_as_recommendation；
never_claim_without_user_confirmation；never_auto_claim_on_recommend；never_claim_twice。

### 附录 B：推荐卡片宿主模板（artifact index.html，原样使用）

```html
<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>为你推荐挑战</title></head>
<body style="margin:0;background:transparent">
<script src="__cogseed/bridge.js"></script>
<script>
(function () {
  var frame = document.createElement('iframe');
  frame.style.cssText = 'width:100%;border:0;display:block;min-height:420px';
  frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  document.body.appendChild(frame);
  function sendToChat(payload) {
    if (window.cogseedArtifact && typeof window.cogseedArtifact.send === 'function') {
      window.cogseedArtifact.send(payload); return;
    }
    try { parent.postMessage({ __cogseedArtifact: true, type: 'submit', payload: payload }, '*'); } catch (e) {}
  }
  fetch('./recommend-config.json').then(function (r) { return r.json(); }).then(function (c) {
    var payload = (c && c.payload) || {};
    // 兼容 recommend-challenges 包装形状：{recommendations:[...]} → 卡片统一读 items
    if (!payload.items && Array.isArray(payload.recommendations)) {
      payload = Object.assign({}, payload, { items: payload.recommendations });
    }
    frame.src = 'cogseed-plugin://eduseed-course-client/ui/recommend-card.html?payload=' + encodeURIComponent(JSON.stringify(payload)) + '&v=20261111';
  }).catch(function () { frame.remove(); });
  window.addEventListener('message', function (ev) {
    var d = ev.data;
    if (!d || typeof d !== 'object' || d.__cogseedPlugin !== true) return;
    try { if (ev.source !== frame.contentWindow) return; } catch (e) { return; }
    if (d.type === 'resize') {
      var h = Number(d.height);
      if (isFinite(h) && h > 0) frame.style.height = Math.min(Math.max(h, 160), 900) + 'px';
      return;
    }
    if (d.type === 'confirm') { sendToChat({ action: 'plugin-confirm', op: String(d.op || 'claim-challenge'), payload: d.payload }); return; }
    if (d.type === 'cancel') { sendToChat({ action: 'plugin-cancel', op: String(d.op || '') }); return; }
    if (d.type === 'action') { sendToChat({ action: 'plugin-action', op: String(d.action || '') }); return; }
  });
})();
</script>
</body>
</html>
```
"""## 九步工作流（继承课程提交技能模板，不可跳过）

### Phase A — 只读校验（步骤 1-4，无后端写入）

1. **validate_submission_inputs** — 必填项存在性/URL 形状；AAR ≠ 自评链接。失败：`INPUT_MISSING` / `INPUT_MALFORMED`
2. **resolve_student_record** — `health` 确认连接；身份由平台从 x-api-key 解析（不可伪造）。失败：`AUTH_FAILED`
3. **resolve_github_binding**（2026-09-09，防串作业硬门）— `get-my-binding` 查本人 GitHub 绑定状态：**未绑定 → 立即停止，明确告知学生先去学生端【设置 → GitHub 绑定】填写用户名后再提交，绝不发起 submit-project**（平台对未绑定提交会直接拒收）；已绑定 → 记录绑定的用户名，进入下一步。教师已代填/挑战豁免时同样以 `get-my-binding` 返回为准放行。
4. **resolve_challenge_record** — `get-challenge` 查挑战；确认 deadline/status 开放。失败：`CHALLENGE_NOT_FOUND` / `CHALLENGE_CLOSED`
5. **stage_challenge_materials**（G3+G4，2026-09-08）— 若学生要做题且该挑战有材料：`download-challenge-materials` 把材料落到 `<workdir>/挑战<id>_材料/`；需查看挑战正文全文时用 `get-challenge-content`（可选 `workdir` 落到 `<workdir>/挑战<id>_正文/`）。**只落盘、只回报文件清单与路径，绝不把材料内容整读进上下文**；缺材料则跳过（`NO_MATERIALS` 不是失败）。失败：`DOWNLOAD_FAILED`（可让学生稍后重试，不阻塞提交）。平台材料目录混有的 macOS `._*` 垃圾文件已由运行时自动过滤（结果含 `junk_skipped` 计数）。
6. **validate_artifact_links** — `check-deliverables` + `prepare-submission` 本地通配符检查 + GitHub 指针；完整报告每个检查项。失败（软）：`REPO_PATTERN_MISMATCH` / `README_MISSING`

### 步骤 4.5 — 提交摘要人工确认（MVP User Story，硬性）

在调用 `submit-project` / `submit-and-track` 之前，必须：
1. 向学生展示**提交摘要**：**提交身份（学号，取自运行时 submit 结果的 studentId，A2-2 硬性）**、**挑战名称（challengeTitle，取自 get-challenge 返回的 title）**、挑战 ID、项目标题、GitHub 仓库、**项目简介（projectSummary，平台必填）**、AAR/自评字数、交付物检查结果、缺件清单；
2. 明确提问："将以 <学号> 身份提交，确认吗？（回复'确认'后才会写平台）"；
3. **只在学生明确确认后**执行写入。学生未确认/要求修改 → 停止并列出待改项。
失败行为：`never_submit_without_user_confirm`


### 确认卡片（GUI 模式，硬性要求）

**具备 create_artifact 工具时必须使用「确认卡片」，禁止退化为纯文字确认**。仅当卡片创建失败或工具不可用时才允许文字确认，且必须在回复中明确说明原因：

1. 创建 artifact（title=「待确认：提交项目」），含两个文件：
   - `index.html`：确认卡片宿主模板（附录 A，**原样使用**，不要增删改动）
   - `confirm-config.json`：`{"op":"submit-project","payload":{…完整写入载荷…}}`。硬性字段（少一个确认按钮会被禁用）：`studentId`（= 运行时 submit 结果的 studentId；`提交身份` 仅作兼容别名）、`challengeTitle`（= get-challenge 的 title）、`challengeId`、`projectTitle`、`githubRepoUrl`、**`projectSummary`（平台必填，缺它会被平台判「缺少项目简介」）**、`aarText`、`selfEvaluationText`（或 `selfEvaluation` 兼容）。
2. 对话中会渲染出插件确认面板（载荷摘要 + 确认/取消按钮）；
3. 等待用户操作：
   - 收到 `{"action":"plugin-confirm","op":"submit-project","payload":…}` → 用该 payload 执行第 5 步 `submit-project`；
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

### Phase B — 写入阶段（步骤 5-9）

5. **create_or_update_submission_record** — `submit-project`（载荷：studentId/challengeId/githubRepoUrl/projectTitle/**projectSummary**/aarText(≥10字)/selfEvaluationText(≥10字)/isPublic/reviewMode；可选 workdir+requiredDeliverables 触发预检）。`projectSummary` 是平台必填，确认卡与写入载荷必须同时包含；返回 task_id
6. **generate_submission_summary** — 拿到**终态**后组装教授向 `summary_markdown`
> **提交与终态规则（硬性）**：
>
> - **默认用 `submit-and-track` 一步完成**：提交 + 工具内部轮询，约 10 秒返回终态。
>   一次工具调用就能拿到 `completed` / `failed`，**不要自己写轮询循环**。
> - 只有在 `submit-and-track` 不可用、或它返回的仍是非终态时，才用 `submit-project`
>   拿 task_id 再手动 `get-task`，且**最多 3 次**（间隔 2 秒）。
>   **禁止用 shell sleep 做长轮询**——每次轮询都是一次完整模型往返，
>   "轮询 2 分钟"实际会拖成 5-10 分钟，用户在界面上看到的就是一直转圈。
> - 终态后分叉：
>   - `completed`（result 含 submissionId；pendingReview=true 表示 AI 初评异步回填中）→
>     **立即结束本轮回复**，告诉学生"提交成功，AI 初评约 1 分钟回填，稍后可以问我
>     「我上次评分多少」，或等飞书「AI 初评完成」通知"。**禁止再轮询等待
>     evaluationId / 分数**——评分是异步的，继续等只会拖长回合。
>   - `failed`（result.error 带平台错误文案）→ **如实转告学生该文案**（缺必填项、
>     仓库/交付物问题等，以平台返回为准），按文案修复后重新提交，再确认终态。
>     错误处理只认平台返回的 error 文案，不臆造、不绕过、不为特定错误另设流程。
>   - 3 次手动轮询后仍未到终态 → 按最后一次看到的状态如实说明并结束（pending /
>     processing 表示平台还在处理，**不是失败**，不要误报失败）。
7. **trigger_self_evaluation** — 平台自动触发 AI 初评；`get-evaluation` 查分项/优缺点/建议
8. **update_portfolio_index** — 平台自动生成作品集条目
9. **notify_professor_or_course_owner** — 平台飞书通知（学生 + 班级群）

## 授权说明

- 课程使用授权在**发放教育账号**环节完成：能登录平台的账号即可使用课程插件。
- 插件执行命令前**不再**向平台做课程席位校验（2026-12-12 移除，避免重复收费控制）。

## 版本检查（skill 自动更新，硬性）

- 每次开始课程任务前，先执行 `plugin-version`：
  - `update_required: true` → **立即停止课程操作**，告诉学生"插件版本过低，必须升级"，
    并按《排障手册》升级步骤执行（`cogseed-pkg update aix-course-elite20`，用 PLUGIN_TOKEN）；
  - `update_available: true` → 提示学生"有新版本，建议说「升级课程插件」"，不阻塞当前任务；
  - 已是最新 → 继续。
- 升级完成后再继续原任务；不得用旧版本强行执行被平台要求升级的功能。

## 输出契约

```yaml
outputs:
  submission_record_id: string        # 后端记录 ID（经 task 轮询获取）
  submission_status: enum             # draft|submitted|validated|failed
  validation_report: {checks:[{name,passed,detail}], passed_count, failed_count}
  evaluation_record_id: string|null
  portfolio_update_status: enum       # updated|skipped|failed
  summary_markdown: string            # 教授向摘要
```

## 错误分类

| 错误码 | 处理 |
|---|---|
| `INPUT_MISSING(field)` | 明确列出缺失字段 |
| `DUPLICATE_LINK` | AAR 与自评同链接 → 要求区分 |
| `AUTH_FAILED` / `CHALLENGE_CLOSED` | 报告原因，不重试不绕过 |
| `ROLE_DENIED` | 学生不可发布/越权（发布是教师命令） |

## 停止规则

用户停止；缺交付物且不补充；平台 401/503；挑战已关闭；**学生未确认提交摘要**。

## 失败行为

never_invent_submission_content；never_skip_local_check；never_submit_without_aar；
never_submit_without_user_confirm；return_completed_and_uncompleted_parts

输出必须包含：action_summary、evidence、open_questions、stop_reason
