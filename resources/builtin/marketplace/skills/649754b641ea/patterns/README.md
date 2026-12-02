# 模式库 P01 到 P14

每个模式是报销智能体里一个"做成了"的工程做法，抽成通用写法，配报销真实代码和踩过的坑。

- 什么时候读：闸门 2（`forge/design.md` 已批准）之后，按 `../skills/pattern-selection.md` 逐个判断用不用。
- 每个文件六段：要解决的问题、通用做法、什么时候不用或简化、报销怎么写的、报销踩过的坑、必测项。
- **搬做法，不搬内容。** 报销的字段名、状态名、规则属于报销业务，新项目按自己的需求定。
- 代码片段里的路径相对于 develop 仓库 `resources/reimbursement/skills/reimbursement-package/`；P14 例外，注明在 `oa-reimbursement/`。行号于 2026-11-05 对照 develop 分支 zip 包核对。

## 索引

| 编号 | 模式 | 七要素 | 默认 | 报销代码 | 必测项 | 坑 |
|---|---|---|---|---|---|---|
| [P01](P01.md) | 一任务一实例 | 1 任务实例 | 按设计 | `store.py` `create`、`locate` | I12 | T09 |
| [P02](P02.md) | 修订号乐观并发 + 文件锁 | 2 生命周期 | **必选** | `store.py` `locked_task`、`mutate` | I01、I02 | T04、T10 |
| [P03](P03.md) | 幂等写入 | 6 外部系统 | 按设计 | `store.py` `mutate_idempotent` | I03 | T19 |
| [P04](P04.md) | 审计流水和历史版本 | 2 生命周期 | 按设计 | `store.py` 快照与日志 | I13 | T08、T15 |
| [P05](P05.md) | 路径安全和证据存储 | 3 材料溯源 | 按设计 | `store.py` `_ensure_contained`、`materials.py` | I09 | T01、T08、T10、T11 |
| [P06](P06.md) | 字段白名单和溯源 | 3 材料溯源 | **必选** | `items.py` | I04、I10 | T05、T06、T12、T14、T17 |
| [P07](P07.md) | 状态由数据派生 | 2 生命周期 | 按设计 | `model.py`、`gaps.py` | I07、I15 | T05、T17 |
| [P08](P08.md) | 规则盒 | 4 规则盒 | 按设计 | `rbox.py` | I14 | T16、T18、T19 |
| [P09](P09.md) | 人工确认绑定版本 | 5 人工关卡 | **必选** | `service.py` `confirm`、`model.py` 摘要 | I05、I06、I07 | T03、T19 |
| [P10](P10.md) | 外部系统交接契约 | 6 外部系统 | 按设计 | `oa_handoff.py` | I17 | T03、T21 |
| [P11](P11.md) | 打包 + 独立校验器 | 7 交付验收 | **必选** | `service.py` `package`、`verify/`、`verifier.py` | I08 | T03、T07、T11、T13、T21 |
| [P12](P12.md) | 交付状态分层 | 7 交付验收 | 按设计 | `service.py` `handoff`、`store.py` 提交 | I16 | T03、T07、T15 |
| [P13](P13.md) | 错误码体系 | 横切 | 按设计 | `errors.py` | I11 | T02、T20、T21 |
| [P14](P14.md) | AI 权限分级 | 6 外部系统 | 按设计 | `oa-reimbursement/scripts/run-workflow.mjs` | I18 | T16 |

- 坑的详情见 `../examples/reimbursement/trap-history.md`。
- 必测项编号见 `../templates/invariant-tests.md`。I12 到 I18 是 v0.5.0 新定的编号，已在该文件定稿；报销里没有同名测试。

## 七要素对应模式

| 要素 | 模式 |
|---|---|
| 1 任务实例 | P01 |
| 2 生命周期 | P02、P04、P07 |
| 3 材料与字段溯源 | P05、P06 |
| 4 规则盒 | P08 |
| 5 人工关卡 | P09 |
| 6 外部系统与副作用 | P10、P03、P14 |
| 7 交付状态分层 | P11、P12 |
| 横切 | P13 |
