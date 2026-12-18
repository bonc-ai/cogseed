# EduSeed 课程客户端（CogSeed Course Plugin）

> 课程无关的薄客户端：学生「查挑战-开发-提交-评审-复盘」+ 教师「建挑战-发布-终审」完整闭环。
> 课程内容与业务数据全部在 EduSeed 平台（飞书多维表 + GitHub 内容仓库），本插件只是接入层。
> 依据：《AI+X教育智能体方案价值与课程接入CogSeed机制_doc-v0.1》+《AI+X教育Plugin转型技术方案_v0.1》

## 1. 这是什么

通用 **Course Plugin**（包名 `eduseed-course-client`；不绑定单一课程），可安装、可授权、可升级。包含：

- `manifest.json` —— 客户端身份/版本/兼容性/授权声明（kind=eduseed-course-plugin）
- `skills/` —— 学生/教师 SKILL.md + 运行时脚本（直接调平台 API，不再走 MCP connector）
- `course/` —— 课程档案模板 + class-profile（飞书班级配置，换表=换班）
- `knowledge/` `docs/` —— 通用方法材料与手册（随包分发，给人看）
- `connectors/` —— 平台端点 + 飞书表映射模板（可插拔组件）

> 做薄原则：**课程内容（挑战定义/评分标准/学习路径）不随插件分发**，全部在服务端
> （飞书挑战任务表为运行时权威 + 平台 content/frozen 为版本化内容库）；学生查挑战实时问平台。
> 换课/换班 = 平台登记/调整课程与班级；插件按当前登录账号的授权班级自动解析课程，客户端代码零改动。
> `EDUSEED_COURSE_ID` 只作为调试/显式覆盖，不再需要按课程改 manifest。

## 2. 安装（CogSeed 内）

**方式 A（推荐）**：在 CogSeed 对话里说：
> "帮我安装 EduSeed 课程客户端插件"（学校提供安装链接/token）

**方式 B（终端）**：
```bash
# macOS / Linux
PLUGIN_TOKEN=<学校发放的只读token> bash install.sh
# Windows（PowerShell）
$env:PLUGIN_TOKEN="<学校发放的只读token>"; powershell -ExecutionPolicy Bypass -File install.ps1
```

安装后：
1. SkillLoader 自动加载 `skills/` 下 4 个技能（学生 3 + 教师 1，按角色取用）；
2. 无需再配置任何 MCP 自定义连接器；
3. 零 npm 依赖，运行时为自包含单文件（Node 20+ 内置能力，macOS/Windows 通用）。

> 插件仓库是私有的：安装需学校发放的只读 token（有效期 ≤30 天，一校一发放）。
> 内置版随 CogSeed 发版后，此安装路径仅保留给内部开发验证。
> 手册：docs/student-guide.md · docs/teacher-guide.md · docs/troubleshooting.md

## 3. 激活（零配置，浏览器同意一次）

1. CogSeed 里打开「连接 → 插件」→ 点「EduSeed 教育平台」卡片；
2. 点「连接教育平台」，浏览器打开平台确认页，用教育账号登录并同意；
3. 返回后角色与学号自动识别（平台 `/api/oauth/binding`），授权徽章显示「已激活」；
4. 说一句"看看我的挑战"即进入课程技能流。

> 授权语义：安装不授权，**激活才计数**（license.model = per-class-paid, unit = student-seat）。
> 课程由当前登录账号/授权班级解析（授权身份 → 班级 → 课程）；`EDUSEED_COURSE_ID` 仅用于调试覆盖。
> 手工填写 API Key 的旧路径已停止使用；凭据由授权流程自动注入，无需用户保存任何密钥。

## 4. 两条主流程（demo 验收）

- 教师："创建一个新挑战：个人作品集网站，周五截止" → 补全必填 → **发布摘要人工确认** → 拿到挑战编号
- 学生："C3 要交什么 / 我做好了，在 ~/projects/c03" → 预检缺件 → **提交摘要人工确认** → 拿到受理编号

## 5. 升级 / 回滚 / 卸载

```bash
$COGSEED_NODE $COGSEED_PC_DIR/bin/cogseed-pkg.cjs update eduseed-course-client  # 升级到仓库最新 commit
$COGSEED_NODE $COGSEED_PC_DIR/bin/cogseed-pkg.cjs disable eduseed-course-client # 停用（保留安装）
$COGSEED_NODE $COGSEED_PC_DIR/bin/cogseed-pkg.cjs enable eduseed-course-client  # 重新启用
$COGSEED_NODE $COGSEED_PC_DIR/bin/cogseed-pkg.cjs remove eduseed-course-client  # 卸载（下课）
```

回滚 = 安装指定旧 commit（或旧版本 tag 的仓库地址）。

## 6. 与平台/飞书/GitHub 的关系

| 组件 | 角色 | 可插拔方式 |
|---|---|---|
| EduSeed 平台 | 业务大脑（评分/总线/审计/P3394/授权中心） | 换 `EDUSEED_SERVER_URL` |
| 飞书多维表 | 业务数据主存储 | 换 class-profile（换表=换班） |
| GitHub | 内容仓库（课程权威源）+ 学生作品仓库校验 | 课程在平台登记（Courses 表 + tag）；按挑战 `github_repo` 字段指向 |

## 7. 已知问题（known_issues）

- [ ] 单班模型：一个 class-profile = 一个班；多 Class Run 管理（增/删/换 + 挑战与席位按班隔离）未实现（PRD v0.1 §5.1/§5.2）；
- [~] 发布/提交/评审/入班/开席位等写操作的"人工确认"自 0.7.11 起为 runtime 硬门（manifest `command_policy` + 宿主签发的批准文件；协议见 `docs/write-approval-protocol.md`）；宿主需同步提供 `edu_write` 写工具并签发批准文件；confirm 参数与草稿态仍无（PRD v0.1 EDU-TCH-02/07、EDU-STU-05/08）；
- [ ] 发布无幂等键，失败重试可能重复建 Challenge；提交为 60s 窗口去重（PRD v0.1 EDU-TCH-09/EDU-STU-10）；
- [ ] marketplace 付费安装清单与授权计数为后置项（P7）。

## 8. 支持

- Owner：EduSeed 平台团队；反馈走任务工单 `COGSEED-*`；
- 完整验收清单见《AI+X教育Plugin转型技术方案_v0.1》§5、§6。
