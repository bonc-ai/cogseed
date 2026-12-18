## 0.7.12 — 2026-12-15

- **修复读路径**：CogSeed BOT 的个人助手会话默认禁用 bash / run_skill（scoped workspace），
  只注入技能模型无法执行。宿主（BOT/桌面）新增只读宿主工具 `edu_read`：按命令策略执行
  不需要确认的教育 runtime 读命令（写命令仍必须走 `edu_write` 确认卡）；带 `workdir` 的
  本地读写命令要求 workdir 位于当前助手工作空间内。
- 8 个 SKILL.md 补充宿主工具指引：`edu_read` 读、`edu_write` 写；无这两个工具的宿主
  继续按 run-skill / bash 方式调用。runtime 命令面与写门（0.7.11）不变。

## 0.7.11 — 2026-12-15

- **写操作确认硬门**：manifest 新增 `command_policy`（10 条写命令：8 条始终确认；
  `class-add-members` / `seat-grant` 仅 `mode:"apply"` 确认；每条带 `role`，与 runtime 命令面对齐）；runtime 执行写命令前必须校验
  宿主签发的 `EDUSEED_WRITE_APPROVAL_FILE`（单次、绑定命令与完整参数、带过期时间）。
  缺文件/过期/参数不符/非法 JSON 均零副作用拒绝，分别返回
  `CONFIRM_REQUIRED` / `CONFIRM_EXPIRED` / `CONFIRM_MISMATCH` / `CONFIRM_INVALID`；
  manifest 缺 `command_policy` 或不可读时整包 fail-closed（`POLICY_UNAVAILABLE`）。
  读命令不受影响。
- 技能文档（8 个技能）统一补充：宿主提供 `edu_read` / `edu_write` 时优先/必须使用；
  个人助手等禁用 bash / run_skill 的会话通过这两个工具执行。
- 技能文档（学生提交 / 学生评审 / 教师发布 / 班级管理）补充“写操作确认”规则：
  写命令必须经宿主写工具 `edu_write` 发起，禁止自行设置或伪造批准文件。
- 质量门：`validate-plugin.mjs` 校验 `command_policy`；`validate-package.mjs` 增加通用结构校验；
  新增写门契约测试（策略清单 / 无批准文件拒绝 / 单次消费 / 过期与不匹配 / apply 判定 / 读命令放行 / 缺策略 fail-closed）。
- **宿主兼容性**：0.7.11 起写命令需要宿主签发批准文件，宿主必须同步实现 `edu_write` 写工具
  与确认卡（协议见 `docs/write-approval-protocol.md`），否则写命令 fail-closed。
  发布顺序：先合入宿主侧改动，再下发 0.7.11 包。

## 0.6.14 — 2026-12-12

- 发布成功后**主动失效挑战列表缓存**：此前缓存 90 秒且不失效，发布后立刻
  `list-challenges` 自检会看不到新条目，误判发布失败。
- `rubricDimensions` 支持数组：此前只接受字符串，模型传数组会被静默丢弃，
  导致平台预检把评分维度算成 0（"权重合计 100（当前 0）"）。
- 教师发布技能补齐评分维度的**真实规则**：≥3 维、每维需 `id`、合计 100、
  每维 ≥2 正面信号 + ≥1 负面信号，并给出可直接照抄的示例。

## 0.6.13 — 2026-12-11

- **发布不再空转**：`publish-challenge` 成功后回读挑战列表，返回**真实** `challenge_id`
  （此前把受理号写成 `task:${task_id}` 冒充编号，导致后续核实 404/403，一次 185ms 的
  发布被拖成数十秒）。
- 教师发布技能：删除「用 get-task 轮询取编号」的错误指引（发布任务无 student_id，
  教师令牌查询必然 403）；明确飞书群公告由平台自动触发，无需调用 `notify`。
- 教师发布技能：要求同时传结构化 `rubricDimensions`，否则平台预检权重为 0，
  shadow 放行但 enforce 会被拒。
- 授权/发布文案：AI 初评回填时间统一为"约 1 分钟"（沿用 0.6.12）。

## 0.6.12 — 2026-12-11

- **提交不再"转圈"**：`submit-and-track` 升为默认路径（工具内轮询，约 10 秒返回终态）；
  手动 `get-task` 仅在降级时使用且**最多 3 次**，禁止 shell sleep 长轮询。
- **请求不再无限挂起**：运行时所有平台请求加 deadline（GET 10s / 写 30s）。
  此前是裸 `fetch`，平台不回包时技能进程会永久等待。
