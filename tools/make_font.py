"""把 Noto Sans CJK TC（CFF 外框）轉成 TrueType 外框，讓外掛輸出 PDF 時只嵌入用到的字。
原因：pdf-lib 對 CFF 字型只能整套嵌入，每份譯文 PDF 會多約 16 MB。只需要跑一次。
用法：python3 tools/make_font.py   （需要 fonttools）→ ~/.local/share/zbp/NotoSansTC-Regular.ttf"""
import os, sys
from fontTools.ttLib import TTCollection, TTFont, newTable
from fontTools.pens.cu2quPen import Cu2QuPen
from fontTools.pens.ttGlyphPen import TTGlyphPen

src = sys.argv[1] if len(sys.argv) > 1 else '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc'
out = os.path.expanduser('~/.local/share/zbp/NotoSansTC-Regular.ttf')
f = next(x for x in TTCollection(src).fonts if x['name'].getDebugName(1).startswith('Noto Sans CJK TC'))
gs, order, glyphs = f.getGlyphSet(), f.getGlyphOrder(), {}
for g in order:
    pen = TTGlyphPen(None)
    gs[g].draw(Cu2QuPen(pen, 1.0, reverse_direction=True))
    glyphs[g] = pen.glyph()
glyf = newTable('glyf'); glyf.glyphOrder = order; glyf.glyphs = glyphs
f['loca'] = newTable('loca'); f['glyf'] = glyf
f['hmtx'].metrics = {g: (w, getattr(glyphs[g], 'xMin', 0) if glyphs[g].numberOfContours else 0) for g, (w, _) in f['hmtx'].metrics.items()}
for g in glyphs.values(): g.recalcBounds(glyf)
f['hmtx'].metrics = {g: (w, getattr(glyphs[g], 'xMin', 0)) for g, (w, _) in f['hmtx'].metrics.items()}
m = f['maxp']; m.tableVersion = 0x00010000
for k, v in dict(maxZones=1, maxTwilightPoints=0, maxStorage=0, maxFunctionDefs=0, maxInstructionDefs=0, maxStackElements=0, maxSizeOfInstructions=0, maxComponentElements=0, maxPoints=0, maxContours=0, maxCompositePoints=0, maxCompositeContours=0, maxComponentDepth=0).items(): setattr(m, k, v)
f['post'].formatType = 3.0
for t in ('CFF ', 'VORG', 'GSUB', 'GPOS', 'GDEF', 'BASE', 'vhea', 'vmtx', 'DSIG'):
    if t in f: del f[t]
f.sfntVersion = '\x00\x01\x00\x00'; f.flavor = None
os.makedirs(os.path.dirname(out), exist_ok=True); f.save(out)
print(out, round(os.path.getsize(out) / 1e6, 1), 'MB', len(order), 'glyphs')
