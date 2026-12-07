#!/usr/bin/env python
"""White beret, revision 4.

Geometry re-measured off references/ryza3-official/model-turnaround.jpg (side view, head
height 110px as the unit):
    cap width  / head length = 0.845
    cap top above crown     = 0.227 head height
    cap bottom above chin   = 0.364 head height
    cap front edge behind nose tip = 0.17 head length
Earlier revisions shrank the cap to 0.74 x 0.59 because the "white" mask I measured only
covered the highlighted part of the crown, not the whole hat. That is why it kept reading as
a small skull cap instead of the loose beret.

  python recipes/draw-hat-wrap4.py --out side-L-standing-v50.png
"""
import argparse
from collections import deque

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

D = 'derived/casual-multiview-sitstand/p1b-part-rebuild/'
ap = argparse.ArgumentParser()
ap.add_argument('--out', default='side-L-standing-v50.png')
ap.add_argument('--base', default='side-L-standing-v3.png')
ap.add_argument('--dx', type=int, default=0)
ap.add_argument('--dy', type=int, default=0)
ap.add_argument('--dw', type=float, default=1.0)
A = ap.parse_args()

HI, BASE, SHADE, DEEP, LINE = (255, 253, 250), (238, 234, 225), (213, 204, 189), (170, 158, 141), (102, 84, 70)
SS = 4
AX, AY = 487.0, 102.0


def clean_edges(img, thr=210):
    """atlas crops drag neighbouring pixels along; keep only the largest opaque blob"""
    a = np.array(img)
    a[a[:, :, 3] < thr] = (0, 0, 0, 0)
    solid = a[:, :, 3] > thr
    h, w = solid.shape
    seen = np.zeros_like(solid, bool)
    best = []
    for sy in range(h):
        for sx in range(w):
            if solid[sy, sx] and not seen[sy, sx]:
                q = deque([(sy, sx)])
                seen[sy, sx] = True
                comp = []
                while q:
                    y, x = q.popleft()
                    comp.append((y, x))
                    for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                        ny, nx = y + dy, x + dx
                        if 0 <= ny < h and 0 <= nx < w and solid[ny, nx] and not seen[ny, nx]:
                            seen[ny, nx] = True
                            q.append((ny, nx))
                if len(comp) > len(best):
                    best = comp
    keep = np.zeros((h, w), bool)
    for y, x in best:
        keep[y, x] = True
    a[~keep] = (0, 0, 0, 0)
    return Image.fromarray(a)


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


# --- silhouette: front edge drops to the hairline, dome clears the crown by ~14% head
#     height, rear edge hangs just past the occiput, lower edge slopes back and down
crown = [
    (434, 110),   # front-bottom corner (on the hairline)
    (422, 105),
    (416, 95),
    (415, 83),
    (415, 71),
    (424, 60),
    (438, 49),
    (456, 40),
    (486, 36),
    (514, 38),
    (534, 46),
    (550, 58),
    (562, 74),
    (567, 95),
    (568, 128),
    (562, 143),
    (542, 156),
    (512, 159),
    (484, 147),
    (456, 126),
    (436, 111),
]
poly = P(chaikin(crown, 5))

canvas = Image.new('RGBA', (W * SS, H * SS), (0, 0, 0, 0))
M = Image.new('L', canvas.size, 0)
ImageDraw.Draw(M).polygon(poly, fill=255)


