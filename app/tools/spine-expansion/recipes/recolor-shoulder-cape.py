#!/usr/bin/env python
"""Turn the solid yellow shoulder flap into the official white capelet with gold piping.

The official side view has a *white* capelet edged with a gold cord over the shoulder; this
asset was flattened into one solid yellow plate, which is why the shoulder reads as a yellow
wing. This keeps the drawn silhouette and only re-hues it: luminance is carried over from the
original so the existing fold shading survives, then a gold rim is put back on the boundary.

  python recipes/recolor-shoulder-cape.py --out side-L-standing-s1.png
"""
import argparse

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

D = 'derived/casual-multiview-sitstand/p1b-part-rebuild/'
ap = argparse.ArgumentParser()
ap.add_argument('--base', default='side-L-standing-d1.png')
ap.add_argument('--out', default='side-L-standing-s1.png')
ap.add_argument('--rim', type=float, default=2.4)
ap.add_argument('--warm', type=float, default=0.0)
A = ap.parse_args()

CREAM = np.array([242, 239, 226], float)
CREAM_SH = np.array([206, 199, 181], float)
GOLD = (218, 180, 104)
GOLD_HI = (247, 222, 163)
GOLD_LO = (150, 113, 54)

img = Image.open(D + A.base).convert('RGBA')
W, H = img.size
a = np.array(img)
rgb = a[:, :, :3].astype(float)
r, g, b = rgb[:, :, 0], rgb[:, :, 1], rgb[:, :, 2]

# --- 1. the yellow plate -------------------------------------------------
box = np.zeros(a.shape[:2], bool)
box[292:482, 392:572] = True
# soft weight instead of a hard key: keeps the dark line art crisp while every gold tone,
# including the shadowed ones, moves to cream
w = (np.clip((r - 168) / 26.0, 0, 1) * np.clip((g - 142) / 26.0, 0, 1)
     * np.clip(((r - b) - 28) / 18.0, 0, 1) * np.clip(((g - b) - 14) / 16.0, 0, 1)
     * np.clip((206 - b) / 14.0, 0, 1))
w = np.where(box & (a[:, :, 3] > 60), w, 0.0)
yellow = w > 0.02
print('yellow px', int(yellow.sum()))

# --- 2. keep the shading, swap the hue -----------------------------------
lum = (0.299 * r + 0.587 * g + 0.114 * b)
sel = w > 0.6
lo_l, hi_l = np.percentile(lum[sel], 8), np.percentile(lum[sel], 96)
u = np.clip((lum - lo_l) / max(hi_l - lo_l, 1e-3), 0, 1)

cream = np.zeros_like(rgb)
for i in range(3):
    cream[:, :, i] = CREAM_SH[i] + (CREAM[i] - CREAM_SH[i]) * u
rgb2 = rgb * (1 - w[:, :, None]) + cream * w[:, :, None]

# --- 3. the lap shadow is enough to separate cape from sleeve --------------
res_img = Image.fromarray(np.dstack([np.clip(rgb2, 0, 255).astype(np.uint8), a[:, :, 3]]), 'RGBA')
SS = 3
big = (W * SS, H * SS)
lay = Image.new('RGBA', big, (120, 100, 82, 0))
# shadow the capelet throws on the sleeve where it laps over
lay = Image.new('RGBA', big, (120, 100, 82, 0))
sh = Image.new('L', big, 0)
sd = ImageDraw.Draw(sh)
sd.line([(x * SS, y * SS) for x, y in [(550, 366), (532, 374), (508, 377), (484, 372), (464, 360)]],
        fill=130, width=int(11 * SS), joint='curve')
sh = sh.filter(ImageFilter.GaussianBlur(4 * SS))
lay.putalpha(sh)
res_img = Image.alpha_composite(res_img, lay.resize((W, H), Image.LANCZOS))
rgb2 = np.array(res_img)[:, :, :3].astype(float)
res = np.dstack([np.clip(rgb2, 0, 255).astype(np.uint8), a[:, :, 3]])

# --- 4. one soft fold across the capelet ---------------------------------
fold = Image.new('L', (W, H), 0)
d = ImageDraw.Draw(fold)
d.line([(430, 316), (478, 330), (520, 352), (546, 368)], fill=90, width=4, joint='curve')
d.line([(420, 372), (452, 384), (470, 404)], fill=60, width=3, joint='curve')
fold = fold.filter(ImageFilter.GaussianBlur(2.4))
fold = Image.fromarray(np.where(yellow, np.array(fold), 0))
lay = Image.new('RGBA', (W, H), (150, 138, 118, 0))
lay.putalpha(fold)
res = Image.alpha_composite(Image.fromarray(res, 'RGBA'), lay)

res.save(D + A.out)

d0 = np.abs(np.array(Image.open(D + A.base)).astype(int) - np.array(res).astype(int)).sum(2) > 10
pys, pxs = np.where(d0)
print('wrote', D + A.out)
print('changed bbox x %d-%d y %d-%d  n=%d' % (pxs.min(), pxs.max(), pys.min(), pys.max(), d0.sum()))
