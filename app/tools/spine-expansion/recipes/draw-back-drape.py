#!/usr/bin/env python
"""Back-waist cream drape, hand-drawn (replaces the 50px gold strip).

The old strip is only ~45px wide and its gold trim sits *inside* it, so cropping/stretching
duplicates the trim (routes A-D in evidence/p1b-hat-wrap-review.md). This redraw deletes the
strip outright and lays a new panel over the hip. The leading edge is sampled row-by-row from
the body silhouette, so the cloth is guaranteed to sit on the waist/hip with no seam and no
gap, and the hem lands just above the knee like the official side view.

  python recipes/draw-back-drape.py --out side-L-standing-d1.png
"""
import argparse

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

D = 'derived/casual-multiview-sitstand/p1b-part-rebuild/'
ap = argparse.ArgumentParser()
ap.add_argument('--base', default='side-L-standing-rev5.png')
ap.add_argument('--out', default='side-L-standing-d1.png')
ap.add_argument('--dx', type=float, default=0.0)
ap.add_argument('--inset', type=float, default=12.0, help='how far inside the body edge the cloth starts')
A = ap.parse_args()

SS = 3

LIGHT = (250, 245, 228)
BASE = (227, 221, 202)
MID = (205, 198, 179)
SHADE = (181, 172, 152)
DEEP = (150, 138, 118)
LINE = (78, 58, 46)
GOLD_HI = (250, 229, 174)
GOLD = (223, 187, 116)
CHECK_A = (240, 231, 206)
CHECK_B = (227, 216, 188)

Y_TOP, Y_HEM = 548, 868

BACK = [(600, 576), (614, 614), (628, 658), (641, 706), (652, 754), (659, 798), (660, 830)]
HEM = [(660, 830), (656, 848), (648, 868), (640, 848), (632, 832), (623, 850), (614, 876),
       (605, 852), (596, 836), (588, 848), (580, 860)]


def chaikin(pts, it=4, closed=True):
    for _ in range(it):
        out = []
        n = len(pts)
        for i in range(n if closed else n - 1):
            p, q = np.array(pts[i], float), np.array(pts[(i + 1) % n], float)
            out.append(0.75 * p + 0.25 * q)
            out.append(0.25 * p + 0.75 * q)
        pts = out
    return np.array(pts)


def spts(pts, smooth=True):
    p = chaikin(np.array(pts, float), it=4 if smooth else 1, closed=False)
    return [(x * SS, y * SS) for x, y in p]


def poly_mask(size, pts):
    m = Image.new('L', size, 0)
    ImageDraw.Draw(m).polygon([tuple(v) for v in pts], fill=255)
    return m


def band(mask, dx=0, dy=0, blur=0):
    """mask minus itself shifted -> band hugging one silhouette edge"""
    m = mask.transform(mask.size, Image.AFFINE, (1, 0, -dx, 0, 1, -dy), resample=Image.BILINEAR)
    out = Image.fromarray(((np.array(mask) > 120) & ~(np.array(m) > 120)).astype(np.uint8) * 255)
    return out.filter(ImageFilter.GaussianBlur(blur)) if blur else out


