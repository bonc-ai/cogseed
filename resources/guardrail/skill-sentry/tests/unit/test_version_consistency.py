"""引擎版本只能有一个来源：盘上的 ``engine/VERSION``。

为什么需要这条用例
------------------
``scanner_core.__version__`` 和 ``report.SCANNER_VERSION`` 曾经都是手写 literal，
然后一起漂移：2.4.0–2.4.2 期间发出去的报告一直写着 ``2.3.0``，而 ``engine/VERSION``、
INTEGRITY pin 与界面都说别的。错的 ``scanner_version`` 不是显示瑕疵——它声称某个
构建产出了这条判定，同时决定「引擎升级后要不要重判 blocked 回执」：版本不涨，
修好的引擎永远追不上它自己写下的判定。

所以这里断的是**漂移**，不是某个具体值：升级引擎时只改 ``engine/VERSION``，
两处读者必须自动跟上。
"""
from __future__ import annotations

from pathlib import Path

from engine.scanner_core import SCANNER_VERSION, __version__

# tests/unit/test_version_consistency.py → resources/guardrail/skill-sentry/
ROOT = Path(__file__).resolve().parents[2]
VERSION_FILE = ROOT / "engine" / "VERSION"


def test_version_file_is_the_single_source():
    on_disk = VERSION_FILE.read_text("utf-8").strip()
    assert on_disk, "engine/VERSION 不能为空"
    assert __version__ == on_disk, (
        f"scanner_core.__version__={__version__!r} 与 engine/VERSION={on_disk!r} 不一致"
    )


def test_report_version_is_the_package_version():
    assert SCANNER_VERSION == __version__, (
        f"report.SCANNER_VERSION={SCANNER_VERSION!r} 与包版本 {__version__!r} 不一致"
    )
