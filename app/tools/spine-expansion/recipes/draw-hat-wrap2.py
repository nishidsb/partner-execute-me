#!/usr/bin/env python
"""Wrap-style white beret, shaded as an ellipsoid so the cap reads as a rounded crown
sitting ON the skull instead of a flat plate stuck behind it.

Geometry is taken from references/ryza3-official/model-turnaround.jpg (side + back views):
  hat diameter ~= head length, centre ~1/3 head-height above the eye line,
  front edge drops vertically to the hairline, rear edge follows the occiput.

  python recipes/draw-hat-wrap2.py --out side-L-standing-v23.png
"""
import argparse
import numpy as np
from PIL import Image, ImageDraw, ImageFilter

D = 'derived/casual-multiview-sitstand/p1b-part-rebuild/'
ap = argparse.ArgumentParser()
ap.add_argument('--out', default='side-L-standing-v23.png')
ap.add_argument('--base', default='side-L-standing-v3.png')
ap.add_argument('--dx', type=int, default=0)
ap.add_argument('--dy', type=int, default=0)
ap.add_argument('--dw', type=float, default=1.0)
A = ap.parse_args()

HI, BASE, SHADE, DEEP, LINE = (254, 252, 248), (238, 234, 225), (211, 203, 189), (176, 165, 149), (99, 81, 67)
SS = 4
AX, AY = 486.0, 108.0   # pivot for scaling

char = Image.open(D + A.base).convert('RGBA')
W, H = char.size
ca = np.array(char)


def P(pts):
    out = []
    for x, y in pts:
        nx = AX + (x - AX) * A.dw + A.dx
        ny = AY + (y - AY) * A.dw + A.dy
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


# --- silhouette: front edge nearly vertical on the hairline, dome over the crown,
#     rear edge wrapping down the occiput
crown = [
    (404, 124),   # front-bottom, on the hairline
    (399, 108),
    (399, 90),
    (406, 72),
    (420, 56),
    (439, 43),
    (463, 34),
    (491, 33),
    (518, 40),
    (543, 54),
    (562, 73),
    (574, 97),
    (578, 124),
    (572, 150),
    (558, 172),   # rear-bottom, above the ear
    (526, 178),
    (486, 172),
    (446, 156),
    (416, 138),
]
poly = P(chaikin(crown, 4))

xs = [p[0] for p in poly]
ys = [p[1] for p in poly]
bx0, bx1, by0, by1 = min(xs), max(xs), min(ys), max(ys)
cx, cy = (bx0 + bx1) / 2, (by0 + by1) / 2
ra, rb = (bx1 - bx0) / 2, (by1 - by0) / 2

canvas = Image.new('RGBA', (W * SS, H * SS), (0, 0, 0, 0))
mask = Image.new('L', canvas.size, 0)
ImageDraw.Draw(mask).polygon(poly, fill=255)
mnp = np.array(mask).astype(np.float32) / 255.0

# ---------------- ellipsoid shading
yy, xx = np.mgrid[0:H * SS, 0:W * SS].astype(np.float32)
nx = (xx - cx) / ra
ny = (yy - cy) / rb
nz = np.sqrt(np.clip(1.0 - nx ** 2 - ny ** 2, 0, 1))
# light from upper-left-front
L = np.array([-0.42, -0.62, 0.66])
L = L / np.linalg.norm(L)
diff = np.clip(nx * L[0] + ny * L[1] + nz * L[2], 0, 1) ** 0.75

# two-tone ramp with a soft terminator (cel look): mostly base, crisp shadow side
t = np.clip((diff - 0.30) / 0.42, 0, 1)          # shadow ramp
hi_t = np.clip((diff - 0.86) / 0.14, 0, 1)       # specular-ish highlight

col = np.zeros((H * SS, W * SS, 3), np.float32)
for i in range(3):
    col[..., i] = SHADE[i] + (BASE[i] - SHADE[i]) * t
for i in range(3):
    col[..., i] = col[..., i] + (HI[i] - BASE[i]) * hi_t

# rim darkening near the silhouette so the edge turns away from the light
rim = np.clip((np.sqrt(np.clip(nx ** 2 + ny ** 2, 0, 4)) - 0.78) / 0.30, 0, 1)
col *= (1 - 0.16 * rim[..., None])
# darkest along the lower rear where the cap meets the hair
low = np.clip((yy / SS - 150) / 40.0, 0, 1) * np.clip((xx / SS - 420) / 60.0, 0, 1)
col *= (1 - 0.13 * low[..., None])

