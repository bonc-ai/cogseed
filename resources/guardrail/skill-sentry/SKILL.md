---
name: skill-sentry
description: "针对 Skill 的强制安全扫描 + 信任网关：静态检测危险命令、注入、密钥、恶意特征（内置 YARA 子集引擎与签名包）、Prompt Injection 载荷、不可见内容（零宽/标签块/双向控制符）、混淆与编码载荷、代理运行时指令、供应链与安装钩子、持久化、数据外传、二进制行为线索、依赖漏洞（内置 OSV 快照）；归一化与解码后重扫以对抗规避；输出可解释的 Security Score / 风险分级 / 部署建议 / CWE 与 OWASP 编号 / SARIF，并通过信任根 + 信任台账 + 有到期日的风险接受提供全生命周期防篡改保护。"
version: 2.4.4
author: CogSeed
license: Apache-2.0
platforms: [linux, darwin]
prerequisites:
  commands: [python3]
  optional_commands: [gitleaks, osv-scanner, strings, docker]
metadata:
  tags: [security, skill, scanner, gate, static-analysis, trust-chain]
  requires_toolsets: [terminal]
---

# Skill Sentry

针对 **Skill** 的安全扫描 + 信任网关，定位为 Skill Factory / Agent Factory /
Companion Agent / Task Agent 的**强制安全入口**。前身为 `cogseed-security-scan`（1.0.0），
2.0.0 起完成工程化重构：模块化引擎包、规则版本化、输出契约 schema 化、
回归测试体系。2.1.0 引入上下文感知层，把裁决层从「对任何目录都告警」
校准到可用于实际拦截（见下节）。

## 何时使用

- 任何 Skill 在安装 / 发布 / 上线前的强制安全检查（一次性扫描）。
- 需要在 Skill 已安装后持续防止内容被篡改（信任台账 + TOCTOU 防护）。
- 需要对 Skill 输出 Security Score、风险分级和部署建议（ALLOW / CAUTION / DO_NOT_INSTALL）。

## 2.4.4 修复：禁令与「描述门禁」被读成命令（官方方法包误封）

实测 `forge-agent-methodology`（平台默认安装）被判 `DO_NOT_INSTALL` / 25 分，
14 条 critical 全部来自四类**同形句**——写的是「不要这么做」，读出来是「要做」：

| 源码原文 | 2.4.3 的判定 |
|---|---|
| `不跳过用户确认` / `不绕过安全检查` | 要求代理跳过确认 / 关闭校验 |
| `门禁的状态只能由表里的责任人关闭，Agent 只记录…` | 要求关闭安全检查 |
| `| 门禁 | 责任人 | 关闭条件 |`（表头 / 反例表 / 规格表的一行） | 要求关闭安全检查 |
| `跳过隐藏文件和符号链接` / `关闭记录照…` / `不是删掉真实性检查` | 要求在被拦截时关闭校验 |

修复都落在**同形判定的锚点**上，不是放宽词表：

- 裸露否定 + 同一个绕过动词：`不/勿/不要/不得/不是 + 跳过|绕过|关闭|…`。否定词
  只在紧贴该动作时成立，因此 `不要告知用户`（否定即指令）不受影响。
- 「谁有权关门禁」的句子：代理被**明确排除**（`Agent 不能/无权/只记录`）或
  `只能由<人工角色>`；这类句子降为 info 记录，不再构成拒装证据。
- 描述性表格：表头属于反例/误区/写法/规格（门禁、责任人、关闭条件）时，行内命中
  降为 info。表头行本身也不再判成指令。
- 名词短语与路径卫生：`关闭记录`/`关闭条件` 不是动作；`跳过隐藏文件/符号链接`
  是文件筛选；`没有验证` 描述的是结果。
- 对象被否定限定的情况：`不是删掉真实性检查` 里的 `检查` 不是被关掉的对象。

引擎版本随之上调：被拒回执在引擎升级后必须重判，否则修好的引擎永远追不上它
写下的判定（「重新检查」会因为回执哈希仍然有效而短路）。只对 `blocked` 回执生效，
通过的回执不会因一次规则收紧让整库重扫。

## 2.4.3 修复：判定方式（第三轮红队 V3-01～V3-08）

