# -*- coding: utf-8 -*-
"""Structural verification for a generated PPTX. Emits JSON; exits 1 on failure."""
import argparse
import json
import os
import sys

from pptx import Presentation


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--file", required=True)
    parser.add_argument("--min-slides", type=int, default=1)
    args = parser.parse_args()
    path = args.file
    result = {"file": os.path.basename(path), "ok": False, "slides": 0, "bytes": 0, "issues": []}
    if not os.path.isfile(path):
        result["issues"].append("file missing")
    else:
        result["bytes"] = os.path.getsize(path)
        try:
            prs = Presentation(path)
            result["slides"] = len(prs.slides)
        except Exception as exc:
            result["issues"].append(f"pptx unreadable: {exc}")
        if result["slides"] < args.min_slides:
            result["issues"].append(f"slides < {args.min_slides}")
        if result["bytes"] < 10_000:
            result["issues"].append("file too small")
    result["ok"] = not result["issues"]
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