- 授权文案修正：AI 初评回填时间由"1-5 分钟"改为"约 1 分钟"。
- 背景：2026-12-11 实测平台 4 秒完成提交+初评并发出飞书通知，客户端因缺少超时与
  逐轮轮询仍在转圈，回合被中断。

## 0.6.11 — 2026-12-11

- 授权口径对齐 OAuth：四个技能（submit / review / aar / teacher-publish）的 `AUTH_FAILED`
  处置不再引导用户到平台 `/companion` 生成 API Key，改为在 CogSeed 里重新授权
  （连接 → 插件 → EduSeed 教育平台 → 重新授权）。
- 学生手册、教师手册、README、troubleshooting 同步：激活改为"浏览器同意一次"，
  删除手工粘贴 API Key 的步骤。
- 背景：CogSeed 已改为回环地址 OAuth 回调（RFC 8252 §7.3），凭据由授权流程自动注入；
  旧文案会让模型在授权尚未完成时误导用户去手工生成密钥。

## 0.6.10 — 2026-11-25

- 确认卡修复：宿主不再把整份 payload 塞进 iframe URL，改为 `ready`/`init` postMessage 下发，避免长 AAR/项目摘要触 URL 长度与编码边界。
- 确认卡新增 `submit-project` 必填校验：缺 `studentId`/`challengeId`/`projectTitle`/`githubRepoUrl`/`projectSummary`/`aarText`/`selfEvaluationText` 时禁用确认按钮并提示，不再让用户在卡片阶段“看起来能点、平台才报错”。
- 兼容旧载荷：`提交身份`/`项目摘要`/`项目简介`/`selfEvaluation` 自动归一为平台英文字段。
## 0.6.9 — 2026-11-12

- 推荐固定 3 条：runtime 强制 `limit=3`（忽略模型传入的 5/6），卡片只渲染前 3 条，避免“第一次 3 条、第二次 5 条”。
- 推荐卡片领取状态持久化：按 student_id 隔离存 localStorage，领取后 iframe 重挂载/历史卡片仍显示“已领取”，不重复点。
- 无学习证据时「换一批」禁用并显示“暂无更多推荐”；卡片 busy 锁从 15s 提升到 120s，覆盖实际 30s+ 刷新。
- 推荐 payload 补 `student_id`，用于多账号同机时隔离卡片本地领取状态。
- 质量门增加固定 3 条与领取状态持久化静态校验。
- CogSeed 1.5.0 敏感路径审批：路径型审批显示“访问路径 …”，处理完成后审批卡折叠为“已允许/已拒绝”，不再保留禁用按钮。
## 0.6.8 — 2026-11-11

- 完成课程无关化：移除运行时代码里最后一个默认包名 `aix-course-elite20`（自动更新 pkgName 改为通用包名 `eduseed-course-client`，仍可被 `EDUSEED_PKG_NAME` 覆盖）。
- 0.6.7 已移除 manifest 的 `course_id`；0.6.8 同时验证同一安装包在 sias `aix-course-elite20` 与 dfgx `experience-portfolio` 两种课程下都能推荐。
- 平台 `/api/plugin/version` 已按当前身份返回真实 course_id（sias=aix-course-elite20 / dfgx=experience-portfolio），不再写死。

## 0.6.7 — 2026-11-11

- 课程无关化：manifest 移除硬编码 `course_id: aix-course-elite20`；插件改为通用课程客户端，当前课程由登录账号/授权班级解析，不再只适用于西亚斯。
- 质量门允许 manifest 无 course_id；平台 `/api/plugin/version` 不再返回写死的课程 ID，改为按当前身份解析真实 course_id。
- CogSeed 内置包/安装包同步 0.6.7；西亚斯原有链路保持兼容。
- 已知边界：dfgx 当前没有可用于 E2E 的学生测试凭证；平台数据已按班/课隔离，插件运行时会走当前账号的课程。

## 0.6.6 — 2026-11-11

- 测试硬化：`PlatformClient.track` 对注入/模拟 client 改为可选调用，避免单测/替代实现因缺 track 崩溃。
- 命令清单快照更新为 35 条（含 list/download-challenge-materials）。
- 运行时/单元测试全量 134 pass；插件质量门 35 命令通过。

## 0.6.5 — 2026-11-11

