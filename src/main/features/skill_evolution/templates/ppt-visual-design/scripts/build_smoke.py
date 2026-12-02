# -*- coding: utf-8 -*-
"""Minimal 3-slide starter using the shared design primitives."""
import argparse
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from pptx import Presentation
from pptx.util import Inches
from helpers import SW, SH, new, head, footer, card, kicker, txt


def build(out: str) -> int:
    prs = Presentation()
    prs.slide_width = Inches(SW)
    prs.slide_height = Inches(SH)
    s = new(prs)
    kicker(s, 1, "STARTER")
    head(s, 1, "STARTER", "A light, high-design deck", "Every page has a visual layer.")
    card(s, 0.9, 2.4, 11.5, 2.2, "01", "One core sentence", "Replace this text with the page's single point.")
    footer(s, 1, "PPT visual design")
    s = new(prs)
    head(s, 2, "METHOD", "Three steps", "Plan → build → verify.")
    for i, label in enumerate(("Plan the narrative", "Build the visual layer", "Verify and deliver")):
        card(s, 0.9, 2.4 + i * 1.55, 11.5, 1.2, f"0{i + 1}", label, "Keep one point per block.")
    footer(s, 2, "PPT visual design")
    s = new(prs)
    head(s, 3, "DELIVERY", "Ship the deck and its proof", "PPTX + PDF + page PNGs.")
    txt(s, 0.9, 2.4, 11.5, 1.2, "Never deliver a text-only page; if the in-app preview only reads text, deliver the PDF and PNGs.", 18)
    footer(s, 3, "PPT visual design")
    prs.save(out)
    print(f"saved {out} with {len(prs.slides)} slides")
    return 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", default="deck.pptx")
    args = parser.parse_args()
    raise SystemExit(build(args.out))
