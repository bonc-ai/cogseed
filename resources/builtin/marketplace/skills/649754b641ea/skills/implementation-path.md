---
name: forge-implementation-path
description: Use when a task and design plan are clear enough to decide whether a new agent can be configured with existing capabilities or requires Skill, API, MCP, platform, page, permission, or persistence work.
---

# Forge 实施路径判断

## 目标

把已确认的设计方案转成可执行的实施分工，不把 Agent 外壳、提示词或配置文件误称为真实业务能力。

## 判断顺序

1. **关键依赖探针**：对决定方案成败的数据源、API、Skill、页面和平台动作做最小真实调用，记录可达性、字段完整度、权限和限制；
2. **平台落地**：Skill 是否可导入；所选会话、runtime 与交互方式是否兼容；文件/数据权限和产物展示是否可用；
3. 鉴权、身份映射和数据范围是否明确；
4. 所需 Skill 是否存在且契约匹配；
5. 是否需要任务持久化、状态机、专用页面或写回；
6. 真实输入、输出和失败场景是否已有样例。

关键依赖未探针时只能写“候选”；平台检查未通过时，停止在“平台待联调”，记录日志、版本、复现步骤和责任角色；不要继续用提示词、重试或创建 Agent 外壳掩盖问题。具体规则见 `../references/preflight-and-proof.md` 和 `../references/platform-readiness.md`。

## 输出三种结果

- **可配置**：已有数据源、Skill、工具、权限，只需创建 Agent、Workflow 和输出配置；
- **需扩展**：需要新增 Skill、规则、字段映射或流程；
- **需开发**：需要 API、MCP、宿主工具、鉴权、身份映射、持久化、页面或写回能力。

## 交接要求

使用 `../templates/handoff-package.md`，把每项依赖写成输入、负责人角色、完成证据和当前状态。具体人员未确认时写责任角色，不猜姓名。

## 完成边界

只有真实依赖接通、最小联调通过并形成证据，才可把状态写成“可真实试跑”；仅发出创建请求时写“已提交”，回读到持久化对象后才写“已创建”，完成目标入口的冒烟后才写“已生效”。