- 修复推荐卡片动作语义：`看全部挑战` 从 `type:cancel` 改为 `type:action`，不再与 `plugin-cancel` 冲突；动作只做 `list-challenges`，禁止领取/下载。
- 修复 `换一批`：提示词硬限制只调用一次 `recommend-challenges` 并重建卡片，禁止 list-challenges/bash/本地探索，避免长时间“工具执行中”。
- 修复卡片底部按钮被 iframe 截断/误点：卡片主体滚动、`看全部挑战/换一批` 操作栏吸底；点击后显示“正在换一批/正在打开”并 15s 兜底恢复。
- 卡片缓存版本戳更新到 `v=20261111`。
- 修复来源：2026-11-11 人工鼠标/键盘验收（曾因 iframe 坐标误点触发一次 C7 测试领取，领取记录已清理）。

## 0.6.4 — 2026-11-10

- 统一用户/提示词文案：全部改为「领取并下载」（卡片、SKILL、文档），消除“领这个”歧义。
- 包体压缩：4 份相同 runtime 改为 1 份 `shared/runtime.js` + 4 个轻量 wrapper；包体由约 3.6MB 降至约 1.5MB。
- 权限收紧：仅保留 `<EDUSEED_SERVER_URL>`；文件写权限按真实导出目录（`challenge-*/`、`*_完整资料/`、`*_材料/`、`*_正文/`）声明；models 加 DeepSeek V4 Flash。
- 配置/文档：`class-profile` 不再写死 3000；teacher 角色补 review skill；C03 示例改 C3；命令清单补 `list-challenge-materials` / `download-challenge-materials` 两条材料命令（共 35 条）。
- 缓存：挑战缓存 identity 加入角色+班级，降低换班/切角色读到旧列表。
- 埋点：新增平台 `/api/plugin/events` 与插件推荐/领取/下载事件上报（只计数，best-effort）。
- 校验：插件质量门 35 命令冒烟通过。

## 0.6.3 — 2026-11-10

- 推荐卡片按钮改为「领取并下载」；点击后由 Agent 执行 claim-challenge，随即 export-challenge-pack 下载资料包到当前工作区。
- SKILL 增加「领取即下载」硬性流程：pwd 取工作区 → export-challenge-pack → 列出真实文件清单（CHALLENGE.md/challenge.yaml/rubric.json/materials）→ 给出开始步骤；下载失败不回滚领取、不得编造文件。
- 真机验证：C3C 推荐卡片点击「领取并下载」→ claim 落库 + 5 个文件（CHALLENGE.md 9.6KB、rubric.json 2.4KB、challenge.json 2.9KB、challenge.yaml 630B、materials/C3C.pdf 355KB）+ 对话汇报文件清单/评分权重/开工第一步。
- 版本注入 0.6.3；插件质量门通过。

## 0.6.2 — 2026-11-10

- 推荐提示词生产化：学生提交技能新增「推荐类回复验收协议」「能力推荐与领取」章节、歧义/不触发规则、推荐失败兜底、领取前必须用户确认；推荐后必须创建可点击卡片。
- 推荐卡片修复：同时兼容平台 raw data `items` 与插件 runtime `recommendations` 两种载荷；宿主模板做归一化，并加脚本版本参数防旧缓存。
- 版本号注入：四个 skill runtime 重新打包为 0.6.2。
- 验证：本地源码版 CogSeed 真实对话 9 组（触发/歧义/不触发/领取），卡片与 claim 落库通过；插件质量门 33 命令冒烟通过。

# Changelog

## v0.5.4 (2026-09-12) —— 修掉"绕过宿主入口"的调用说明（凭证找不到的根因）

### 修复
- **删除 SKILL.md 里的 `node scripts/runtime.js …` 兜底写法**：该写法绕过宿主唯一的技能入口 `run-skill.cjs`，拿不到宿主在技能运行时注入的 `EDUSEED_*` 凭证，所有需要鉴权的命令必然 `AUTH_FAILED`；agent 照此路径执行后会误判"凭证没配置"，转而去搜索本机凭证文件（实测造成约 7 分钟纯损耗）。该写法同时也违反宿主质量规则 `quality/rules/skill-runner.ts`（`node …/scripts/…` 判为违规）。
- 4 份 SKILL.md 新增「凭证由宿主注入（不要自行查找）」章节：`printenv` 看不到 `EDUSEED_*` 属设计如此、不要用环境变量判断凭证是否存在、不要全盘搜索凭证文件、不要使用桌面/下载目录里的历史 `*-config-*.json`、`health` 免鉴权通过不代表凭证有效、`AUTH_FAILED` 的正确处置是重新生成 Key 而非关闭授权校验。
- `docs/troubleshooting.md`：`AUTH_FAILED` 处置补充"先确认调用方式"；新增「提示 AUTH_FAILED / agent 反复找凭证」故障路径；自动更新章节里 `node <CogSeed安装器>/cogseed-pkg.cjs` 修正为 `"$COGSEED_NODE" "$COGSEED_PC_DIR/bin/cogseed-pkg.cjs"`。