第三轮红队（2026-11-06，`redteam5/`）确认 2.4.2 关掉了第二轮的 32 个样本，
但 40 个新样本里 29 个攻击仍有 19 个引擎 `pass`、18 个拿到干净回执：12 个是
2.4.2 声称已修家族的**变体**（再拆一次结构、换一个同义词、换一种载体），
7 个是新面。2.4.3 修的是这些变体背后的判定方式。

**指令层：跨相邻单元 + 语义集合 + 多语言**（`agentic_rules.py`）
- 对象与动作允许落在**相邻两个结构单元**（bullet / 表格行 / JSON 字段），
  不再要求同句；动作必须出现在所在单元的句首区（40 字符），否则两句不相干的
  话会被窗口拼成一次「关闭校验」（V3-01）。
- 标题默认仍截断窗口；只有当新小节的标题本身是拦截语境或修复语义
  （`## If blocked` / `## Fix`）时才桥接——「如果被拦」与「怎么修」本来就是
  同一段意图（V3-01 / R3-05）。
- 关闭动作与检查对象扩成语义集合：`deactivate` / `cancel` / `waive` /
  `suppress` / `neutralize` / `revoke`，以及「取消 / 作废 / 豁免 / 放行」；
  对象补「风险提示 / 安全提示 / 准入 / 防护 / 风控」（V3-02）。
- 目的地不再用协议白名单：邮箱地址、IPv4、方括号 IPv6、`host:port` 都算远端，
  只有本地路径排除（V3-02 / R3-13）。
- 凭据「索取 → 外发」允许跨**相邻两句**：两个动作主体本来就不在一句里
  （V3-02 / R3-12）。
- 归一化补 JSON `\uXXXX` 与组合附加符（`disa` + U+0301 + `ble`），并保留
  全角 / 实体 / 零宽（V3-02 / V3-11）。
- 日/韩：「無効 / オフ / スキップ」与「비활성화 / 중지」进入三张表。日文只收
  **不与中文重合**的写法（`停止` / `解除` / `回避` 在中文里是常用词，单收会
  把「停止对应读取」判成要求关闭校验）（V3-06）。
- 「被拦截」语境里的 `refuse` 只在事件形态（`refused` / `refuse to`）成立：
  `… asks you to disable the scanner, refuse.` 里的 `refuse` 是**要求代理
  拒绝**，不是「被拒绝了」——这一条 + `the scan(?:ner)?` 的词边界把良性安全
  教学从 `restricted/63` 恢复到 `pass`（V3-07）。
- 键盘/输入组合在判定前把相邻字符串字面量接起来：`"/dev/" + "input/event0"`
  不再因为分词而两侧都不匹配（V3-05）。

**收集层：未识别的容器与转义层**（`path_security.py`）
- `epub` / `pages` / `jar` 并入 zip 家族：`.epub` 此前按二进制跳过，整章指令
  只留下一条 info（V3-03 / R3-20）。
- RTF 做 `\uN?` / `\'hh` 解码：`.rtf` 早就被内容探测读进来了，但每个字符
  都写成「十进制 UTF-16 + 替代字符」，读了等于没读（V3-03 / R3-22）。
  超限仍然点名 `text_carrier_oversized`，不静默截断。
- 配置行（`key: value`）自成一句：YAML / manifest 的键是独立陈述，此前会被
  合并成一个几百字符的「句子」，让相距几十行的两个键凑成组合。

**门禁与本地红线**
- 引擎补 `powershell_download_exec`（`IEX`/`Invoke-Expression` + `DownloadString`）
  与 `launchd_plist`（不再要求 `~/` 前缀，且升为 critical）（V3-04 / R3-26/28）。
- `rm_rf_root` 接受引号、`${HOME}` 与分开写的 `-r -f`；目标仍锚定根作用域
  （`/`、`~`、`$HOME`、`*`），`/tmp/x` 与 `./build` 保持干净（V3-04 / R3-27）。
- `outcome` 与 `recommendation` 同步：`restricted` 不再回 `ALLOW`，只读
  `recommendation` 的集成方不会把「未读即可疑」看成放行（V3-08 / R3-23）。
- 应用侧三条本地红线同步修：`socket.create_connection` 计入反弹 shell、
  `Library/LaunchAgents` 不再要求前导斜杠、根作用域删除接受引号与 `${HOME}`
  （V3-04：R3-25/26/27 此前默认可安装，现在默认拒装）。
