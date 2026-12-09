#!/usr/bin/env python
"""Draw the hip sword properly: erase the leftover gold loops, repaint the thigh, redraw.

The canvas only carries two thin gold loops lying across the thigh. Read alone they are
broken wire, and adding a scabbard *around* them kept looking like a stick with parts glued
on, because the loops sit exactly where the scabbard has to be.

So the loops go. The thigh under them is a smooth vertical gradient, so the holes are closed
by copying from the row above. Then the sword is drawn as one object: leather scabbard with a
gold chape, a gold guard bar, a wrapped grip and a pommel, hanging back-down from the belt.

  python recipes/retouch-hip-sword.py --out side-L-standing-s2.png
"""
import argparse

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

D = 'derived/casual-multiview-sitstand/p1b-part-rebuild/'
ap = argparse.ArgumentParser()
ap.add_argument('--base', default='side-L-standing-s1.png')
ap.add_argument('--out', default='side-L-standing-s2.png')
A = ap.parse_args()

SS = 4
LEATHER = (88, 62, 46)
LEATHER_HI = (126, 92, 68)
LEATHER_LO = (50, 34, 24)
GOLD_HI = (250, 226, 162)
GOLD = (216, 175, 94)
GOLD_LO = (138, 98, 40)
LINE = (42, 26, 18)

img = Image.open(D + A.base).convert('RGBA')
W, H = img.size
a = np.array(img)

