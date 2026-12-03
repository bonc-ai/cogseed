# 报销智能体：七要素代码对照

> 配合 `../../skills/task-agent-design.md` 使用。设计到某个要素、想知道"报销是怎么落地的"，在这里查。
>
> - 只列函数名和行号，不复制代码。代码片段在模式库 `patterns/` 里。
> - 是参照，不是模板。字段名、状态名、规则属于报销业务，新项目不要照搬。
> - 路径前缀：develop 仓库 `resources/reimbursement/skills/reimbursement-package/`，下文简写 `报销/`；代码在 `报销/lib/expense_skill/`，下文只写文件名。行号于 2026-11-05 对照 develop 分支 zip 包核对。

## 1. 任务实例

| 设计决策 | 代码位置 | 为什么这样做 |
|---|---|---|
| 一单一个目录，按"员工 / 单号"定位 | `store.py` `TaskStore.task_dir` 第 179 行；`locate` 第 185 行 | 不同员工、不同单的数据天然隔开；找任务靠单号，不靠"最近一次对话" |
| 创建时锁整个工作区，不只锁这一单 | `store.py` `create` 第 273 行（注释说明：同一单号可能被两个员工同时请求） | 只锁单个任务目录，挡不住两个会话同时建同号 |
| 同号再建直接报错，提示用 resume 继续 | `store.py` `_create_locked` 第 296 到 300 行，错误码 `TASK_EXISTS` | 防止同一笔报销被建成两单 |
| 同一单号出现多个目录时停下，不自己挑 | `store.py` `locate` 第 201 行 | 宁可报错让人核对，也不猜用哪个 |

## 2. 生命周期

| 设计决策 | 代码位置 | 为什么这样做 |
|---|---|---|
| 对外只有两个状态：`ready` / `incomplete` | `service.py` `_refresh_status` 第 1946 行 | 状态少，规则就清楚；细节由缺口列表表达 |
| `ready` 的条件写死：无阻断缺口且确认的是当前修订 | `model.py` `report_status` 第 223 行；`confirmed_current` 第 217 行 | 状态由数据算出，Agent 改不了 |
| 每次修改都重算缺口、规则、状态 | `service.py` `_derive_task` 第 1064 行；`gaps.py` `recompute` 第 131 行 | 改了数据却没重算，状态就会说谎 |
| 读改写全程持锁，修订号对不上就拒绝 | `store.py` `mutate` 第 357 行，第 368 到 370 行报 `REVISION_CONFLICT` | 两个会话同时改，结果是叠加而不是互相覆盖 |
| 每个修订留快照和日志，任一版本可读回 | `store.py` `_append_journal` 第 580 行；`read_revision` 第 620 行 | 出问题能查"当时是什么样" |

## 3. 材料与字段溯源

| 设计决策 | 代码位置 | 为什么这样做 |
|---|---|---|
| 可修改字段白名单 | `items.py` `EDITABLE_FIELDS` 第 29 行 | 白名单外的字段不能被 Agent 随手写入 |
| 来源方式固定 4 种：识别、用户说、推断、用户改 | `items.py` `METHODS` 第 65 行 | 下游能区分"机器读的"和"人确认的" |
| 每个值记来源材料、方式、可信度、原件位置 | `items.py` `_record_provenance` 第 136 行 | 每个数能追到哪张票哪个位置 |
| 没有来源的新值，清掉旧来源，不继承 | `items.py` `_record_provenance` 第 145 到 149 行 | 防止新值挂着旧票据的来源，看起来有据可查 |
| 修改走统一入口，旧值进历史 | `items.py` `update_field` 第 214 行；`_history` 第 161 行 | 改动可追溯 |
| 原件按单存放，同名不同内容拒绝覆盖 | `store.py` `write_evidence` 第 632 行；路径检查 `_ensure_contained` 第 68 行 | 原件不被悄悄替换，路径逃不出本单目录 |

## 4. 规则盒

| 设计决策 | 代码位置 | 为什么这样做 |
|---|---|---|
| 规则集中放在一份配置里 | `报销/config/rbox-rules.v2.1.0.json`（22 条：21 条 `confirmed`，1 条 `pending`）；加载 `rbox.py` `load_registry` 第 73 行 | 规则不散在代码和提示词里，改规则不用改代码 |
| 每条带编号、版本、来源、适用范围、授权状态 | `rbox.py` `evaluate` 第 473 到 478 行 | 缺来源写"来源待确认"，不留空 |
| 没授权的规则结果固定为 `not_checked` | `rbox.py` 第 483 到 484 行 | 没批准的规则不能让检查显示"通过" |
| 只有本地且结果为待定或失败的阻断规则才阻断 | `rbox.py` 第 487 行 | 下游才能检查的规则不在本地卡人 |
| 员工补充的事实单独记录，可清除 | `rbox.py` `record_observation` 第 114 行；`clear_observation` 第 187 行 | 规则判断用的事实也有来源 |

## 5. 人工关卡