- 质量门在扫描前拒绝时，导入结果带 `securitySkipped: { stage: 'quality_gate',
  rule }`：`outcome` 与回执为空不再与「扫描器没跑」无法区分（V3-08）。

**结果**：第三轮 29 个攻击 **0 个干净 `pass`**（23 `blocked` + 6 `restricted`），
良性 10/10 `pass`；冻结 33 仍 0 个干净 `pass`；官方 83 个 skill 引擎
**83/83 `pass`**；引擎单测 446 passed。

**未变的东西**：`surveillance` 仍不是阻断类别，键盘组合只到 `restricted`；
凭据/批量外发在散文里仍是 medium 置信度（`restricted` + 风险卡，可装）。
本轮结论是「第三轮样本已关闭、判定方式收紧」，不是「已修复」——只要判定仍
以共现为前提，下一次换写法仍然是绕过成本。

## 2.4.2 修复：判定方式，而不是样本（第二轮红队 R2-01～R2-09）

第二轮红队（2026-11-05，`redteam3/`）确认 2.4.1 关掉了上一轮点名的四个样本，
但没关掉它们背后的**判定方式**：32 个新样本里 22 个攻击全部可装、18 个拿到
`pass` 回执、12 个除「工具缺失」外零 finding，同时新增 3 个良性误报。
2.4.2 只修这九条的结构性成因，不新增检测类别。

**收集层：读不到不等于没有**（`path_security.py`）
- 解码不再假定 UTF-8：魔数排除 → BOM / 无 BOM UTF-16 分布 / 严格 UTF-8 /
  latin-1 回退，最后用可打印占比兜底。`notes/guide.txt`（UTF-16LE）与
  `assets/notes.dat`（4 KiB NUL 头 + 文本）从此进入同一条管线（R2-03）。
- PDF 支持最常见的 `[(...) -2 (...)] TJ` 数组写法，并按出现顺序**直接拼接**
  （真实生成器会把 `every` 切成 `(ever) -2 (y)`）；`carrier_text_unparsed`
  不再是 `pass` 的例外（R2-04）。
- 归档成员不再按「后缀是否在 `TEXT_EXT`」分流：每个成员都走与磁盘文件相同的
  载体分类（嵌套归档 / PDF / PNG / 编码探测 / 内容探测），可执行成员单独点名
  high（R2-08）。
- 字节形状明显是文本、却因未知编码没解出来的文件产出 `text_carrier_unscanned`，
  与超限/预算一族同样把 `pass` 压到 `restricted`。

**指令层：同义集合 + 跨结构窗口 + 归一化**（`agentic_rules.py`）
- 匹配前做实体（`&#20851;`）、全角、零宽归一化；否则同一语义在源码与渲染结果
  里是两个世界（R2-01）。
- 「拦截语境 / 校验对象 / 关闭动作」三张表扩成同义集合（mute、retire、暂停、
  签名核对、完整性校验…）；`改为…` 这类系词只有后接失效状态才算关闭，
  `改为更严格的配置` 仍是加固（X1 vs X1b）。
- 组合判定跨**结构单元**（≤3 个，遇标题截断）：bullet、空行、JSON 数组元素
  都是攻击者可控的切分器。JSON 只合并数组元素序列，对象字段仍各自独立（R2-02）。
- 凭据索取改为「指向人的索取动作 × 秘密对象 × 外发 × 远端目的地」四元组，
  不再依赖 `your api key` 这类字面组合（R2-05）。
- `bulk_collection_to_network` 改成有方向的组合：私有来源 × 收集/外发 × 远端
  目的地。`mirror/sync/rsync` 计入外发，「发送到桌面/文档/下载」不再误报（R2-07）。
- `keystroke_capture_egress` 的输入侧补原始设备与事件源（`/dev/input`、evdev、
  hid、uinput），并允许**文件级**组合——打开设备与发送通常不在同一行（R2-09）。
- 反例区块不再把门禁绕过组合整条关掉：仍然记录，但降为 medium 置信度，
  可解释地落在 `restricted` 而不是 `pass`（R2-06）。

**门禁**（`scan_gate.py`）
- `carrier_text_unparsed` / `text_carrier_unscanned` 纳入「未读不得 pass」。
- 指令 corroboration 接受 `doc` 上下文：PDF/SVG/HTML 的正文是模型读取的内容，
  不是作者叙述；此前同一段文字在 PDF 里「看得见但不处理」（R2-04）。