# --- 1. delete the old strip ---------------------------------------------
base = Image.open(D + A.base).convert('RGBA')
a = np.array(base)
rgb = a[:, :, :3].astype(int)
r, g, b = rgb[:, :, 0], rgb[:, :, 1], rgb[:, :, 2]
box = np.zeros(a.shape[:2], bool)
box[552:894, 540:644] = True
tan = (r > 148) & (r < 252) & (g > 110) & (g < 224) & (b > 38) & (b < 178) & ((r - b) > 50)
key = box & tan & (a[:, :, 3] > 26)
key = np.array(Image.fromarray((key * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(3))) > 0
# erase to transparency and leave it: the drape sits behind the body, so every hole the
# strip leaves behind is filled by the drape showing through
a[key] = (0, 0, 0, 0)

# the strip drags anti-aliased dust with it: keep only what is still attached to the body
from collections import deque
solid = a[:, :, 3] > 6
seen = np.zeros_like(solid)
q = deque([(700, 450)])
seen[700, 450] = True
while q:
    y, x = q.popleft()
    for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
        ny, nx = y + dy, x + dx
        if 0 <= ny < a.shape[0] and 0 <= nx < a.shape[1] and solid[ny, nx] and not seen[ny, nx]:
            seen[ny, nx] = True
            q.append((ny, nx))
boxonly = np.zeros_like(solid)
boxonly[520:906, 500:690] = True
a[boxonly & solid & ~seen] = (0, 0, 0, 0)

# and smooth the bite the strip left in the shorts / thigh
al = Image.fromarray(a[:, :, 3])
y0, y1, x0, x1 = 548, 906, 520, 620
med = np.array(al.crop((x0, y0, x1, y1)).filter(ImageFilter.MedianFilter(3)))
a[y0:y1, x0:x1, 3] = med
base = Image.fromarray(a)
W, H = base.size
big = (W * SS, H * SS)

# --- 2. body edge per row, so the cloth can follow the hip ---------------
alpha = np.array(base)[:, :, 3]
edge = {}
for y in range(Y_TOP, Y_HEM + 1):
    xs = np.where(alpha[y, 330:700] > 60)[0]
    if len(xs):
        edge[y] = 330 + xs.max()
if not edge:
    raise SystemExit('no body edge found')
ys = np.array(sorted(edge))
es = np.array([edge[y] for y in ys], float)
# median then moving average, so leftovers of the deleted strip do not wiggle the seam
es = np.array([np.median(es[max(0, i - 4):i + 5]) for i in range(len(es))])
k = 9
es = np.convolve(np.pad(es, (k // 2, k // 2), mode='edge'), np.ones(k) / k, 'valid')
edge_s = dict(zip(ys, es))

top_in = (edge_s[Y_TOP] - A.inset, Y_TOP)
# leading edge, top -> bottom, sampled off the silhouette of the body
lead = [top_in] + [(float(edge_s[y]) - A.inset, float(y)) for y in range(Y_TOP + 9, Y_HEM + 1, 9)]
sil_pts = [top_in] + BACK + HEM + list(reversed(lead))[1:]

sil = chaikin(np.array(sil_pts, float), it=4, closed=True)
sil = [(x * SS, y * SS) for x, y in sil]
mask = poly_mask(big, sil)

# --- 3. paint ------------------------------------------------------------
cloth = Image.new('RGBA', big, BASE + (255,))
cloth.putalpha(mask)

# broad mid tone from the back edge inward
mid = band(mask, dx=-15 * SS, dy=0, blur=3.4 * SS)
mid = Image.composite(mid, Image.new('L', big, 0), mask)
layer = Image.new('RGBA', big, MID + (0,))
layer.putalpha(mid.point(lambda v: int(v * 0.95)))
cloth = Image.alpha_composite(cloth, layer)

# tight shade on the back edge and the hem
rim = Image.fromarray(np.maximum(np.array(band(mask, dx=-5 * SS, dy=0, blur=1.2 * SS)),
                                 np.array(band(mask, dx=0, dy=5 * SS, blur=1.6 * SS))))
rim = Image.composite(rim, Image.new('L', big, 0), mask)
layer = Image.new('RGBA', big, SHADE + (0,))
layer.putalpha(rim.point(lambda v: int(v * 0.95)))
cloth = Image.alpha_composite(cloth, layer)

# deeper tone creeping up from the hem
deep = band(mask, dx=0, dy=50 * SS, blur=12 * SS)
deep = Image.composite(deep, Image.new('L', big, 0), mask)
layer = Image.new('RGBA', big, DEEP + (0,))
layer.putalpha(deep.point(lambda v: int(v * 0.55)))
cloth = Image.alpha_composite(cloth, layer)

# shadow tucked under the vest hem
hem_sh = poly_mask(big, spts([(top_in[0], Y_TOP - 2), (600, 580), (604, 600), (top_in[0] + 6, Y_TOP + 16)]))
hem_sh = hem_sh.filter(ImageFilter.GaussianBlur(2.6 * SS))
hem_sh = Image.composite(hem_sh, Image.new('L', big, 0), mask)
layer = Image.new('RGBA', big, SHADE + (0,))
layer.putalpha(hem_sh.point(lambda v: int(v * 0.95)))
cloth = Image.alpha_composite(cloth, layer)

# light plane down the front half
front = band(mask, dx=24 * SS, dy=0, blur=6 * SS)
front = Image.composite(front, Image.new('L', big, 0), mask)
layer = Image.new('RGBA', big, LIGHT + (0,))
layer.putalpha(front.point(lambda v: int(v * 0.55)))
cloth = Image.alpha_composite(cloth, layer)

# creases
for line, alpha_, wid in [
    ([(558, 584), (565, 652), (569, 722), (568, 792), (572, 844)], 96, 2.4),
    ([(594, 596), (603, 666), (608, 738), (609, 800), (612, 842)], 80, 2.0),
    ([(577, 578), (584, 646), (588, 716), (587, 782)], 50, 1.6),
]:
    l = Image.new('L', big, 0)
    ImageDraw.Draw(l).line(spts(line), fill=alpha_, width=int(wid * SS), joint='curve')
    l = l.filter(ImageFilter.GaussianBlur(1.5 * SS))
    l = Image.composite(l, Image.new('L', big, 0), mask)
    layer = Image.new('RGBA', big, DEEP + (0,))
    layer.putalpha(l)
    cloth = Image.alpha_composite(cloth, layer)

# --- contact shadow: the hip / shorts shade the cloth right behind them ---
body_a = base.getchannel('A').point(lambda v: 255 if v > 60 else 0).resize(big, Image.LANCZOS)
grown = body_a.filter(ImageFilter.MaxFilter(33)).filter(ImageFilter.GaussianBlur(6 * SS))
cs = Image.fromarray(((np.array(grown) > 100) & ~(np.array(body_a) > 100)).astype(np.uint8) * 255)
cs = Image.composite(cs, Image.new('L', big, 0), mask)
layer = Image.new('RGBA', big, (128, 104, 84, 0))
layer.putalpha(cs.point(lambda v: int(v * 0.50)))
cloth = Image.alpha_composite(cloth, layer)

# --- 4. gold trim + check patch -----------------------------------------
trim = Image.new('RGBA', big, (0, 0, 0, 0))
td = ImageDraw.Draw(trim)
hem_line = spts(HEM)
td.line(hem_line, fill=GOLD + (255,), width=int(2.2 * SS), joint='curve')
td.line([(x, y + 0.8 * SS) for x, y in hem_line], fill=GOLD_HI + (200,), width=int(0.9 * SS), joint='curve')
trim.putalpha(Image.composite(trim.getchannel('A'), Image.new('L', big, 0), mask))
cloth = Image.alpha_composite(cloth, trim)

cellpx = 15
patch = Image.new('RGBA', (cellpx * 3 * SS, cellpx * 3 * SS), (0, 0, 0, 0))
pd = ImageDraw.Draw(patch)
c = patch.width / 3.0
for iy in range(3):
    for ix in range(3):
        pd.rectangle([ix * c, iy * c, (ix + 1) * c, (iy + 1) * c],
                     fill=(CHECK_A if (ix + iy) % 2 == 0 else CHECK_B) + (255,))
pd.rectangle([0, 0, patch.width - 1, patch.height - 1], outline=GOLD + (70,), width=int(0.9 * SS))
patch.putalpha(patch.getchannel('A').point(lambda v: int(v * 0.92)))
patch = patch.rotate(-13, resample=Image.BICUBIC, expand=False)
px0, py0 = int(603 * SS), int(626 * SS)
pmask = mask.crop((px0, py0, px0 + patch.width, py0 + patch.height))
cloth.alpha_composite(Image.composite(patch, Image.new('RGBA', big, (0, 0, 0, 0)), pmask), (px0, py0))

# --- 5. line art on the outer silhouette --------------------------------
edge_m = mask.filter(ImageFilter.FIND_EDGES).point(lambda v: 255 if v > 40 else 0).filter(ImageFilter.MaxFilter(3))
line_img = Image.new('RGBA', big, LINE + (0,))
line_img.putalpha(edge_m.point(lambda v: int(v * 0.30)))
cloth = Image.alpha_composite(cloth, Image.composite(line_img, Image.new('RGBA', big, (0, 0, 0, 0)), mask))

# the drape hangs *behind* the hip: cloth first, body on top, so the silhouette clips it
out = cloth.resize((W, H), Image.LANCZOS)
out.alpha_composite(base)
out.save(D + A.out)

a0 = np.array(Image.open(D + A.base)).astype(int)
a1 = np.array(out).astype(int)
d = np.abs(a0 - a1).sum(2) > 10
pys, pxs = np.where(d)
print('wrote', D + A.out)
print('changed bbox x %d-%d y %d-%d  n=%d' % (pxs.min(), pxs.max(), pys.min(), pys.max(), d.sum()))
