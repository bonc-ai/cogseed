# -*- coding: utf-8 -*-
"""Negative/positive fixtures for the verification gate.

textonly.pptx : white pages with text boxes only  -> must FAIL --require-visual-layer
darkpage.pptx : full-bleed dark background        -> must FAIL the dark-page check
"""
import argparse
import os

from pptx import Presentation
from pptx.enum.shapes import MSO_SHAPE
from pptx.dml.color import RGBColor
from pptx.enum.text import PP_ALIGN
from pptx.util import Inches, Pt

SW, SH = 13.3333, 7.5


def _blank(prs, bg="FFFFFF"):
    s = prs.slides.add_slide(prs.slide_layouts[6])
    s.background.fill.solid()
    s.background.fill.fore_color.rgb = RGBColor.from_string(bg)
    return s


def _text(slide, x, y, w, h, text, size=20, color="15181D"):
    box = slide.shapes.add_textbox(Inches(x), Inches(y), Inches(w), Inches(h))
    tf = box.text_frame
    tf.text = text
    tf.paragraphs[0].alignment = PP_ALIGN.LEFT
    for run in tf.paragraphs[0].runs:
        run.font.size = Pt(size)
        run.font.color.rgb = RGBColor.from_string(color)
    return box


def textonly(out, slides=3):
    prs = Presentation()
    prs.slide_width, prs.slide_height = Inches(SW), Inches(SH)
    for i in range(1, slides + 1):
        s = _blank(prs)
        _text(s, 0.9, 0.9, 11.5, 1.0, "纯文字页 %d" % i, 32)
        _text(s, 0.9, 2.2, 11.5, 3.0, "这一页只有文字，没有背景、卡片或色块。")
    prs.save(out)
    return out


def darkpage(out):
    prs = Presentation()
    prs.slide_width, prs.slide_height = Inches(SW), Inches(SH)
    s = _blank(prs, "14161A")
    _text(s, 0.9, 0.9, 11.5, 1.0, "深色整页底", 32, "EDEFF2")
    prs.save(out)
    return out




def overlap_regression(out):
    """Text box straddling a filled rectangle: must FAIL checks.overlaps."""
    prs = Presentation()
    prs.slide_width, prs.slide_height = Inches(SW), Inches(SH)
    s = _blank(prs)
    rect = s.shapes.add_shape(MSO_SHAPE.RECTANGLE, Inches(2), Inches(2), Inches(5), Inches(2))
    rect.fill.solid()
    rect.fill.fore_color.rgb = RGBColor.from_string("EEF6F3")
    rect.line.color.rgb = RGBColor.from_string("0F7A6B")
    _text(s, 3, 3.6, 3.2, 1.0, "文字压在容器边界上", 24)
    prs.save(out)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--outdir", default="fixtures")
    args = ap.parse_args()
    os.makedirs(args.outdir, exist_ok=True)
    made = [textonly(os.path.join(args.outdir, "textonly.pptx")),
            darkpage(os.path.join(args.outdir, "darkpage.pptx")),
            overlap_regression(os.path.join(args.outdir, "overlap_regression.pptx"))]
    print("fixtures: " + ", ".join(os.path.basename(m) for m in made))


if __name__ == "__main__":
    raise SystemExit(main())