rgb = np.clip(col, 0, 255).astype(np.uint8)
hat_arr = np.dstack([rgb, (mnp * 255).astype(np.uint8)])
hat = Image.fromarray(hat_arr, 'RGBA')

d = ImageDraw.Draw(hat)
# crown outline, thin, warm dark
d.line(poly + [poly[0]], fill=LINE + (255,), width=int(2.2 * SS), joint='curve')
# a lighter inner line = the turned edge of the fabric
inner = [(x + (cx - x) * 0.045, y + (cy - y) * 0.045) for x, y in poly]
d.line(inner + [inner[0]], fill=(250, 247, 240, 90), width=int(1.2 * SS), joint='curve')

# ---------------- brim: a short tongue along the hairline
brim = P(chaikin([(410, 130), (392, 122), (378, 116), (376, 126), (388, 136), (406, 138)], 3))
bl = Image.new('L', hat.size, 0)
ImageDraw.Draw(bl).polygon(brim, fill=255)
hat.paste(Image.new('RGBA', hat.size, (244, 240, 233, 255)), (0, 0), bl.filter(ImageFilter.GaussianBlur(0.5 * SS)))
ImageDraw.Draw(hat).line(brim + [brim[0]], fill=LINE + (245,), width=int(1.8 * SS), joint='curve')

hat = hat.resize((W, H), Image.LANCZOS)

# ---------------- compose
layer = Image.new('RGBA', char.size, (0, 0, 0, 0))
layer.alpha_composite(hat, (0, 0))

# ribbon hugging the lower edge
rib_pts = [(x / SS, y / SS) for x, y in P([(416, 140), (446, 158), (482, 174), (516, 179), (550, 176)])]
rib = Image.new('RGBA', char.size, (0, 0, 0, 0))
dr = ImageDraw.Draw(rib)
dr.line(rib_pts, fill=(56, 46, 38, 255), width=13, joint='curve')
dr.line(rib_pts, fill=(78, 65, 53, 255), width=6, joint='curve')
layer = Image.alpha_composite(layer, rib.filter(ImageFilter.GaussianBlur(0.5)))

fl = Image.open('inspect/parts/crf_skn_002_0001_01/005_hair_acc.png').convert('RGBA')
fl = fl.crop(fl.split()[-1].getbbox())
fw = 40
fl = fl.resize((fw, int(fw * fl.height / fl.width)), Image.LANCZOS).rotate(-14, expand=True, resample=Image.BICUBIC)
layer.alpha_composite(fl, (414, 126))

bk = Image.open('inspect/parts/crf_skn_002_0001_01/074_hair_acc.png').convert('RGBA')
bk = bk.crop(bk.split()[-1].getbbox())
bw = 25
bk = bk.resize((bw, max(1, int(bk.height * bw / bk.width))), Image.LANCZOS)
bk = bk.rotate(-16, resample=Image.BICUBIC, expand=True)
layer.alpha_composite(bk, (462, 157))

# contact shadow on the hair under the cap edge
c2 = ca.astype(np.float32)
shm = Image.new('L', char.size, 0)
ImageDraw.Draw(shm).polygon([(404, 132), (448, 160), (492, 176), (534, 184), (556, 196),
                             (552, 222), (496, 210), (444, 190), (404, 166)], fill=100)
shm = shm.filter(ImageFilter.GaussianBlur(6))
k = (np.array(shm).astype(np.float32) / 255.0) * (ca[:, :, 3] > 200)
c2[:, :, :3] *= (1 - k[..., None] * 0.22)

out = Image.new('RGBA', char.size, (0, 0, 0, 0))
out.alpha_composite(Image.fromarray(np.clip(c2, 0, 255).astype(np.uint8)))
out.alpha_composite(layer)

# cat-ear knot pierces the crown: keep it on top
dark = (ca[:, :, :3].max(axis=2) < 128) & (ca[:, :, 3] > 180)
knot = Image.new('L', char.size, 0)
ImageDraw.Draw(knot).polygon([(412, 0), (492, 0), (494, 58), (412, 56)], fill=255)
km = np.minimum(np.array(Image.fromarray((dark * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(3))), np.array(knot))
kr = Image.new('RGBA', char.size, (0, 0, 0, 0))
kr.paste(char, (0, 0), Image.fromarray(km).filter(ImageFilter.GaussianBlur(0.7)))
out = Image.alpha_composite(out, kr)

out.save(D + A.out)
print('saved', A.out, 'hat bbox', int(bx0 / SS), int(by0 / SS), int(bx1 / SS), int(by1 / SS))
