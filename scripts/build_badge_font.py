"""Build OpenCodeBadges.ttf and OpenCodeUIBadges.ttf with multi-color COLR v0 + CPAL pill glyphs."""

import re
import struct
from io import BytesIO
from pathlib import Path
from fontTools.colorLib.builder import buildCOLR, buildCPAL
from fontTools.feaLib.builder import addOpenTypeFeaturesFromString
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.boundsPen import BoundsPen
from fontTools.pens.recordingPen import DecomposingRecordingPen
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

UPEM = 2048
DLL_CANDIDATES = [
    Path.home() / "AppData/Local/Programs/ai.opencode.desktop/opencode-desktop.dll",
]
SRC_FONT_CANDIDATES = [
    Path(r"C:\Windows\Fonts\segoeuib.ttf"),
    Path(r"C:\Windows\Fonts\segoeui.ttf"),
    Path("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"),
    Path("/System/Library/Fonts/Supplemental/Arial Bold.ttf"),
]
BASE_UI_FONT_CANDIDATES = [
    Path(r"C:\Windows\Fonts\segoeui.ttf"),
    Path("/usr/share/fonts/truetype/inter/Inter-Regular.ttf"),
    Path("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"),
    Path("/System/Library/Fonts/Supplemental/Arial.ttf"),
]

# Free uses exact OpenCode Desktop native blue (#63acf9) sampled from UI; other 9 keep Turn 9 palette.
# Triggered via `· Free`..`· Text` OpenType GSUB ligatures (plus PUA U+F8F0..U+F8F9 / U+1FB10..U+1FB19).
BADGES = [
    # (codepoint, alt_codepoint, slug, label, text_rgba, border_rgba, bg_rgba)
    (0xF8F0, 0x1FB10, "free", "Free", "#63acf9ff", "#3b82f68c", "#3b82f626"),
    (0xF8F1, 0x1FB11, "paid", "Paid", "#fcd34dff", "#fbbf248c", "#f59e0b2e"),
    (0xF8F2, 0x1FB12, "thinking", "Thinking", "#e9d5ffff", "#c084fc8c", "#a855f733"),
    (0xF8F3, 0x1FB13, "vision", "Vision", "#bae6fdff", "#38bdf88c", "#0ea5e930"),
    (0xF8F4, 0x1FB14, "image", "Image", "#fbcfe8ff", "#f472b68c", "#ec489930"),
    (0xF8F5, 0x1FB15, "video", "Video", "#fed7aaff", "#fb923c8c", "#f9731630"),
    (0xF8F6, 0x1FB16, "audio", "Audio", "#a5f3fcff", "#22d3ee8c", "#06b6d430"),
    (0xF8F7, 0x1FB17, "embedding", "Embed", "#c7d2feff", "#818cf88c", "#6366f133"),
    (0xF8F8, 0x1FB18, "code", "Code", "#cbd5e1ff", "#94a3b888", "#94a3b82e"),
    (0xF8F9, 0x1FB19, "text", "Text", "#94a3b8ff", "#94a3b868", "#94a3b824"),
]


def hex_to_rgba(hex_color: str) -> tuple[float, float, float, float]:
    h = hex_color.lstrip("#")
    r = int(h[0:2], 16) / 255.0
    g = int(h[2:4], 16) / 255.0
    b = int(h[4:6], 16) / 255.0
    a = int(h[6:8], 16) / 255.0 if len(h) >= 8 else 1.0
    return (r, g, b, a)