# --- 1. remove the gold loops, patch the thigh vertically ------------------
rgb = a[:, :, :3].astype(int)
r, g, b = rgb[:, :, 0], rgb[:, :, 1], rgb[:, :, 2]
box = np.zeros(a.shape[:2], bool)
box[680:762, 462:552] = True
goldish = (r > 140) & (g > 100) & (b < 175) & ((r - b) > 42) & ((g - b) > 8)
key = box & goldish & (a[:, :, 3] > 40)
key = np.array(Image.fromarray((key * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(3))) > 0
filled = a.copy()


def sample(a, key, y, x):
    """nearest surviving pixel: straight up first, then straight left"""
    for dy in range(1, 46):
        yy = y - dy
        if yy < 0:
            break
        if key[yy, x]:
            continue
        if a[yy, x, 3] > 40:
            return a[yy, x]
        break
    for dx in range(1, 46):
        xx = x - dx
        if xx < 0:
            break
        if key[y, xx]:
            continue
        if a[y, xx, 3] > 40:
            return a[y, xx]
        break
    return None


for y in np.where(key.any(1))[0]:
    for x in np.where(key[y])[0]:
        if key[y, x]:
            v = sample(a, key, y, x)
            filled[y, x] = v if v is not None else (0, 0, 0, 0)
img = Image.fromarray(filled)
big = (W * SS, H * SS)


def P(pts):
    return [(x * SS, y * SS) for x, y in pts]


def band(pts, w0, w1, color):
    """tapered band: draw segment by segment so the width can shrink"""
    m = Image.new('L', big, 0)
    d = ImageDraw.Draw(m)
    n = len(pts) - 1
    for i in range(n):
        t = i / max(n - 1, 1)
        wd = (w0 + (w1 - w0) * t) * SS
        (x0, y0), (x1, y1) = pts[i], pts[i + 1]
        d.line([(x0 * SS, y0 * SS), (x1 * SS, y1 * SS)], fill=255, width=int(wd))
        d.ellipse([x1 * SS - wd / 2, y1 * SS - wd / 2, x1 * SS + wd / 2, y1 * SS + wd / 2], fill=255)
    mask = np.array(m) > 128
    layer = Image.new('RGBA', big, color + (255,))
    layer.putalpha(Image.fromarray((mask * 255).astype(np.uint8)))
    return layer, mask


img_big = img.resize(big, Image.BICUBIC)

# --- 2. scabbard: down-back, tip tucking behind the drape -----------------
scab_pts = [(532, 734), (550, 772), (568, 816), (582, 856), (590, 880)]
scab, scab_m = band(scab_pts, 17, 11, LEATHER)
img_big = Image.alpha_composite(img_big, scab)

hi = Image.new('L', big, 0)
ImageDraw.Draw(hi).line(P([(524, 728), (542, 768), (560, 812), (574, 852), (582, 876)]), fill=255, width=int(5 * SS))
hi = hi.filter(ImageFilter.GaussianBlur(1.4 * SS))
hi = Image.fromarray(np.where(scab_m, np.array(hi), 0))
lay = Image.new('RGBA', big, LEATHER_HI + (0,))
lay.putalpha(hi.point(lambda v: int(v * 0.55)))
img_big = Image.alpha_composite(img_big, lay)

lo = Image.new('L', big, 0)
ImageDraw.Draw(lo).line(P([(542, 744), (560, 786), (578, 830), (590, 868)]), fill=255, width=int(6 * SS))
lo = lo.filter(ImageFilter.GaussianBlur(1.8 * SS))
lo = Image.fromarray(np.where(scab_m, np.array(lo), 0))
lay = Image.new('RGBA', big, LEATHER_LO + (0,))
lay.putalpha(lo.point(lambda v: int(v * 0.7)))
img_big = Image.alpha_composite(img_big, lay)

# --- 3. chape -------------------------------------------------------------
chape = Image.new('RGBA', big, (0, 0, 0, 0))
cd = ImageDraw.Draw(chape)
cd.line(P([(580, 856), (590, 882)]), fill=GOLD + (255,), width=int(13 * SS))
cd.line(P([(581, 858), (588, 876)]), fill=GOLD_HI + (225,), width=int(4.5 * SS))
img_big = Image.alpha_composite(img_big, chape)

# --- 4. guard bar, grip, pommel ------------------------------------------
sword = Image.new('RGBA', big, (0, 0, 0, 0))
sd = ImageDraw.Draw(sword)
sd.line(P([(518, 750), (546, 720)]), fill=GOLD + (255,), width=int(11 * SS))
sd.line(P([(519, 748), (544, 721)]), fill=GOLD_HI + (235,), width=int(3.6 * SS))
sd.line(P([(517, 752), (545, 723)]), fill=GOLD_LO + (200,), width=int(2.4 * SS))
sd.line(P([(536, 734), (520, 714), (508, 700)]), fill=LEATHER + (255,), width=int(11 * SS))
for t in (0.3, 0.55, 0.8):
    x0 = 536 + (508 - 536) * t
    y0 = 734 + (700 - 734) * t
    sd.ellipse([x0 * SS - 5.5 * SS, y0 * SS - 5.5 * SS, x0 * SS + 5.5 * SS, y0 * SS + 5.5 * SS],
               fill=LEATHER_HI + (255,))
sd.ellipse([(496) * SS, (688) * SS, (512) * SS, (704) * SS], fill=GOLD + (255,))
sd.ellipse([(499) * SS, (691) * SS, (508) * SS, (700) * SS], fill=GOLD_HI + (255,))
img_big = Image.alpha_composite(img_big, sword)

# --- 5. outline the new shapes -------------------------------------------
sward_m = np.array(sword.getchannel('A')) > 100
allm = Image.fromarray(((scab_m | sward_m) * 255).astype(np.uint8))
edge = allm.filter(ImageFilter.FIND_EDGES).point(lambda v: 255 if v > 40 else 0).filter(ImageFilter.MaxFilter(3))
line_img = Image.new('RGBA', big, LINE + (0,))
line_img.putalpha(edge.point(lambda v: int(v * 0.6)))
img_big = Image.alpha_composite(img_big, line_img)

out = img_big.resize((W, H), Image.BOX)  # BOX: no LANCZOS ringing halo on the dark outline
a0 = np.array(img)
a1 = np.array(out)
patch = np.zeros(a1.shape[:2], bool)
patch[678:900, 460:610] = True
a1[~patch] = a0[~patch]
Image.fromarray(a1).save(D + A.out)
print('wrote', D + A.out)
