# skills/ —— 学生/教师 Skill（插件运行时入口）

| Skill | 角色 | 作用 |
|---|---|---|
| `eduseed-student-submit` | 学生 | 查挑战/预检/提交/跟踪（含人工确认） |
| `eduseed-student-aar` | 学生 | 七维复盘（KSTAR 学习信号） |
| `eduseed-student-review` | 学生 | 同伴评审（强制读真实代码） |
| `eduseed-teacher-publish` | 教师 | 建挑战/发布（含人工确认 + 身份校验） |

每个目录 = `SKILL.md` + `scripts/runtime.js`（自包含单文件，run-skill.cjs 契约：
`module.exports = async (args) => result`）。

> P2/P3 阶段落地：运行时从 eduseed-mcp 客户端库 esbuild 打包生成，SKILL.md 从
> cogseed-config/aix-workspace 迁入并重写为插件版（含两条 MVP User Story 的人工确认流）。