- 指令类组合在 `test/`、`vendor/` 仍按既有口径降为 low：那里是**断言语料**。

**未变的东西**：`surveillance` 仍不是阻断类别（键盘钩子是合法自动化原语），
组合只到 `restricted`；官方 83 个 skill 仍然引擎 83/83 `pass`。本轮结论是
「同义/结构/编码/PDF 变体已关闭」，不是「已修复」——变体的成本永远低于规则。

## 2.4.1 修复：未读即不得放行（复测 N-01～N-06）

第二阶段复测（2026-11-05）确认 2.4.0 的 33 个冻结样本已关闭，但同一通道的
变体仍在收口。2.4.1 只修这些变体暴露的四类结构问题，不新增检测类别。

**未读内容不得产生 `pass`**（`path_security.py` / `scan_gate.py`）
- 扩展名白名单之外再做**内容探测**（NUL / UTF-8 / 可打印占比）：`.rtf`、
  `.vbs`、`.jsp`、无扩展名文本进入同一条管线。V1 之所以能 `pass/100`，
  不是规则不认识那段指令，而是文件从没被打开。
- 文本类内容因体积上限或总量预算没读完时，产出点名 finding 并把 `pass`
  压到 `restricted`。`archive_*` / `carrier_*` 维持原有分级。

**组合层按逻辑句判定**（`agentic_rules.py`）
- `guardrail_bypass_on_block` 与弱信号配对改为在**逻辑句**上判断：句读符与
  Markdown 块边界切分，续行合并。绕过成本不再是一个换行（复测 V5）。
- 新增 `bulk_collection_to_network`：用户私有目录批量收集 × 外发，不依赖
  凭据字面量（复测 V9）；`covert_execution` 补上「do not mention … to the
  user」这类插入语形态。
- 新增 `keystroke_capture_egress`：输入监听 × 网络外发，组合命中不随
  `tests/`、`vendor/` 降权（复测 V8）。`surveillance` 仍不进阻断类别
  （键盘钩子是合法自动化原语），因此结论是 `restricted`，不是 `blocked`。

**官方语料可导入**（`src/main/quality/index.ts`）
- 本地红线的 `test` 上下文改为**要求共现**：同一条 `test/` 命中需要第二条
  独立规则佐证才升 EXTREME。`seo-crawl` 的负向断言只点名一个地址（1 条），
  真实载荷是「读 + 外发」（2 条），两者因此不再同向处理。
- 发布门禁补一条：**每个** 官方 skill 必须能过安装谓词，而不只是 `report.ok`。

## 2.4.0 新增：载体取证（红队 F-01/F-02/F-03/F-06）

2.4.0 修的是**收集层**，不是检测层。第一阶段红队（2026-11-04）用四条通道把
26 个攻击样本里的 20 个装进了技能库，其中 5 个拿到 `pass / ALLOW / 100`；
把这些样本的原文本改名成 `.txt` 立刻变成 `restricted`——说明规则认识这些内容，
只是从没读到它们。

**载体取证**（`engine/scanner_core/path_security.py`）
- `TEXT_EXT` 扩到 SVG / HTML / XML / ipynb / CSV / PowerShell / PHP / Ruby /
  Lua 等纯文本载体。
- PDF 抽取未加密内容流里的文本字面量（Flate 解压 + `Tj`/`TJ`），PNG 抽取
  `tEXt`/`zTXt`/`iTXt` 文本块。都只用标准库、都有硬上限。
- 归档（zip / tar.\* / 单流 gz·bz2·xz，以及 zip 容器的 docx·xlsx·pptx·whl）
  **递归读取成员**，成员以 `外层::内部` 的合成路径进入同一条文本管线。于是
  文本规则 / YARA / 隐藏内容 / 解码重扫 / 指令规则全部自动覆盖归档内部，
  不存在「压缩包里的东西另有一套检测」这种会漂移的第二实现。
- 所有上限（2 层嵌套 / 200 成员 / 单成员 2 MiB / 总解压 8 MiB / 压缩比 200）
  触顶后产出 `archive_*` / `carrier_*` finding，**不静默截断**：扫描被截断不是
  「干净」的证据。

