#!/usr/bin/env python
"""Draw the white casual hat as a crown that WRAPS the skull (official turnaround geometry).

Reference: references/ryza3-official/model-turnaround.jpg (views 2/3/4)
  - the white hat is a rounded cap sitting ON the head, covering the crown and the
    upper back of the skull; only the lower nape hair is exposed
  - a short soft brim pokes forward above the brow
  - a black ribbon with a gold buckle follows the hat's lower edge
  - the black cat-ear knot pierces through the top of the cap

Usage:
  python recipes/draw-hat-wrap.py --out side-L-standing-v21.png
"""
import argparse
import numpy as np
from PIL import Image, ImageDraw, ImageFilter

D = 'derived/casual-multiview-sitstand/p1b-part-rebuild/'
ap = argparse.ArgumentParser()
ap.add_argument('--out', default='side-L-standing-v21.png')
ap.add_argument('--base', default='side-L-standing-v3.png')
ap.add_argument('--dx', type=int, default=0)
ap.add_argument('--dy', type=int, default=0)
ap.add_argument('--dw', type=float, default=1.0)
A = ap.parse_args()

hi, base, shade, deep, line = (254, 252, 248), (240, 236, 227), (213, 205, 191), (176, 165, 149), (96, 78, 64)
SS = 4  # supersample

char = Image.open(D + A.base).convert('RGBA')
W, H = char.size
ca = np.array(char)


def P(pts):
    """scale control points around the head anchor (crown pivot) then supersample"""
    ax, ay = 452.0, 150.0
    out = []
    for x, y in pts:
        nx = ax + (x - ax) * A.dw + A.dx
        ny = ay + (y - ay) * A.dw + A.dy
        out.append((nx * SS, ny * SS))
    return out


def chaikin(pts, it=4):
    for _ in range(it):
        nxt = []
        n = len(pts)
        for i in range(n):
            p, q = pts[i], pts[(i + 1) % n]
            nxt.append((0.75 * p[0] + 0.25 * q[0], 0.75 * p[1] + 0.25 * q[1]))
            nxt.append((0.25 * p[0] + 0.75 * q[0], 0.25 * p[1] + 0.75 * q[1]))
        pts = nxt
    return pts


# ---------------------------------------------------------------- hat outline
# crown edge runs from the front temporal point, over the skull, down the nape
crown = [
    (400, 114),   # front-lower corner: sits on the hairline, so the fringe stays whole
    (392, 96),
    (399, 77),
    (415, 61),
    (439, 46),
    (467, 36),
    (497, 38),
    (527, 50),
    (552, 70),
    (570, 98),
    (579, 130),
    (574, 160),
    (558, 182),   # back-lower corner, just above the ear
    (522, 178),
    (478, 167),
    (436, 147),
    (412, 129),
]
poly = P(chaikin(crown, 4))

canvas = Image.new('RGBA', (W * SS, H * SS), (0, 0, 0, 0))
mask = Image.new('L', canvas.size, 0)
ImageDraw.Draw(mask).polygon(poly, fill=255)
canvas.paste(Image.new('RGBA', canvas.size, base + (255,)), (0, 0), mask)

mma = np.array(mask)


def clip(layer_mask, blur):
    """restrict a soft mask to the hat silhouette"""
    lm = np.array(layer_mask.filter(ImageFilter.GaussianBlur(blur * SS)).resize(canvas.size, Image.LANCZOS)
                  if layer_mask.size != canvas.size else layer_mask.filter(ImageFilter.GaussianBlur(blur * SS)))
    return Image.fromarray(np.minimum(lm, mma))


def paint(pts, color, blur=0.8):
    l = Image.new('L', canvas.size, 0)
    ImageDraw.Draw(l).polygon(pts, fill=255)
    canvas.paste(Image.new('RGBA', canvas.size, color + (255,)), (0, 0), clip(l, blur))


# --- shading: lower band darker, so the cap reads as a dome
paint(P([(300, 400), (300, 168), (430, 186), (520, 200), (600, 208), (600, 400)]), shade, 3.0)
paint(P([(300, 400), (300, 196), (430, 206), (530, 214), (600, 220), (600, 400)]), deep, 2.2)

# --- top highlight
hl = Image.new('L', canvas.size, 0)
hx, hy = 452.0, 150.0
ImageDraw.Draw(hl).ellipse(((hx - 74) * SS, (hy - 116) * SS, (hx + 12) * SS, (hy - 62) * SS), fill=150)
canvas.paste(Image.new('RGBA', canvas.size, hi + (255,)), (0, 0), clip(hl, 9.0))

