---
name: "ppt-visual-design"
description: "Make or restyle a publicly shown PPT with a light, high-design visual system; verify geometry, contrast and rendering; deliver PPTX + PDF + page PNGs. For: '做一个公开演示用的 PPT', '把这份 PPT 改成浅色', 'PPT 预览只看到文字'."
---

# PPT visual design

## 何时使用

- 用户要做一份公开展示、投屏或对外介绍的 PPT。
- 用户要求把已有 PPT 改成浅色/高设计版，或反馈预览只看到文字。
- 不适用：只要文字大纲、只要 Markdown、一次性解释。

## 默认视觉

- 默认浅色：暖白纸面 `#FCFCF9`、深墨文字 `#15181D`、KSTAR 青 `#0F7A6B`、Skill 琥珀 `#B4610C`。
- 深色只在用户明确要求时使用；用户说“不要深色/暗色”后不得再回退。
- 16:9，13.333 × 7.5 英寸；每页一个核心观点。
- 每页必须有视觉层：背景、卡片、色块、插画或图形；不允许纯文字页。

## 工作流

1. 明确受众、场合、页数和主题偏好；默认浅色。
2. 先写叙事：封面、问题/起点、总览、方法、证据、结论；每页一句核心句。
3. 用 `scripts/helpers.py` 的绘图原语搭建视觉系统；`scripts/build_smoke.py` 是最小起手式。
4. 生成 PPTX 后必须验证：页数、文件完整性、版面越界、文字对比度、中文缺字。
5. 转 PDF 并逐页导出 PNG；把 PPTX、PDF、PNG 一起交付。
6. 用户反馈“预览纯文字”时，先诊断是预览层还是文件；不要盲目重做。CogSeed 内嵌 Office 预览若只显示文字，直接交付 PDF/PNG 并说明。

## 验证命令

```bash
$COGSEED_NODE $COGSEED_PC_DIR/bin/run-skill.cjs ppt-visual-design build_smoke -- --out deck.pptx
$COGSEED_NODE $COGSEED_PC_DIR/bin/run-skill.cjs ppt-visual-design verify_pptx -- --file deck.pptx
```

## 交付契约

- 必须交付：`.pptx`、同版 `.pdf`、逐页 `preview/pNN.png`。
- 交付前记录：页数、几何越界、对比度最低值、深色整页底、中文缺字。
- 预览只读文字时，明确说明“文件本身正常，预览层只抽文字”，并给 PDF/PNG。

## 失败模式

- 引擎或依赖缺失：如实说明，不声称已渲染。
- 页面越界/文字重叠：先修版面再交付。
- 用户只要求改颜色：保留页序和文字，只换设计 token。
- 用户要求改内容：重写叙事，不沿用旧页序硬套。