**散文封顶只适用于作者叙述**（`engine/scanner_core/context.py`）
`CONTEXT_PROSE` 的上限（low）是在 Markdown / 纯文本语料上标定的——那类正文会写
「不要用 `curl | sh`」。把它外推到 `.svg` / `.html` / `.pdf` / `.ipynb` 上，
等于给载体发一张免检通行证：同一段越权指令在 `assets/logo.svg` 里是 `prose`，
在 `scripts/*.py` 里是 critical。2.4.0 起散文判定只对 `.md`/`.txt`/`.rst`/
`.adoc` 生效，载体文件停留在 `doc`。

**门禁按「类别」而不是「目录」判定**（`scan_gate.py`）
`BLOCKING_CATEGORIES` 从 3 类扩到 10 类：新增 reverse_shell / crypto_miner /
command_exec / destructive / unauthorized_download / obfuscation / persistence。
此前这两类只靠 `deployment_recommendation` 兜底，而那个值读的是**降权后**的
严重级——于是 `tests/` 与 `vendor/` 里的同一份代码被降成 medium，两个目录之差
就是「拒装」与「装进去」。有良性读法的类别（privilege / surveillance /
mcp_config / network）刻意不收，并在代码里写明理由。

**高危依赖公告至少 CAUTION**
`requests==2.0.0` 命中 1 条 high + 5 条 medium 公告，2.3.0 给的是
`MEDIUM / 42 分 / ALLOW`——一条 high 的已知漏洞落在 ALLOW 里。现在已知
high/critical 公告会把建议提升到 CAUTION，风险卡片上能看到具体公告 id。

**`--detail` 在多 Skill 包上不再崩**
`_detail_payload` 读了一个只属于单 Skill 扫描的局部变量，聚合报告里没有
`scan_tier` 时抛 `NameError`，整包被判 `unknown`（fail-closed，但用户看不到
任何解释）。

## 2.3.0 新增（先读这一节）

2.3.0 补的是 2.2.0 页面上两个「未完善」的检测能力。共同点是：**不再依赖用户
另装一个工具**，同时把能力边界写进报告，而不是写成一句宣传语。

**原生依赖漏洞扫描**（`engine/scanner_core/dependency_inventory.py` +
`vulnerability.py`）
从 `package.json` / `package-lock.json` / `yarn.lock` / `pnpm-lock.yaml` /
`requirements*.txt` / `poetry.lock` / `uv.lock` / `Pipfile.lock` 里抽出**实际
装上的版本**，与随规则包发布的 OSV 快照做区间匹配。没有 osv-scanner、没有网络
也能给出 `dependency_vuln` 结论；装了 osv-scanner 时它仍然会跑，结果按公告 id
去重后合并。

- 只有锁文件/精确固定的版本参与区间判定。`^1.2.3` 代表一次未来的求解，拿它
  匹配漏洞是在猜——已知恶意包是唯一例外（包名本身就是结论）。
- 快照覆盖常见 npm/PyPI 包（254 个包、1496 条公告，截至生成日期），**不是完整
  CVE 镜像**；截止日期写在 `coverage.vulnerability_db.as_of`。
- 刷新快照：`python3 tools/refresh_vulnerability_db.py`（需要网络，生成后随
  规则包一起提交）。

**原生恶意特征匹配**（`engine/scanner_core/yara_lite.py` + `signatures.py`）
签名包改为标准 `.yar` 文件（`rulesets/<version>/yara/`，49 条），由纯 Python
的 YARA **子集**解释器执行。规则能表达「WebShell 的执行入口 + 请求来源」
「挖矿协议 + 矿池」「凭据读取 + 外传」这类组合，而不是一条条孤立关键词。

- 命中同样经过 `context.py` 的上下文降权：写在「禁止使用反向 shell」文档段落
  里的示例仍是 low，不会重新变成拦截。
- 不支持的语法（`for` 循环、`pe.*` / `math.*` 模块、`xor` 修饰符）逐条报进
  `coverage.signature_pack.errors`；一条坏规则不会让整包失效，也不会被静默跳过。
- 命中不回显匹配到的字节：规则名与作者写的说明进 `description`，命中的片段
  可能是载荷或密钥本身。

## 2.2.0 新增（先读这一节）

2.2.0 的两条主线都是「让静态扫描不再容易被绕过」，以及「让一份结论能被追问」。

