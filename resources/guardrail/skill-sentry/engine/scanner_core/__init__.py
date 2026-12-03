"""
scanner_core — Skill Sentry 检测引擎
=======================================

对外公开 API：scan()。CLI 用 `python3 -m engine.scanner_core.report`。

注意：避免在这里 eager import report 模块的符号（会与 `python3 -m` 的
模块执行方式产生 RuntimeWarning: found in sys.modules 冲突）。改用
__getattr__ 懒加载，保持 `from engine.scanner_core import scan` 可用。
"""

import os


def _read_engine_version() -> str:
    """读 ``engine/VERSION``——引擎版本只有这一处事实来源。

    这里曾经是一个手写字符串，``report.py`` 里还有第二个；两者一起漂移过
    2.4.0–2.4.2（发出去的 ``scanner_version`` 一直是 2.3.0，而 VERSION、pin
    与界面都说别的），而错的 ``scanner_version`` 是一句假话——它声称某个
    构建产出了这条判定，同时决定「引擎升级后要不要重判 blocked 回执」。
    一个读者，一个 literal，放在盘上。
    """
    engine_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    try:
        with open(os.path.join(engine_dir, "VERSION"), encoding="utf-8") as fh:
            return fh.read().strip() or "unknown"
    except OSError:
        return "unknown"


__version__ = _read_engine_version()

_LAZY = {"scan", "scan_one_skill", "SCANNER_VERSION"}


def __getattr__(name):
    if name in _LAZY:
        from . import report as _report
        return getattr(_report, name)
    if name == "DEFAULT_RULESET_VERSION":
        from . import rule_loader as _rule_loader
        return _rule_loader.DEFAULT_RULESET_VERSION
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


__all__ = ["scan", "scan_one_skill", "SCANNER_VERSION", "DEFAULT_RULESET_VERSION"]
