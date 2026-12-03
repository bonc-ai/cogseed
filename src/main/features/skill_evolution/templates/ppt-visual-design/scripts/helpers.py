# -*- coding: utf-8 -*-
from pptx.util import Inches, Pt, Emu
from pptx.dml.color import RGBColor
from pptx.enum.text import PP_ALIGN, MSO_ANCHOR
from pptx.enum.shapes import MSO_SHAPE
from pptx.oxml.ns import qn

SW, SH = 13.3333, 7.5

# ---- 浅色主题调色板：暖白纸底 + 墨色文字 + 深青/深琥珀双强调 ----
BG, BG2 = "FCFCF9", "F2F4EC"
PANEL = "FFFFFF"
LINE = "DCDED2"          # 暖调细描边
TXT, MUTED, DIM = "15181D", "535C68", "6B7480"
TEAL, AMBER, BLUE, ROSE = "0F7A6B", "B4610C", "3757C8", "B8384E"
# 浅色填充（替代原深色块）
TINT_TEAL, TINT_TEAL_LINE = "EEF6F3", "CBE2DA"
TINT_ROSE, TINT_ROSE_LINE = "FDF0F1", "EFD2D7"
TINT_SLATE = "F5F7F8"
TINT_WARM = "F0F4EC"
LATIN = "Helvetica Neue"


def C(h):
    return RGBColor.from_string(h)


def _oval(s, x, y, d, fill):
    sp = s.shapes.add_shape(MSO_SHAPE.OVAL, Inches(x), Inches(y), Inches(d), Inches(d))
    sp.shadow.inherit = False
    sp.fill.solid()
    sp.fill.fore_color.rgb = C(fill)
    sp.line.fill.background()
    return sp


def new(prs, bg=BG):
    s = prs.slides.add_slide(prs.slide_layouts[6])
    s.background.fill.solid()
    s.background.fill.fore_color.rgb = C(bg)

    # 1) 满页极淡渐变（白 → 微米色），提供层次而不是纯白板
    wash = s.shapes.add_shape(MSO_SHAPE.RECTANGLE, Inches(-0.02), Inches(-0.02),
                              Inches(SW + 0.04), Inches(SH + 0.04))
    wash.shadow.inherit = False
    wash.line.fill.background()
    try:
        f = wash.fill
        f.gradient()
        f.gradient_angle = 45.0
        st = f.gradient_stops
        st[0].color.rgb = C("FFFFFF")
        st[0].position = 0.0
        st[1].color.rgb = C("F1F3EA")
        st[1].position = 1.0
    except Exception:
        wash.fill.solid()
        wash.fill.fore_color.rgb = C("FBFBF6")

    # 2) 两团极浅色场：右上偏冷、左下偏暖，给版面一个视重心
    _oval(s, 9.6, -4.6, 7.6, "EBF1E7")
    _oval(s, -2.6, 4.8, 6.0, "F8F2E6")

    # 3) 左侧书脊式强调条
    rect(s, 0.0, 0.0, 0.07, SH, fill=TEAL)
    return s


def _eastasian(run, name):
    rPr = run.font._rPr
    ea = rPr.find(qn("a:ea"))
    if ea is None:
        ea = rPr.makeelement(qn("a:ea"), {})
        rPr.append(ea)
    ea.set("typeface", name)


def rect(slide, x, y, w, h, fill=None, line=None, lw=1.0, radius=None,
         shape=MSO_SHAPE.RECTANGLE, dash=None):
    sp = slide.shapes.add_shape(shape, Inches(x), Inches(y), Inches(w), Inches(h))
    sp.shadow.inherit = False
    if fill:
        sp.fill.solid()
        sp.fill.fore_color.rgb = C(fill)
    else:
        sp.fill.background()
    if line:
        sp.line.color.rgb = C(line)
        sp.line.width = Pt(lw)
        if dash:
            ln = sp.line._get_or_add_ln()
            for tag in ("a:prstDash",):
                el = ln.find(qn(tag))
                if el is None:
                    el = ln.makeelement(qn(tag), {})
                    ln.append(el)
                el.set("val", dash)
    else:
        sp.line.fill.background()
    if radius is not None:
        try:
            sp.adjustments[0] = radius
        except Exception:
            pass
    sp.text_frame.word_wrap = True
    return sp