def erode(mask, px):
    """cheap large-radius erosion: downscale, min-filter, upscale"""
    f = 6
    small = mask.resize((max(1, mask.width // f), max(1, mask.height // f)), Image.BOX)
    k = max(1, int(round(px / f)))
    if k % 2 == 0:
        k += 1
    if k > 1:
        small = small.filter(ImageFilter.MinFilter(k))
    return small.resize(mask.size, Image.BICUBIC)


def put(img, color, mask, alpha=255):
    m = mask
    if alpha < 255:
        m = Image.fromarray((np.array(m).astype(np.uint16) * alpha // 255).astype(np.uint8))
    img.paste(Image.new('RGBA', img.size, color + (255,)), (0, 0), m)


yy, xx = np.mgrid[0:canvas.size[1], 0:canvas.size[0]]

put(canvas, BASE, M)

# crown light: eroded silhouette nudged up, so the upper face of the tilted disc catches light
hi_m = erode(M, 26 * SS).filter(ImageFilter.GaussianBlur(8 * SS))
hi_m = Image.fromarray(np.roll(np.array(hi_m), -int(10 * SS), axis=0))
put(canvas, HI, Image.fromarray(np.minimum(np.array(hi_m), np.array(M))))

# shadow band along the lower / rear edge
below = np.clip(((yy / SS) - (AY - 22)) / 52.0, 0, 1)
ring = Image.fromarray(np.clip(np.array(M).astype(np.int16) - np.array(erode(M, 15 * SS)), 0, 255).astype(np.uint8))
ring_low = Image.fromarray((np.array(ring) * (0.30 + 0.70 * below)).astype(np.uint8)).filter(ImageFilter.GaussianBlur(2.8 * SS))
put(canvas, SHADE, ring_low, 235)

# thin deep line hugging the very edge (fabric thickness)
ring2 = Image.fromarray(np.clip(np.array(M).astype(np.int16) - np.array(erode(M, 4 * SS)), 0, 255).astype(np.uint8))
ring2 = Image.fromarray((np.array(ring2) * (0.10 + 0.60 * below)).astype(np.uint8)).filter(ImageFilter.GaussianBlur(1.8 * SS))
put(canvas, DEEP, ring2, 100)

# soft specular on the upper face
sp = Image.new('L', canvas.size, 0)
ImageDraw.Draw(sp).ellipse((448 * SS, 38 * SS, 582 * SS, 104 * SS), fill=255)
sp = sp.filter(ImageFilter.GaussianBlur(12 * SS))
put(canvas, HI, Image.fromarray(np.minimum(np.array(sp), np.array(M))), 120)


# --- cloth creases: two very soft valleys radiating from the crown, plus one fold above
#     the rim. Drawn as blurred dark/light pairs so they read as fabric, not scratches.
def crease(points, width, dark=(186, 174, 156), light=(254, 252, 249), dalpha=115, lalpha=100):
    lay = Image.new('L', canvas.size, 0)
    ImageDraw.Draw(lay).line(P(points), fill=255, width=int(width * SS), joint='curve')
    lay = lay.filter(ImageFilter.GaussianBlur(3.2 * SS))
    mask_d = Image.fromarray((np.array(lay).astype(np.float32) * (dalpha / 255.0)).astype(np.uint8))
    put(canvas, dark, Image.fromarray(np.minimum(np.array(mask_d), np.array(M))), 255)
    off = Image.new('L', canvas.size, 0)
    ImageDraw.Draw(off).line([(x, y - int(3 * SS)) for x, y in P(points)], fill=255, width=int(width * 0.7 * SS), joint='curve')
    off = off.filter(ImageFilter.GaussianBlur(3.6 * SS))
    mask_l = Image.fromarray((np.array(off).astype(np.float32) * (lalpha / 255.0)).astype(np.uint8))
    put(canvas, light, Image.fromarray(np.minimum(np.array(mask_l), np.array(M))), 255)


crease([(450, 74), (476, 92), (500, 106)], 7, dalpha=52, lalpha=55)


# --- disc layering -------------------------------------------------------
# rim thickness: the band between the silhouette and an inner ring, only where the cap
# edge faces the viewer (lower half) -- this is what separates "cloth disc" from "sphere"
inner_ring = erode(M, 11 * SS)
band = Image.fromarray(np.clip(np.array(M).astype(np.int16) - np.array(inner_ring), 0, 255).astype(np.uint8))
band = Image.fromarray((np.array(band) * (0.05 + 0.95 * below)).astype(np.uint8)).filter(ImageFilter.GaussianBlur(1.6 * SS))
put(canvas, SHADE, band, 210)

# outline
d = ImageDraw.Draw(canvas)
d.line(poly + [poly[0]], fill=(120, 100, 84, 255), width=int(1.9 * SS), joint='curve')

# inner thickness line
edge_in = Image.fromarray(np.clip(np.array(erode(M, 5 * SS)).astype(np.int16) - np.array(erode(M, 9 * SS)), 0, 255).astype(np.uint8))
edge_in = edge_in.filter(ImageFilter.GaussianBlur(1.4 * SS))
put(canvas, DEEP, edge_in, 85)

hat = canvas.resize((W, H), Image.LANCZOS)

# ---------------------------------------------------------------- compose
layer = Image.new('RGBA', char.size, (0, 0, 0, 0))
layer.alpha_composite(hat, (0, 0))

# ribbon along the cap edge
rib_pts = [(x / SS, y / SS) for x, y in P([(418, 100), (442, 113), (474, 126), (506, 134), (536, 140), (574, 131)])]
rib = Image.new('RGBA', char.size, (0, 0, 0, 0))
dr = ImageDraw.Draw(rib)
dr.line(rib_pts, fill=(52, 42, 34, 255), width=14, joint='curve')
dr.line(rib_pts, fill=(80, 66, 54, 255), width=6, joint='curve')
rib = rib.filter(ImageFilter.GaussianBlur(0.45))
ra = np.array(rib)
hm = np.array(hat)[:, :, 3] > 140
ra[..., 3] = np.where(hm, ra[..., 3], 0).astype(np.uint8)
layer = Image.alpha_composite(layer, Image.fromarray(ra))

# white flower on the crown
fl = Image.open('inspect/parts/crf_skn_002_0001_01/005_hair_acc.png').convert('RGBA')
fl = fl.crop(fl.split()[-1].getbbox())
fw = 30
fl = fl.resize((fw, int(fw * fl.height / fl.width)), Image.LANCZOS).rotate(-14, expand=True, resample=Image.BICUBIC)
layer.alpha_composite(clean_edges(fl), (426, 82))

# two gold buckles (official has one at the front of the ribbon, one further back)
bk_src = Image.open('inspect/parts/crf_skn_002_0001_01/074_hair_acc.png').convert('RGBA')
bk_src = bk_src.crop(bk_src.split()[-1].getbbox())
for bx, by, bw, rot in ((436, 106, 21, -20), (494, 126, 16, -26)):
    bk = bk_src.resize((bw, max(1, int(bk_src.height * bw / bk_src.width))), Image.LANCZOS)
    bk = bk.rotate(rot, resample=Image.BICUBIC, expand=True)
    layer.alpha_composite(clean_edges(bk), (bx, by))

# soft shade under the band: the cloth overhang sits in the cap's own shadow
ov = Image.new('L', char.size, 0)
ImageDraw.Draw(ov).line([(x / SS, y / SS) for x, y in P([(430, 118), (458, 132), (490, 145), (520, 150), (548, 150)])],
                        fill=255, width=26, joint='curve')
ov = ov.filter(ImageFilter.GaussianBlur(5))
ov = Image.fromarray((np.array(ov).astype(np.int16) * (np.array(hat)[:, :, 3].astype(np.int16) // 255)).astype(np.uint8))
layer = Image.alpha_composite(layer, Image.composite(Image.new('RGBA', char.size, (176, 166, 150, 255)),
                                                     Image.new('RGBA', char.size, (0, 0, 0, 0)),
                                                     Image.fromarray((np.array(ov) * 0.30).astype(np.uint8))))

# shadow where the cat-ear knot enters the crown
dark0 = (ca[:, :, :3].max(axis=2) < 128) & (ca[:, :, 3] > 180)
kk = Image.fromarray((dark0 * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(9)).filter(ImageFilter.GaussianBlur(6))
knot_sh = Image.fromarray((np.array(kk).astype(np.int16) * np.array(hat)[:, :, 3].astype(np.int16) // 255).astype(np.uint8))
layer = Image.alpha_composite(
    layer,
    Image.composite(Image.new('RGBA', char.size, (150, 138, 122, 255)),
                    Image.new('RGBA', char.size, (0, 0, 0, 0)),
                    Image.fromarray((np.array(knot_sh) * 0.13).astype(np.uint8))),
)

# contact shadow on the hair under the cap edge
c2 = ca.astype(np.float32)
shm = Image.new('L', char.size, 0)
ImageDraw.Draw(shm).polygon([(404, 100), (446, 122), (490, 140), (530, 150), (556, 164),
                             (554, 192), (490, 176), (444, 152), (404, 128)], fill=115)
shm = shm.filter(ImageFilter.GaussianBlur(6.5))
k = (np.array(shm).astype(np.float32) / 255.0) * (ca[:, :, 3] > 200)
c2[:, :, :3] *= (1 - k[..., None] * 0.30)

out = Image.new('RGBA', char.size, (0, 0, 0, 0))
out.alpha_composite(Image.fromarray(np.clip(c2, 0, 255).astype(np.uint8)))
out.alpha_composite(layer)

# cat-ear knot pierces the crown
knot = Image.new('L', char.size, 0)
ImageDraw.Draw(knot).polygon([(412, 0), (492, 0), (494, 56), (412, 54)], fill=255)
km = np.minimum(np.array(Image.fromarray((dark0 * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(3))), np.array(knot))
kr = Image.new('RGBA', char.size, (0, 0, 0, 0))
kr.paste(char, (0, 0), Image.fromarray(km).filter(ImageFilter.GaussianBlur(0.7)))
out = Image.alpha_composite(out, kr)

out.save(D + A.out)
xs = [p[0] / SS for p in poly]
ys = [p[1] / SS for p in poly]
print('saved', A.out, 'bbox', int(min(xs)), int(min(ys)), int(max(xs)), int(max(ys)))