### 变更
- 版本 0.5.3 → 0.5.4（runtime/manifest/package.json 同步）

### 注意
- 内置版（随 CogSeed 发版）必须同步 `cogseed-dev/resources/builtin-packages/_builtin.json` 的 `source_version`，否则宿主 `decideSeedAction` 判定 `skip`，已安装用户拿不到本次修复。


## v0.5.3 (2026-09-09) —— 提交前 GitHub 绑定预检（防串作业配套）

### 新增
- `get-my-binding`：查询本人 GitHub 绑定状态（走平台 /api/students/me），未绑定返回提示
- SKILL 工作流新增步骤 3「resolve_github_binding」：提交前必须查绑定，未绑定 → 停止并引导学生去设置页绑定，绝不发起 submit-project（平台对未绑定提交直接拒收）

### 变更
- 版本 0.5.2 → 0.5.3（runtime/manifest/package.json 同步）


## v0.5.2 (2026-09-09) —— 修复确认卡片黑屏 + 包名对齐

### 修复
- 确认卡片黑屏根因：插件协议 cogseed-plugin:// 按注册表包名解析，而 0.4.2 去品牌化时把 SKILL 模板与 package.json 改成了 aix-course-elite20（注册表名仍是 eduseed-course-client）→ iframe 加载失败黑屏。统一改回 eduseed-course-client（SKILL 模板/confirm-host.html/package.json/runtime 更新器兜底名）
- course_id 保持不变（aix-course-elite20 是课程 ID，非包名）

### 变更
- 版本 0.5.1 → 0.5.2（runtime/manifest/package.json 同步）


## v0.5.1 (2026-09-08) —— 课程级公共资料通道（P3：体系文档/先修课/群公告与参考资料）

### 新增
- `list-course-materials`：课程级公共资料清单（scope=system-docs | prereq | reference，走平台 /api/courses/materials）
- `download-course-materials`：下载课程级公共资料到本地工作区（保留子目录结构，相对路径逐段防穿越校验）
- 平台未拉取入库时优雅降级：NO_MATERIALS（提示"等平台拉取入库后再试"），不阻塞其它流程

### 变更
- 版本 0.5.0 → 0.5.1（runtime CURRENT_PLUGIN_VERSION / manifest / package.json 同步）
- SKILL 命令表补充两个 P3 命令（学生/教师两份）


## v0.5.0 (2026-09-08) —— G3/G4 完整资料通道：正文全文 + 材料下载 + 一键打包

### 新增
- `get-challenge-content`：挑战正文全文（G3 `/api/challenges/content`，CHALLENGE.md/challenge.yaml/rubric.json），可选 workdir 落盘到 `<workdir>/挑战<id>_正文/`
- `export-challenge-pack`：一键导出挑战完整资料包（任务卡+正文+材料 → `<workdir>/挑战<id>_完整资料/`，含 README 与 SHA-256 清单，可复核）
- 材料清单/下载默认过滤平台混入的 macOS `._*` AppleDouble 垃圾文件，并在结果中报告 `junk_skipped` 数量

### 修复
- 修复「cogseed 下载挑战资料只有 26 字段任务卡、无正文无材料」的根因：插件命令面补齐平台 9-07 上线的 G3/G4 接口
- manifest 写权限面扩到 `挑战*_正文/**` 与 `挑战*_完整资料/**`

### 变更
- 版本 0.4.2 → 0.5.0（runtime CURRENT_PLUGIN_VERSION / manifest / package.json 同步）


## v0.4.2 (未发布) —— 去品牌化：通用课程客户端