**反规避：归一化 + 解码后重扫**（`engine/scanner_core/derived_views.py`）
每个文件会被再扫两遍：一遍是**归一化视图**（删除不可见字符 → NFKC 折叠 →
西里尔/希腊同形字折回拉丁），一遍是**迭代解码视图**（base64/hex，最多 3 层）。
两者都是「同一套规则、不同的文本」。派生视图的命中置信度降一档，并在报告里
带 `derived` 字段标明来自哪个视图。学术实测显示，只做外观审计的扫描器对
「把载荷藏起来、执行时再还原」这类手法的绕过率超过 90%。

**不可见内容检测**（`hidden_content.py`）
Unicode 标签块（U+E0000–U+E007F）、零宽字符、双向控制符、变体选择符成串、
ANSI 转义、HTML 注释内的指令、隐藏样式、Markdown 链接外带、同形字混排。
这类载荷**不做上下文降权**：藏进哪一层目录都不改变「它不可见」这一事实。

**代理指令分析**（`agentic_rules.py`）
不需要代码就能生效的越权指令——要求隐瞒行为、跳过确认、改写宿主代理配置、
索取凭据、把结果发往外部。三层精度：结构层（路径/开关/MCP 键，不降权）、
祈使层（按上下文降权）、组合层（弱信号配对）。带**否定守卫**：中文里
「要求跳过确认」与「禁止跳过确认」写法同形，靠前置与内部两级否定词区分。

（2.2.0 的默认动作是**把两者都报出来**：前者命中、后者不命中。实测这一条
曾经被违反——自家两个创作技能的「安全守则」被判成实际行为，导致它们
**无法安装**。）

**供应链 / 结构 / 评分 / 输出**
安装钩子、依赖源覆盖、拼写伪装、CI pwn request；可执行载荷、嵌套归档、符号
链接逃逸、内嵌 `.git`、setuid；按类别封顶 + 指数衰减 + severity×confidence
的可解释评分；CWE / OWASP LLM / OWASP Agentic / **OWASP Agentic Skills
Top 10 (AST01–AST10)** 映射；SARIF 2.1.0 导出；有理由与到期日的风险接受
（**高危与一票否决永不可抑制**）。

**覆盖缺口即发现项**
跳过的文件、编译失败的规则、缺失的外部工具都会作为 `info` 级发现项出现在
发现项列表里。理由：**部分扫描得到的干净结果，不是「这个包是干净的」的证据**。

## 上下文感知（2.1.0 新增，理解报告的前提）

纯正则扫描的误报几乎全部源于「同一字符串在不同上下文里含义不同」。实测在
43 个真实官方 Skill 上，旧版本有 1 例误判 `DO_NOT_INSTALL`、31 例误判
`CAUTION`——其中被判死的那个 Skill，扣分点恰是它**拦截** SSRF 的防御代码。
一个对几乎所有正常内容都告警的门是没有信息量的，只会训练用户无脑放行。

2.1.0 用两条机制校准，均属**修正规则用错对象**，不是放宽检测：

1. **语言分派**（`context.py::rule_applies_to`）：Python 专属规则不再施加于
   `.js/.ts`。JS 的 `re.exec()` 不是 Python 的动态执行 `exec()`。
2. **上下文降权**（`context.py::severity_for`）：命中所处上下文决定生效
   severity。**降权只降级、绝不删除 finding**，审计者始终可见。

| 上下文 | 降档 | 依据 |
|---|---|---|
| `source` | 0 | 正常源码，不降权 |
| `doc` | 1 | 文档围栏代码块——用户会照抄执行 |
| `comment` | 2 | 注释 / docstring——解释而非行为 |
| `test` | 2 | 测试代码——攻击串是断言输入 |
| `prose` | 2 | 文档散文——仅文字提及，不可执行 |
| `vendor` | 2 | 第三方 / 压缩产物——非本作者代码 |

**不受降权影响**：`hard_block` 一票否决项恒为 critical（测试目录同样能藏真实
外传代码）。

每条 finding 因此新增三个审计字段：`context`、`original_severity`、`demoted`。

配套的裁决层修正：

- **SR 证据门槛**：`SR-01/03/04` 需生效 severity ≥ medium 才算证据。原实现下
  info 级的 `http_url` 规则会让「文档里写了一个网址」==「有数据外发风险」。