def emit_rounded_rect(pen, x0: int, y0: int, x1: int, y1: int, r: int, clockwise: bool = True) -> None:
    r = min(r, (x1 - x0) // 2, (y1 - y0) // 2)
    if clockwise:
        pen.moveTo((x0 + r, y0))
        pen.qCurveTo((x0, y0), (x0, y0 + r))
        pen.lineTo((x0, y1 - r))
        pen.qCurveTo((x0, y1), (x0 + r, y1))
        pen.lineTo((x1 - r, y1))
        pen.qCurveTo((x1, y1), (x1, y1 - r))
        pen.lineTo((x1, y0 + r))
        pen.qCurveTo((x1, y0), (x1 - r, y0))
        pen.closePath()
    else:
        pen.moveTo((x0 + r, y0))
        pen.lineTo((x1 - r, y0))
        pen.qCurveTo((x1, y0), (x1, y0 + r))
        pen.lineTo((x1, y1 - r))
        pen.qCurveTo((x1, y1), (x1 - r, y1))
        pen.lineTo((x0 + r, y1))
        pen.qCurveTo((x0, y1), (x0, y1 - r))
        pen.lineTo((x0, y0 + r))
        pen.qCurveTo((x0, y0), (x0 + r, y0))
        pen.closePath()


def build_text_contours(src_font: TTFont, text: str, scale: float, x_offset: float, baseline_y: float):
    cmap = src_font.getBestCmap()
    hmtx = src_font["hmtx"]
    glyph_set = src_font.getGlyphSet()
    src_upem = src_font["head"].unitsPerEm
    norm = scale * (UPEM / src_upem)

    recordings = []
    pen_x = 0.0
    for ch in text:
        gname = cmap[ord(ch)]
        rec = DecomposingRecordingPen(glyph_set)
        glyph_set[gname].draw(rec)
        recordings.append((rec, pen_x))
        adv, _ = hmtx[gname]
        pen_x += adv

    # Measure scaled bounds relative to the font's natural y=0 baseline
    bpen = BoundsPen(glyph_set)
    for rec, gx in recordings:
        rec.replay(TransformPen(bpen, (norm, 0, 0, norm, gx * norm, 0)))
    xmin, ymin, xmax, ymax = bpen.bounds

    out_pen = TTGlyphPen(None)
    dx = x_offset - xmin
    dy = baseline_y
    for rec, gx in recordings:
        rec.replay(TransformPen(out_pen, (norm, 0, 0, norm, dx + gx * norm, dy)))
    return out_pen.glyph(), (xmax - xmin), (ymax - ymin)


def main() -> None:
    ui_font = load_base_ui_font()
    if ui_font is not None and "fvar" in ui_font:
        src_font = instantiateVariableFont(ui_font, {"wght": 500})
    elif ui_font is not None:
        src_font = ui_font
    else:
        src_path = next((p for p in SRC_FONT_CANDIDATES if p.exists()), None)
        if src_path is None:
            raise FileNotFoundError("No base sans-serif font found on this system.")
        src_font = TTFont(src_path)
    out_path = Path(__file__).resolve().parent.parent / "assets" / "OpenCodeBadges.ttf"
    out_path.parent.mkdir(parents=True, exist_ok=True)

    glyph_order = [".notdef"]
    glyf_map = {}
    metrics = {".notdef": (1024, 0)}
    empty_pen = TTGlyphPen(None)
    glyf_map[".notdef"] = empty_pen.glyph()

    cmap = {}
    palette = []
    color_layers = {}

    def add_palette_color(rgba_hex: str) -> int:
        rgba = hex_to_rgba(rgba_hex)
        if rgba in palette:
            return palette.index(rgba)
        palette.append(rgba)
        return len(palette) - 1

    pill_y0 = -430
    pill_y1 = 1860
    border_w = 100
    pad_x = 320
    pill_radius = 440
    text_scale = 0.96
    baseline_y = 0

    for cp, alt_cp, slug, label, text_hex, border_hex, bg_hex in BADGES:
        base_name = f"badge_{slug}"
        fill_name = f"pill_fill_{slug}"
        border_name = f"pill_border_{slug}"
        text_name = f"pill_text_{slug}"

        # Measure text at origin, then compute pill width & baseline-aligned offset
        probe_glyph, text_w, text_h = build_text_contours(src_font, label, text_scale, 0, baseline_y)
        pill_w = int(round(text_w + pad_x * 2))
        advance = pill_w + 40  # trailing space char supplies inter-pill gap
        x0 = 20
        x1 = x0 + pill_w

        text_dx = x0 + (pill_w - text_w) / 2.0
        text_glyph, _, _ = build_text_contours(src_font, label, text_scale, text_dx, baseline_y)

        # Keep base glyph empty so COLR-capable engines don't double-paint monochrome base contours on top of COLR layers
        glyph_order.append(base_name)
        glyf_map[base_name] = TTGlyphPen(None).glyph()
        metrics[base_name] = (advance, 0)
        cmap[cp] = base_name
        cmap[alt_cp] = base_name

        # Fill layer
        fill_pen = TTGlyphPen(None)
        emit_rounded_rect(
            fill_pen,
            x0 + border_w,
            pill_y0 + border_w,
            x1 - border_w,
            pill_y1 - border_w,
            max(120, pill_radius - border_w),
            clockwise=True,
        )
        glyph_order.append(fill_name)
        glyf_map[fill_name] = fill_pen.glyph()
        metrics[fill_name] = (advance, x0 + border_w)

        # Border ring layer (outer CW + inner CCW so border & fill don't overlap)
        border_pen = TTGlyphPen(None)
        emit_rounded_rect(border_pen, x0, pill_y0, x1, pill_y1, pill_radius, clockwise=True)
        emit_rounded_rect(
            border_pen,
            x0 + border_w,
            pill_y0 + border_w,
            x1 - border_w,
            pill_y1 - border_w,
            max(120, pill_radius - border_w),
            clockwise=False,
        )
        glyph_order.append(border_name)
        glyf_map[border_name] = border_pen.glyph()
        metrics[border_name] = (advance, x0)

        # Text foreground layer
        glyph_order.append(text_name)
        glyf_map[text_name] = text_glyph
        metrics[text_name] = (advance, int(round(text_dx)))

        c_bg = add_palette_color(bg_hex)
        c_border = add_palette_color(border_hex)
        c_text = add_palette_color(text_hex)
        color_layers[base_name] = [
            (fill_name, c_bg),
            (border_name, c_border),
            (text_name, c_text),
        ]

    fb = FontBuilder(UPEM, isTTF=True)
    fb.setupGlyphOrder(glyph_order)
    fb.setupCharacterMap(cmap)
    fb.setupGlyf(glyf_map)
    fb.setupHorizontalMetrics(metrics)
    fb.setupHorizontalHeader(ascent=1984, descent=-494)
    fb.setupNameTable(
        {
            "familyName": "OpenCode Badges",
            "styleName": "Regular",
            "uniqueFontIdentifier": "OpenCodeBadges-Regular-1.0",
            "fullName": "OpenCode Badges",
            "psName": "OpenCodeBadges-Regular",
            "version": "Version 1.000",
        }
    )
    fb.setupOS2(
        sTypoAscender=1984,
        sTypoDescender=-494,
        sTypoLineGap=0,
        usWinAscent=2269,
        usWinDescent=660,
        fsSelection=0x0040,
        fsType=0,
        ulUnicodeRange1=0,
        ulUnicodeRange2=1 << 28,  # Bit 60: Private Use Area (U+E000-U+F8FF)
    )
    fb.setupPost()

    tt = fb.font
    tt["CPAL"] = buildCPAL([palette])
    tt["COLR"] = buildCOLR(color_layers, version=0, glyphMap=tt.getReverseGlyphMap())
    tt.save(out_path)
    print(f"Built {out_path} ({out_path.stat().st_size} bytes, {len(BADGES)} colored pill glyphs)")

    ui_font = load_base_ui_font()
    if ui_font is not None:
        ui_out = out_path.parent / "OpenCodeUIBadges.ttf"
        build_merged_ui_font(ui_font, out_path, ui_out)


def load_base_ui_font():
    for dll_path in DLL_CANDIDATES:
        if not dll_path.exists():
            continue
        data = dll_path.read_bytes()
        for m in re.finditer(b"\x00\x01\x00\x00", data):
            off = m.start()
            if off + 12 > len(data):
                continue
            nt = struct.unpack(">H", data[off + 4 : off + 6])[0]
            if not (5 <= nt <= 40):
                continue
            tags = [data[off + 12 + 16 * i : off + 16 + 16 * i] for i in range(nt)]
            if all(all(32 <= b < 127 for b in t) for t in tags) and b"cmap" in tags:
                try:
                    max_end = max(
                        struct.unpack(">II", data[off + 20 + 16 * i : off + 28 + 16 * i])[0]
                        + struct.unpack(">II", data[off + 20 + 16 * i : off + 28 + 16 * i])[1]
                        for i in range(nt)
                    )
                    tt = TTFont(BytesIO(data[off : off + max_end + 64]))
                    names = [n.toUnicode() for n in tt["name"].names if n.nameID == 4]
                    if any("Inter" in x for x in names):
                        return tt
                    tt.close()
                except Exception:
                    pass
    for candidate in BASE_UI_FONT_CANDIDATES:
        if candidate.exists():
            return TTFont(candidate)
    return None


def add_pill_ligatures(font_tt: TTFont) -> None:
    """Install OpenType GSUB `liga` rules mapping `· Free`..`· Text` -> `badge_*` while preserving GPOS/GDEF."""
    cm = font_tt.getBestCmap()
    if not cm:
        return
    sub_lines = []
    for _, _, slug, label, _, _, _ in BADGES:
        seq = f"\u00b7 {label}"
        if all(ord(ch) in cm for ch in seq):
            glyphs = " ".join(cm[ord(ch)] for ch in seq)
            sub_lines.append(f"  sub {glyphs} by badge_{slug};")
    if not sub_lines:
        return
    fea = (
        "languagesystem DFLT dflt;\n"
        "languagesystem latn dflt;\n"
        "feature liga {\n" + "\n".join(sub_lines) + "\n} liga;\n"
    )
    addOpenTypeFeaturesFromString(font_tt, fea, tables=["GSUB"])


def build_merged_ui_font(base_tt: TTFont, badge_path: Path, out_path: Path) -> None:
    badge_tt = TTFont(badge_path)
    glyf_tbl = base_tt["glyf"]
    hmtx_tbl = base_tt["hmtx"]
    gvar_tbl = base_tt["gvar"] if "gvar" in base_tt else None
    if "HVAR" in base_tt:
        del base_tt["HVAR"]

    glyph_order = list(base_tt.getGlyphOrder())
    for gname in badge_tt.getGlyphOrder():
        if gname == ".notdef":
            continue
        glyph_order.append(gname)
        glyf_tbl[gname] = badge_tt["glyf"][gname]
        hmtx_tbl[gname] = badge_tt["hmtx"][gname]
        if gvar_tbl is not None:
            gvar_tbl.variations[gname] = []

    base_tt.setGlyphOrder(glyph_order)

    badge_cmap = badge_tt.getBestCmap()
    for t in base_tt["cmap"].tables:
        if t.format in (4, 12):
            for cp, gname in badge_cmap.items():
                if t.format == 4 and cp >= 0x10000:
                    continue
                t.cmap[cp] = gname

    base_tt["CPAL"] = badge_tt["CPAL"]
    color_layers = {
        gname: [(l.name, l.colorID) for l in layers]
        for gname, layers in badge_tt["COLR"].ColorLayers.items()
    }
    base_tt["COLR"] = buildCOLR(color_layers, version=0, glyphMap=base_tt.getReverseGlyphMap())
    add_pill_ligatures(base_tt)

    new_name_map = {
        1: "OpenCode UI Badges",
        2: "Regular",
        3: "OpenCodeUIBadges-1.0",
        4: "OpenCode UI Badges",
        6: "OpenCodeUIBadges-Regular",
        16: "OpenCode UI Badges",
        17: "Regular",
        21: "OpenCode UI Badges",
        22: "Regular",
        25: "OpenCodeUIBadges",
    }
    for rec in list(base_tt["name"].names):
        if rec.nameID in new_name_map:
            base_tt["name"].setName(
                new_name_map[rec.nameID], rec.nameID, rec.platformID, rec.platEncID, rec.langID
            )

    base_tt.save(out_path)
    print(f"Built {out_path} ({out_path.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