| 设计决策 | 代码位置 | 为什么这样做 |
|---|---|---|
| 确认必须带本人原话 | `service.py` `confirm` 第 1384 到 1388 行 | 会话内确认唯一的留痕就是原话 |
| 修订号不是当前版本，拒绝 | `service.py` 第 1393 到 1400 行，`CONFIRMATION_STALE` | 用户确认后又改了数据，旧确认不能用 |
| 摘要和用户看到的内容不一致，拒绝 | `service.py` 第 1401 到 1408 行，`DIGEST_MISMATCH`；摘要算法 `model.py` `ready_view_digest` 第 265 行 | 证明"确认的就是看到的那份" |
| 还有阻断缺口，不能确认 | `service.py` 第 1409 到 1417 行，`BLOCKERS_PRESENT` | 不能确认一份还没填完的单 |
| 确认人不是申请人本人，拒绝 | `service.py` 第 1418 到 1431 行，`IDENTITY_MISMATCH` | 不能代他人确认 |
| 确认、出包、校验在一次调用里做完 | `service.py` `finalize` 第 1467 行 | 中间不留"确认了但没出包"的半截状态 |

## 6. 外部系统与副作用

| 设计决策 | 代码位置 | 为什么这样做 |
|---|---|---|
| 本地包只生成 OA 交接包，不直接操作 OA | `oa_handoff.py` `build_oa_handoff` 第 59 行（注释说明：浏览器能力自己再做页面、字典、授权检查） | 写外部系统的风险隔离到专门能力 |
| 写 OA 由独立能力完成，只到保存草稿 | develop 仓库 `resources/reimbursement/skills/oa-reimbursement/SKILL.md` 第 26 行、第 39 到 40 行 | 保存要本单单独授权；最终提交不做 |
| 出包前核对摘要，确认后改了就不能出包 | `service.py` `package` 第 1565 行；第 1576 行 `DIGEST_MISMATCH` | 交接包只从已确认的冻结版本生成 |
| 交接带幂等键，同键不同内容拒绝 | `service.py` `handoff` 第 1879 到 1880 行 | 重试不会登记两次，也不会被另一份内容覆盖 |
| 对外契约版本单独存 | `报销/config/agent-contract.json`，读取 `version.py` 第 40 行 | 双方按版本对接，读不到写 `unknown` |

## 7. 交付状态分层

| 设计决策 | 代码位置 | 为什么这样做 |
|---|---|---|
| 交接状态只有 5 种：`pending` / `accepted` / `rejected` / `unknown` / `not_sent` | `service.py` `handoff` 第 1852 到 1858 行 | "发出去了"和"对方收了"分开 |
| 对方接受或拒绝，必须有接收方和回执编号 | `service.py` 第 1862 到 1866 行 | 没回执就不能说成功 |
| 只能给已完成、已校验的包登记回执 | `service.py` 第 1871 到 1872 行 | 草稿包不能被登记成已交付 |
| 本地登记的回执标明"未独立核实" | `service.py` 第 1885 行，`assurance` 字段 | 如实说明保证强度 |
| 核心已存、附属步骤失败时，报"待恢复"并给重试方法 | `service.py` 第 845 行 `core_committed_pending_recovery`；`handoff` 第 1893 到 1903 行 | 调用方知道核心已成功，不会重复执行 |
| 包由独立校验器复核，校验器不导入生成代码 | `报销/verify/verify_expense_report_package.py` `validate` 第 266 行、`manifest_cross_checks` 第 108 行（第 9 到 16 行只导入标准库） | 生成和校验用同一份代码，错了也会"自洽" |
| 保证强度分级写成文档 | `报销/references/boundaries.md` 第 1 节、第 4 节 | 能证明什么、不能证明什么写在明处 |

## 附：报销代码地图（`lib/expense_skill/`，共 43 个文件）

与七要素直接相关的：

| 分组 | 文件 | 一句话 |
|---|---|---|
| 存储 | `store.py` | 任务目录、文件锁、修订号、快照、日志、原件 |
| 存储 | `integrity.py` | 载荷完整性检查 |
| 领域 | `model.py` | 状态规则、确认是否对应当前版本、摘要 |
| 领域 | `items.py` | 费用行、字段白名单、来源记录 |
| 领域 | `gaps.py` | 缺口计算（阻断 / 提醒） |
| 领域 | `materials.py` | 材料登记 |
| 规则 | `rbox.py` | 规则盒加载、授权判断、执行 |
| 规则 | `policy.py` | 制度配置 |
| 交付 | `service.py` | 对外入口：创建、修改、确认、出包、交接 |
| 交付 | `packaging.py` | 打包 |
| 交付 | `verifier.py` | 包内校验 |
| 外部 | `oa_handoff.py` | OA 交接包 |
| 外部 | `version.py` | 契约版本 |
| 公共 | `errors.py` | 错误码和退出码 |

其余文件（材料识别、工作簿渲染、业务表单、场景追问等）属于报销业务本身，新项目按自己需要另做。

## 能学到什么

1. 七要素在报销里都落成了代码里的硬检查，不靠 Agent "记得"。设计时每个要素都要能说出"由哪段检查保证"。
2. 报销对外状态只有两个，复杂度放在缺口列表里。新项目先想清楚缺口有哪些，状态自然就少。
3. 报销没有的能力（宿主签名、外部事实核验）明写"没有"。新项目也要敢写"没有"。