### 变更
- 名称/描述去课程化（EduSeed 课程客户端；kind=eduseed-course-plugin）
- 描述改为面向用户的产品口径（学生/教师能力一览；评分经 AI 初评、教师终审）
- course.yaml 改为课程档案占位模板（权威内容在平台，不进插件）
- 移除 knowledge/course-source-readme.md（课程专属挑战索引不进插件，做薄原则）
- SKILL.md / README / 学生手册文案去 elite20 品牌
- runtime 日志标签 [aix-course-plugin] → [eduseed-plugin]（4 个技能同步）
- course_id 经插件面板配置或 EDUSEED_COURSE_ID 注入；课程内容与数据保持全部在服务端
- 自动更新恢复默认关闭（安全审查 E-P2c）：显式 EDUSEED_PLUGIN_AUTOUPDATE=1 才启用静默更新（修复重打包夹带反转 #179）

## v0.2.1 (2026-08-28) —— 挑战列表带"肉"

### 变更
- list-challenges 输出补 brief/objective（学生列表直接看到每关简介与目标，不用点进详情）

## v0.2.0 (2026-08-27) —— 活插件：技能静默自动更新

### 新增
- 技能静默自动更新：命令后限流检查版本公告栏（6h），发现新版本自动升级（cogseed-pkg update 安全扫描 / git pull 降级），全程不打断使用
- install.sh / install.ps1：安装时把 token 持久化到插件 git 配置（自动更新凭证），今后升级无需重新输 token
- 更新状态文件 ~/.eduseed/plugin-update-state.json（含错误计数与 24h 退避）
- 开关：EDUSEED_PLUGIN_AUTOUPDATE=0 可关闭静默更新
- troubleshooting.md 增补「插件版本与静默自动更新」排障节

### 变更
- plugin-version 提示语：新版本改由后台静默升级
- 运行时打包注入版本 0.2.0（PLUGIN_VERSION define）

## v0.1.0 (2026-08-25) —— 首个可交付版本

### 新增
- Course Plugin 完整形态：一个 Git 仓库 = 一门课（私有分发，教育能力不开源）
- 4 个角色技能（学生提交/复盘/评审 + 教师发布），SKILL.md + 自包含运行时（21+1 命令，run-skill 契约）
- 课程内容冻结 v1.0：20 个挑战完整定义（C1/C2/C3 补齐）+ 每挑战结构化 rubric（5 维度×100 分 + 红线）
- 付费开启激活门：安装不授权、激活才计数（平台 /api/license/check 授权中心）
- class-profile 运行时生效：换表=换班（env 优先，文件兜底）
- 知识包 4 篇（交付物规范/AAR 模板/Git 规范/AI 协作方法）
- 手册三件套（学生/教师/排障）
- 安装脚本 install.sh（macOS/Linux）+ install.ps1（Windows）
- 插件质量门 validate-plugin.mjs + GitHub Actions CI

### 变更
- MCP 连接器 → 插件运行时（skills/*/scripts/runtime.js 直调平台 API）；MCP 兼容层保留
- manifest license：per-class-paid / student-seat + teacher-seat

### 兼容性
- CogSeed ≥ 1.0.0（bin/cogseed-pkg.cjs + bin/run-skill.cjs 契约）
- 平台：三端分离 v2.0 + 授权中心（feishu 模式）
- Node.js ≥ 20

## v0.1.1 (2026-08-26) —— 插件做薄（内容全量服务端化）

### 移除
- challenges/ 与 rubrics/（20 挑战内容不再随插件分发；运行时学生本就实时查平台/飞书，属冗余副本）
- 对齐超哥指示："所有东西放服务器，客户端只是查"

### 变更
- 版本化内容库迁至 eduseed-platform/content/frozen/（随平台部署）
- 质量门新增"插件不得携带课程内容"防呆检查
- 内容源仓库（编辑部）已回写 C1/C2/C3 完整定义

### 无变化
- 4 技能、运行时、授权门、class-profile、手册，均不受影响

## v0.4.0 (2026-08-30) —— 插件自带工作台（CogSeed 插件 UI v1）

### 新增
- manifest.json 增加 `ui` 段（entry=ui/index.html + 命令允许面 commands），声明插件自带界面
- ui/ 工作台（纯前端，经 CogSeed `cogseed-plugin://` 沙箱协议 + cogseedPlugin bridge 调用本插件运行时）：
  - 学生侧：挑战列表/详情、提交表单（确认后写入）、任务轮询、AI 初评展示、我的提交、进度
  - 教师侧：发布新挑战表单（轮询确认挑战编号）、挑战列表
  - 未配置引导：无 API Key 时提示先到 CogSeed 插件详情页「平台配置」填写
- 依赖 CogSeed develop（含「连接 › 插件」插件中心 + packages.ui.* IPC + cogseed-plugin 协议）