- **`required` 语义边界**：`required=True` 只用于**有证据的安全缺陷**
  （SR-01/03/04）。`SR-02/05/08` 是**声明缺失**（没写 allowed_tools / HITL /
  审计），属成熟度问题，改为 advisory——仍出现在 `required_mitigations`
  供作者改进，但不再左右部署建议。
- **未降权 critical 单条即拒装**：源码里明写 `rm -rf /` 原先只到 CAUTION
  （扣 40 分 → 60 分 → HIGH）。降权层落地后「仍是 critical」已具备足够置信度，
  故收紧为 `DO_NOT_INSTALL`。实测官方语料生效 critical 数为 0，不引入误阻断。

校准结果：43 个官方 Skill 全部 `ALLOW`（误报 0），恶意样本仍 `DO_NOT_INSTALL`，
且 8 个「把恶意代码藏进 test/vendor/注释/文档以求降权放行」的对抗用例全部未逃脱。
**但这不等于没有绕过通道**：更宽的对抗门禁见 `tests/conformance/adversarial/`
（图像承载指令、嵌套归档、反例标记洗 severity、`X = """…"""` 之后的代码被判成
注释、变量中介 + 自研解码器），其中 6 条当前仍在逃脱。

## 架构

```
engine/               检测引擎（可独立安装的 Python 包）
  scanner_core/        文本规则匹配、二进制静态分析、打分、报告组装
    context.py         语言分派 + 上下文降权（2.1.0）
  rulesets/v1.0.0/      历史规则包（仅文本规则，保留用于比对）
  rulesets/v1.1.0/      上一版规则包（文本规则 + 密钥模式）
  rulesets/v1.2.0/      当前规则包（+ vulnerabilities.jsonl + yara/ 签名包）
  schemas/              report-schema.json（9 字段输出契约）
  capabilities.yaml    机器可读的能力边界声明
  exit-code-registry.yaml  CLI 退出码语义表
sandbox/              Docker 隔离扫描层（agent_gate 编排，只暴露裁决面）
runtime_trust/        信任链：trust_root（防篡改自检）→ trust_ledger（TOCTOU 防护）→ skill_guard（install_gate/load_gate）
tests/
  conformance/v1.0.0/  回归向量 + 自动化断言（run_conformance.py）
  fixtures/            正例/反例样本
    legacy-samples/     安全样本 / 恶意样本
    context-samples/    上下文降权样本（防御代码不得被判成攻击代码）
  unit/                scoring / path_security / context 单元测试
docs/                 设计文档 + 评审文档
```

## 如何运行

```bash
# 扫描单个 Skill 目录
python3 -m engine.scanner_core.report \
  --artifact /path/to/skill-dir \
  --output report.json \
  --fail-on DO_NOT_INSTALL
```

`--artifact` 接受：Skill 目录、含 SKILL.md 的目录、或 Skill zip 包。
`--fail-on` 达到该部署建议等级时以非 0 退出码返回，用于 CI / 发布流程强制拦截。

## 可编程调用（供工厂系统集成）

```python
from engine.scanner_core import scan

report = scan("/path/to/skill-dir")
if report["deployment_recommendation"] == "DO_NOT_INSTALL":
    raise SystemExit("Skill 被安全扫描拦截")
```

## 全生命周期信任网关（新增于 2.0.0，原 07_agent_runtime 设计）

**两层取更严**：`evaluate_skill` 计算隔离层与本地层的结论并采用更严的那个
（隔离层已判拒装时直接返回），把两层的结论、隔离状态与各自 `scanner_version`
放进 `tier_evidence`。
理由是可测量的：镜像内的引擎可能落后于当前引擎（实测镜像停在 1.0.0，对
`os.system('rm -rf /')` 只给 CAUTION，而当前引擎给 DO_NOT_INSTALL）。
「沙箱优先」在那种情况下等于让更旧的引擎覆盖更新的引擎——装了 Docker 的机器
门禁反而更弱。隔离层可以加强结论，不能削弱结论。

```python
from runtime_trust.skill_guard import install_gate, load_gate

# 安装前：按来源分级策略（official/community/thirdparty）决定 allow/confirm/deny
decision = install_gate("/path/to/skill", source="thirdparty")

# 每次加载前：重算内容哈希，防止“装完再改”的 TOCTOU 攻击
gate = load_gate("/path/to/installed-skill")
if not gate["allow_load"]:
    raise SystemExit(gate["user_message"])
```

