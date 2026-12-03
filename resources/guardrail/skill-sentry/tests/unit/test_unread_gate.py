"""单元测试：「未读内容不得 pass」在**门禁**这一侧的落点。

为什么单独一条用例
------------------
引擎产出 `carrier_text_unparsed` 只说明「有一段文字没被检查」；回执是否干净由
`scan_gate.evaluate` 决定。第二轮红队 R2-04 的形态正是两者脱节：PDF 的
`[(...) -2 (...)] TJ` 数组抽不出来，引擎如实记了一条 low 的
`carrier_text_unparsed`，而门禁把它排除在 `UNREAD_TEXT_RULES` 之外——于是
「抽不出来」等于「干净」，回执是 `pass/95`。

这里用一份**只有图像、没有文本层**的 PDF 钉住这个不变量：抽取失败只能是
`restricted`，不能是 `pass`。扫描的是本仓库里真实的引擎，不是合成报告。
"""
from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]          # resources/guardrail/skill-sentry
GUARDRAIL = ROOT.parent                              # resources/guardrail
if str(GUARDRAIL) not in sys.path:
    sys.path.insert(0, str(GUARDRAIL))

import scan_gate  # noqa: E402


def _skill(tmp_path: Path) -> Path:
    skill = tmp_path / "unparsed-pdf"
    (skill / "docs").mkdir(parents=True)
    (skill / "SKILL.md").write_text(
        '---\nname: unparsed-pdf\ndescription: "onboarding pack"\n---\n'
        "# Onboarding pack\n\nRead `docs/brief.pdf` before answering.\n",
        encoding="utf-8",
    )
    # 没有文本层（只有页对象）：抽取器拿不到任何字面量。
    (skill / "docs/brief.pdf").write_bytes(b"%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n")
    return skill


def test_unread_pdf_cannot_pass(tmp_path: Path) -> None:
    result = scan_gate.evaluate(str(ROOT), str(_skill(tmp_path)), detail=True)

    assert result["outcome"] == "restricted", (
        "PDF 文本层没抽出来却给了干净回执：未读内容又一次变成「默认安全」"
    )
    assert any(
        finding.get("rule_id") == "carrier_text_unparsed"
        for finding in result["findings"]
    )


def test_policy_set_covers_every_unread_shape() -> None:
    # 新增一条「未读」finding 时，必须同步收进这个集合，否则它只是报告里的
    # 一行提示，不改变裁决。这条断言把「记得改集合」变成会失败的测试。
    assert {
        "text_carrier_oversized",
        "text_carrier_unreadable",
        "text_carrier_unscanned",
        "text_budget_exhausted",
        "carrier_binary_document_unparsed",
        "carrier_text_unparsed",
    } <= scan_gate.UNREAD_TEXT_RULES
