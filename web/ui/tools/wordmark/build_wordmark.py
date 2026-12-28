#!/usr/bin/env python3
"""Builds src/lib/wordmark.ts: the outline of "Journey" in the Journey font, and the pen strokes that draw it (for the written-by-hand animation).

    python3 -m venv /tmp/wm && /tmp/wm/bin/pip install fonttools scikit-image uharfbuzz pillow numpy scipy
    /tmp/wm/bin/python web/ui/tools/wordmark/build_wordmark.py

How: shape the word with the font (HarfBuzz: kerning, joins) -> its outline as one SVG path; draw that outline into a bitmap; thin the bitmap to a
one-pixel centre line (skeleton); route the pen along it from waypoint to waypoint (the routes are drawn by hand in pen_routes.json); smooth each
stroke into a short cubic path and measure how thick the letter is along it. The page then draws each stroke, in order, as a thick line that reveals the outline (an SVG mask).
The output is committed; rerun this only if the font or the word changes.
"""
import json, math, os, sys
import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage as ndi
from scipy.ndimage import gaussian_filter1d
from skimage.morphology import skeletonize
import uharfbuzz as hb
from fontTools.ttLib import TTFont
from fontTools.pens.basePen import BasePen
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen

HERE = os.path.dirname(os.path.abspath(__file__))
FONT = os.path.join(HERE, '..', '..', 'src', 'fonts', 'Journey-Regular.ttf')
OUT = os.path.join(HERE, '..', '..', 'src', 'lib', 'wordmark.ts')
WORD = 'Journey'
X0, Y0, W, H = -40, -860, 2800, 1260  # the bitmap covers these font units (x right, y down); 1 unit = 1 pixel

# ---- 1. shape and outline
blob = hb.Blob.from_file_path(FONT); face = hb.Face(blob); hbfont = hb.Font(face)
buf = hb.Buffer(); buf.add_str(WORD); buf.guess_segment_properties(); hb.shape(hbfont, buf, {'kern': True, 'liga': True, 'calt': True})
tt = TTFont(FONT); gs = tt.getGlyphSet(); order = tt.getGlyphOrder()
svg = SVGPathPen(gs, ntos=lambda v: str(int(round(v)))); x = 0
for info, pos in zip(buf.glyph_infos, buf.glyph_positions):
    gs[order[info.codepoint]].draw(TransformPen(svg, (1, 0, 0, -1, x + pos.x_offset, -pos.y_offset))); x += pos.x_advance
outline = svg.getCommands()

class Flat(BasePen):
    def __init__(self, gs, steps=14):
        super().__init__(gs); self.contours = []; self.cur = None; self.steps = steps
    def _moveTo(self, p): self.cur = [p]
    def _lineTo(self, p): self.cur.append(p)
    def _curveToOne(self, a, b, c):
        p0 = self.cur[-1]
        for i in range(1, self.steps + 1):
            t = i / self.steps; m = 1 - t
            self.cur.append((m**3*p0[0]+3*m*m*t*a[0]+3*m*t*t*b[0]+t**3*c[0], m**3*p0[1]+3*m*m*t*a[1]+3*m*t*t*b[1]+t**3*c[1]))
    def _qCurveToOne(self, a, b):
        p0 = self.cur[-1]
        for i in range(1, self.steps + 1):
            t = i / self.steps; m = 1 - t
            self.cur.append((m*m*p0[0]+2*m*t*a[0]+t*t*b[0], m*m*p0[1]+2*m*t*a[1]+t*t*b[1]))
    def _closePath(self): self.contours.append(self.cur); self.cur = None
    def _endPath(self): self.contours.append(self.cur); self.cur = None

def area(c): return sum(c[i][0]*c[(i+1) % len(c)][1]-c[(i+1) % len(c)][0]*c[i][1] for i in range(len(c)))/2