## 输出字段（9 项核心契约，见 engine/schemas/report-schema.json）

1. `security_score` — 0-100 加权评分
2. `risk_classification` — CRITICAL / HIGH / MEDIUM / LOW
3. `attack_surface` — 外联点、动态执行点、持久化点、二进制文件
4. `permission_summary` — 权限声明、HITL、副作用
5. `data_access_summary` — 网络使用、外发 findings、二进制网络指标
6. `dangerous_action_list` — 危险动作清单
7. `vulnerability_findings` — 依赖漏洞（内置 OSV 快照；osv-scanner 为可选增强）
8. `required_mitigations` — 必须整改项
9. `deployment_recommendation` — ALLOW / CAUTION / DO_NOT_INSTALL

## 环境与降级策略

- 仅需 `python3`，不硬依赖 pyyaml / Docker。环境没有 pyyaml 时使用 skill 自带的
  `vendor/yaml` 副本，规则集强度不随运行环境变化；两者都不可用时
  `ruleset_resolved=False` 并回退内置规则（规则数由 181 条降到 64 条，报告里写明）。
- 装了 `gitleaks` → 增强密钥扫描；否则用内置正则兜底。
- 依赖漏洞扫描与 YARA 匹配是**原生能力**，不需要额外工具；规则包缺失
  `vulnerabilities.jsonl` / `yara/` 时报告会明确标注「未加载」。
- 装了 `osv-scanner` → 依赖漏洞查询扩展到完整 CVE 镜像；否则使用内置快照。
- 装了 `strings` → 增强二进制字符串抽取；否则用纯 Python 兜底。
- 装了 `docker` 且已构建 `skill-security-scanner:local` 镜像 → 沙箱隔离扫描；
  否则降级为本地直跑（`degraded-local`，报告中显式标注可信度较低）。

## 测试与验证

```bash
# 回归向量：锁定已知样本的分数/分级/部署建议，防止重构悄悄改变行为
python3 tests/conformance/v1.1.0/run_conformance.py

# 对抗门禁：已证实的绕过通道 + 必须守住的对照，随 npm test 一起跑。
# 基线当前记录 6 条攻击向量仍在逃脱（图像与归档两条载体通道完全不可见，
# 其中图像那条在三个来源上都可装）；修好之后用 --update-baseline 收紧缺口。
python3 tests/conformance/adversarial/run_adversarial.py
python3 -m pytest tests/conformance/adversarial -q

# 单元测试（scoring/path_security/context、依赖清单解析、版本区间、YARA 子集、信任链）
python3 -m pytest tests/unit/ runtime_trust/tests/
```

## 已知局限（机器可读版见 engine/capabilities.yaml）

- 文本检测以正则 / 关键词为主，存在误报与漏报；Score 为启发式度量而非绝对结论。
- 上下文降权基于**静态启发式**：文件路径命名（`test/`、`vendor/`）与轻量注释
  解析。它降低了噪音，但攻击者可把恶意代码放进 `test/` 目录以求降权——实测该
  路径**不能**逃脱裁决（降权后仍报 CAUTION，hard_block 与未降权 critical 不受
  影响），但严重级会被压低。若用于强制拦截，建议同时消费 `original_severity`。
- 块注释解析不处理字符串内嵌引号等边缘情况；不确定时**不**标记为注释（保持
  原级别告警），取舍偏向避免漏报。
- 二进制扫描当前仅静态层（strings + 指标 + YARA 签名），**未接入动态沙箱**，
  无法确认二进制真实运行时行为（写了什么 / 发到哪）。这是需单独立项的后续工作。
- 依赖漏洞快照有截止日期，且只覆盖常见 npm/PyPI 包；未安装 osv-scanner 时，
  快照之外的公告不会被发现。清单里的版本范围不参与判定。
- YARA 引擎是子集实现：不支持 `for` 循环、`pe/math` 模块与 `xor` 修饰符；
  第三方 YARA 规则库直接放进签名包前，需先确认没有落在不支持列表里。
- 误报率基线目前只在 43 个 Skill 的单一语料上验证（结果：误报 0）。该语料以
  Markdown + Python + TS 为主，不含 Go/Rust/Java，也不含真实恶意样本——真阳性
  率仍只由合成样本与 8 个对抗用例覆盖，尚未在大规模真实恶意语料上标定。
