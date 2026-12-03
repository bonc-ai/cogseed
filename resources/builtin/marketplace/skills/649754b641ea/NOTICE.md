# Third-Party Notice

`skills/brainstorming.md`、`skills/acceptance.md`、`skills/implementation-plan.md`、`skills/execution.md`、`skills/verification.md`、`prompts/` 三份子 Agent 提示词和本包的目录组织，改编自 Jesse Vincent 等人维护的 `obra/superpowers` 项目。Forge 把这些内容改写成中文，用于业务智能体从需求澄清到验收的开发，并加入了本包自己的规则（闸门、模式文件、必测项、不许 Agent 自补业务规则）。

原项目：<https://github.com/obra/superpowers>

```text
MIT License

Copyright (c) 2025 Jesse Vincent

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

各文件的上游来源：

- `prompts/implementer.md`、`prompts/reviewer.md`、`prompts/re-review.md` 和 `skills/execution.md`：改编自 `skills/subagent-driven-development/` 的实现者、规格审查、代码质量审查三份提示词模板和调度流程。
- `skills/implementation-plan.md`、`templates/implementation-plan.md`：借鉴 `skills/writing-plans/SKILL.md`（小任务、先写测试、禁止占位写法、计划自查）。
- `skills/verification.md`：铁律和五步照 `skills/verification-before-completion/SKILL.md`，说法和证据表在其 Common Failures 表基础上扩充。
- `skills/brainstorming.md`：借鉴 `skills/brainstorming/SKILL.md` 的 HARD-GATE 和逐步复述。
- `evals/`：借鉴 `skills/writing-skills/SKILL.md` 先看基线失败、再验证改进的做法。

本包没有复制 Superpowers 的运行代码、脚本或 Git 工作区工具。

本版也参考了 Agent Skills 开放规范的模块化目录思路，但没有复制其规范文本或代码；规范代码许可为 Apache-2.0，规范文档许可为 CC-BY-4.0。具体上游项目、许可和未采用范围见 `references/reuse-inventory.md`。