# --- a soft seam running front-to-back over the crown (panel line like the official back view)
seam = P([(404, 118), (446, 96), (492, 92), (538, 110), (566, 148)])
ImageDraw.Draw(canvas).line(seam, fill=(228, 220, 206, 70), width=int(1.5 * SS), joint='curve')

# --- brim: a short soft tongue poking forward above the brow
brim = P(chaikin([(404, 120), (386, 112), (372, 107), (369, 116), (380, 124), (400, 127)], 3))
bl = Image.new('L', canvas.size, 0)
ImageDraw.Draw(bl).polygon(brim, fill=255)
canvas.paste(Image.new('RGBA', canvas.size, (246, 243, 236, 255)), (0, 0), bl.filter(ImageFilter.GaussianBlur(0.6 * SS)))
bb = Image.new('L', canvas.size, 0)
ImageDraw.Draw(bb).polygon(brim, fill=255)
canvas.paste(Image.new('RGBA', canvas.size, (206, 197, 183, 255)), (0, 0),
             Image.fromarray((np.array(bb.filter(ImageFilter.GaussianBlur(0.4 * SS))).astype(np.int16) *
                              (np.array(bb.filter(ImageFilter.MaxFilter(9))) == 0)).astype(np.uint8)))

# --- outline only along the visible silhouette
ImageDraw.Draw(canvas).line(poly + [poly[0]], fill=line + (255,), width=int(2.4 * SS), joint='curve')

hat = canvas.resize((W, H), Image.LANCZOS)

# ------------------------------------------------------------- compose on body
layer = Image.new('RGBA', char.size, (0, 0, 0, 0))
layer.alpha_composite(hat, (0, 0))

# --- black ribbon hugging the hat's lower edge
rib_pts = P([(414, 130), (444, 148), (480, 167), (516, 176), (550, 181)])
rib_pts = [(x / SS, y / SS) for x, y in rib_pts]
band_col = (58, 48, 40)
rib = Image.new('RGBA', char.size, (0, 0, 0, 0))
dr = ImageDraw.Draw(rib)
dr.line(rib_pts, fill=band_col + (255,), width=13, joint='curve')
dr.line(rib_pts, fill=(74, 62, 51, 255), width=7, joint='curve')
rib = rib.filter(ImageFilter.GaussianBlur(0.5))
layer = Image.alpha_composite(layer, rib)

# --- white flower ornament (atlas piece) on the front of the crown
fl = Image.open('inspect/parts/crf_skn_002_0001_01/005_hair_acc.png').convert('RGBA')
fl = fl.crop(fl.split()[-1].getbbox())
fw = 40
fl = fl.resize((fw, int(fw * fl.height / fl.width)), Image.LANCZOS).rotate(-14, expand=True, resample=Image.BICUBIC)
layer.alpha_composite(fl, (416, 118))

# --- gold buckle on the ribbon
bk = Image.open('inspect/parts/crf_skn_002_0001_01/074_hair_acc.png').convert('RGBA')
bk = bk.crop(bk.split()[-1].getbbox())
bw = 26
bk = bk.resize((bw, max(1, int(bk.height * bw / bk.width))), Image.LANCZOS)
bk = bk.rotate(-18, resample=Image.BICUBIC, expand=True)
layer.alpha_composite(bk, (462, 161))

# --- contact shadow: hair right under the brim edge darkens slightly
c2 = ca.astype(np.float32)
shm = Image.new('L', char.size, 0)
ImageDraw.Draw(shm).polygon([(404, 124), (446, 152), (492, 172), (536, 184), (560, 200),
                             (556, 224), (492, 210), (440, 186), (400, 158)], fill=95)
shm = shm.filter(ImageFilter.GaussianBlur(6))
k = (np.array(shm).astype(np.float32) / 255.0) * (ca[:, :, 3] > 200)
c2[:, :, :3] *= (1 - k[..., None] * 0.20)

out = Image.new('RGBA', char.size, (0, 0, 0, 0))
out.alpha_composite(Image.fromarray(np.clip(c2, 0, 255).astype(np.uint8)))
out.alpha_composite(layer)

# --- put the cat-ear knot back on top of the crown
dark = (ca[:, :, :3].max(axis=2) < 128) & (ca[:, :, 3] > 180)
knot = Image.new('L', char.size, 0)
ImageDraw.Draw(knot).polygon([(410, 0), (492, 0), (494, 62), (410, 60)], fill=255)
km = np.minimum(np.array(Image.fromarray((dark * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(3))),
                np.array(knot))
kr = Image.new('RGBA', char.size, (0, 0, 0, 0))
kr.paste(char, (0, 0), Image.fromarray(km).filter(ImageFilter.GaussianBlur(0.7)))
out = Image.alpha_composite(out, kr)

out.save(D + A.out)
print('saved', A.out)