# ---- 2. bitmap
bm = Image.new('L', (W, H), 0); x = 0
for info, pos in zip(buf.glyph_infos, buf.glyph_positions):
    pen = Flat(gs); gs[order[info.codepoint]].draw(pen)
    polys = [[((px + x + pos.x_offset) - X0, (-py - pos.y_offset) - Y0) for px, py in c] for c in pen.contours]
    areas = [area(p) for p in polys]; big = max(range(len(polys)), key=lambda i: abs(areas[i])); outer = 1 if areas[big] > 0 else -1
    layer = Image.new('L', (W, H), 0); d = ImageDraw.Draw(layer)
    for p, a in zip(polys, areas):
        if (1 if a > 0 else -1) == outer: d.polygon(p, fill=255)
    for p, a in zip(polys, areas):
        if (1 if a > 0 else -1) != outer: d.polygon(p, fill=0)
    bm = Image.fromarray(np.maximum(np.array(bm), np.array(layer))); x += pos.x_advance
img = np.array(bm) > 0
dt = ndi.distance_transform_edt(img)
ys, xs = np.nonzero(img); bx0, bx1, by0, by1 = xs.min(), xs.max(), ys.min(), ys.max()

# ---- 3. skeleton
sk = skeletonize(img)

# ---- 4. the pen's route: drawn by hand (pen_routes.json), not guessed
# Each stroke is a list of waypoints (x, y in bitmap pixels) in writing order, taken from a printout of the word on which the route was drawn with a marker
# (big dot = where the pen touches down). The waypoints lie on the skeleton; between two of them the pen follows the shortest way along the skeleton.
from skimage.graph import route_through_array
cost = np.where(sk, 1.0, 1e5)
ROUTES = json.load(open(os.path.join(HERE, 'pen_routes.json')))
raw = []
for name, wps in ROUTES.items():
    path = []
    for (ax, ay), (bx, by) in zip(wps, wps[1:]):
        seg, _ = route_through_array(cost, (ay, ax), (by, bx), fully_connected=True, geometric=True)
        path += seg if not path else seg[1:]
    raw.append(path)

# ---- 5. smooth, resample, fit
def resample(pts, step):
    d = np.r_[0, np.cumsum(np.hypot(*np.diff(pts, axis=0).T))]
    if d[-1] < step: return pts, d[-1]
    t = np.arange(0, d[-1], step); t = np.r_[t, d[-1]]
    return np.c_[np.interp(t, d, pts[:, 0]), np.interp(t, d, pts[:, 1])], d[-1]
strokes = []
for s in raw:
    a = np.array([(x_, y_) for y_, x_ in s], float)
    if len(a) < 12: continue
    sm = np.c_[gaussian_filter1d(a[:, 0], 4, mode='nearest'), gaussian_filter1d(a[:, 1], 4, mode='nearest')]
    sm[0], sm[-1] = a[0], a[-1]
    pts, length = resample(sm, 20)
    if length < 40: continue   # a crumb at a crossing: the neighbouring strokes' round caps cover it
    thick = 2 * np.percentile([dt[int(round(y_)), int(round(x_))] for x_, y_ in a], 92)
    p = pts + np.array([X0, Y0])
    d = f'M{p[0][0]:.0f} {p[0][1]:.0f}'
    P = np.vstack([p[0], p, p[-1]])   # Catmull-Rom -> cubic Bezier
    for i in range(1, len(P) - 2):
        c1 = P[i] + (P[i+1] - P[i-1]) / 6; c2 = P[i+1] - (P[i+2] - P[i]) / 6
        d += f'C{c1[0]:.0f} {c1[1]:.0f} {c2[0]:.0f} {c2[1]:.0f} {P[i+1][0]:.0f} {P[i+1][1]:.0f}'
    strokes.append({'d': d, 'len': int(round(length)), 'w': int(round(thick * 1.2))})

pad = 10
vb = f'{bx0 + X0 - pad} {by0 + Y0 - pad} {bx1 - bx0 + 2*pad} {by1 - by0 + 2*pad}'
with open(OUT, 'w') as f:
    f.write('// Generated by web/ui/tools/wordmark/build_wordmark.py: do not edit.\n// "Journey" in the Journey font: its outline, and the pen strokes (in writing order) that draw it. See components/Wordmark.tsx.\n')
    f.write(f'export const WORDMARK = {{\n  viewBox: {json.dumps(vb)},\n  outline: {json.dumps(outline)},\n  strokes: {json.dumps(strokes, indent=2)},\n}} as const;\n')
print('strokes', len(strokes), 'total length', sum(s['len'] for s in strokes), 'widths', [s['w'] for s in strokes], 'viewBox', vb, 'bytes', os.path.getsize(OUT))