def txt(slide, x, y, w, h, text, size=15, color=TXT, bold=False,
        align=PP_ALIGN.LEFT, font="PingFang SC", spacing=1.25,
        anchor=MSO_ANCHOR.TOP, italic=False, after=0):
    tb = slide.shapes.add_textbox(Inches(x), Inches(y), Inches(w), Inches(h))
    tf = tb.text_frame
    tf.word_wrap = True
    tf.margin_left = tf.margin_right = tf.margin_top = tf.margin_bottom = 0
    tf.vertical_anchor = anchor
    lines = str(text).split("\n")
    for i, ln in enumerate(lines):
        p = tf.paragraphs[0] if i == 0 else tf.add_paragraph()
        p.alignment = align
        p.line_spacing = spacing
        p.space_before = Pt(0)
        p.space_after = Pt(after)
        r = p.add_run()
        r.text = ln
        r.font.size = Pt(size)
        r.font.bold = bold
        r.font.italic = italic
        r.font.color.rgb = C(color)
        r.font.name = LATIN
        _eastasian(r, font)
    return tb


def kicker(slide, idx, label, x=0.9, y=0.62):
    rect(slide, x, y + 0.055, 0.34, 0.035, fill=TEAL)
    txt(slide, x + 0.48, y - 0.03, 8.0, 0.3,
        "%02d" % idx + "   " + label, size=10.5, color=TEAL, bold=True, spacing=1.0)


def head(slide, idx, label, title, sub=None, title_size=31, y=1.02):
    kicker(slide, idx, label)
    txt(slide, 0.9, y, 11.6, 0.75, title, size=title_size, bold=True, spacing=1.15)
    if sub:
        txt(slide, 0.9, y + 0.72, 11.0, 0.4, sub, size=13, color=MUTED, spacing=1.3)


def footer(slide, page, label="KSTAR × SKILL   运行机制"):
    rect(slide, 0.9, 6.94, 11.53, 0.012, fill=LINE)
    txt(slide, 0.9, 7.05, 8.0, 0.25, label, size=8.5, color=DIM, spacing=1.0)
    txt(slide, 11.6, 7.05, 0.83, 0.25, "%02d" % page, size=8.5, color=TEAL,
        bold=True, align=PP_ALIGN.RIGHT, spacing=1.0)


def item(slide, x, y, w, label, text, accent=TEAL, lsize=13.5, tsize=12.5, gap=0.0):
    rect(slide, x, y + 0.09, 0.16, 0.02, fill=accent)
    txt(slide, x + 0.36, y, w, 0.32, label, size=lsize, bold=True, color=TXT, spacing=1.2)
    txt(slide, x + 0.36, y + 0.30 + gap, w, 0.7, text, size=tsize, color=MUTED, spacing=1.45)


def card(slide, x, y, w, h, num, title, body, accent=TEAL, tsize=15, bsize=11.5):
    # 浅色主题下用一层极淡投影块制造纸片层叠感
    rect(slide, x + 0.045, y + 0.055, w, h, fill="EDEFE6", radius=0.045,
         shape=MSO_SHAPE.ROUNDED_RECTANGLE)
    rect(slide, x, y, w, h, fill=PANEL, line=LINE, lw=0.75, radius=0.045,
         shape=MSO_SHAPE.ROUNDED_RECTANGLE)
    rect(slide, x, y, 0.045, h, fill=accent)
    txt(slide, x + 0.34, y + 0.30, 1.0, 0.3, num, size=10, color=accent, bold=True, spacing=1.0)
    txt(slide, x + 0.34, y + 0.60, w - 0.6, 0.4, title, size=tsize, bold=True, spacing=1.15)
    txt(slide, x + 0.34, y + 0.6 + 0.42, w - 0.62, h - 1.2, body, size=bsize,
        color=MUTED, spacing=1.5)
