#!/usr/bin/env python
"""White beret drawn as a tilted disc (cel-shaded bands offset from the silhouette),
matching the official turnaround: the cap sits ON the crown, its lower edge runs from the
hairline back over the occiput, and a thick rolled rim shows along the rear/lower edge.

  python recipes/draw-hat-wrap3.py --out side-L-standing-v24.png
"""
import argparse
import numpy as np
from PIL import Image, ImageDraw, ImageFilter

D = 'derived/casual-multiview-sitstand/p1b-part-rebuild/'
ap = argparse.ArgumentParser()
ap.add_argument('--out', default='side-L-standing-v24.png')
ap.add_argument('--base', default='side-L-standing-v3.png')
ap.add_argument('--dx', type=int, default=0)
ap.add_argument('--dy', type=int, default=0)
ap.add_argument('--dw', type=float, default=1.0)
A = ap.parse_args()

HI, BASE, SHADE, DEEP, LINE = (255, 253, 250), (238, 234, 225), (214, 206, 192), (172, 160, 143), (100, 82, 68)
SS = 4
AX, AY = 486.0, 106.0

def clean_edges(img, thr=210):
    """keep only the largest opaque blob: atlas crops drag neighbouring pixels along"""
    from collections import deque
    a = np.array(img)
    a[a[:, :, 3] < thr] = (0, 0, 0, 0)
    solid = a[:, :, 3] > thr
    h, w = solid.shape
    seen = np.zeros_like(solid, bool)
    best = []
    for sy in range(h):
        for sx in range(w):
            if solid[sy, sx] and not seen[sy, sx]:
                q = deque([(sy, sx)]); seen[sy, sx] = True; comp = []
                while q:
                    y, x = q.popleft(); comp.append((y, x))
                    for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                        ny, nx = y + dy, x + dx
                        if 0 <= ny < h and 0 <= nx < w and solid[ny, nx] and not seen[ny, nx]:
                            seen[ny, nx] = True; q.append((ny, nx))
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


def P(pts, dy_extra=0.0, k=1.0):
    out = []
    for x, y in pts:
        nx = AX + (x - AX) * A.dw * k + A.dx
        ny = AY + (y - AY) * A.dw * k + A.dy + dy_extra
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


crown = [
    (426, 116),
    (416, 109),
    (411, 97),
    (411, 85),
    (416, 75),
    (426, 66),
    (441, 54),
    (452, 45),
    (476, 41),
    (500, 42),
    (520, 48),
    (535, 58),
    (551, 73),
    (557, 92),
    (558, 116),
    (551, 142),
    (536, 156),
    (508, 158),
    (478, 146),
    (452, 129),
    (430, 117),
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
    """paint color through mask (mask is an L image)"""
    m = mask
    if alpha < 255:
        m = Image.fromarray((np.array(m).astype(np.uint16) * alpha // 255).astype(np.uint8))
    img.paste(Image.new('RGBA', img.size, color + (255,)), (0, 0), m)


# base fill
put(canvas, BASE, M)

# ---- crown highlight: silhouette eroded and nudged up-left, so a soft band of light sits
#      on the upper face of the tilted disc
hi_m = erode(M, 20 * SS).filter(ImageFilter.GaussianBlur(7 * SS))
hi_m = Image.fromarray(np.roll(np.array(hi_m), -int(9 * SS), axis=0))
put(canvas, HI, Image.fromarray(np.minimum(np.array(hi_m), np.array(M))))

# ---- shadow along the lower / rear edge: ring = M minus eroded M, kept below the crown midline
ring = Image.fromarray(np.clip(np.array(M).astype(np.int16) - np.array(erode(M, 12 * SS)), 0, 255).astype(np.uint8))
yy, xx = np.mgrid[0:canvas.size[1], 0:canvas.size[0]]
below = np.clip(((yy / SS) - (AY - 26)) / 46.0, 0, 1)
ring_low = Image.fromarray((np.array(ring) * (0.35 + 0.65 * below)).astype(np.uint8)).filter(ImageFilter.GaussianBlur(2.5 * SS))
put(canvas, SHADE, ring_low, 235)

# ---- deep line right at the bottom edge (the roll of the brim)
ring2 = Image.fromarray(np.clip(np.array(M).astype(np.int16) - np.array(erode(M, 4 * SS)), 0, 255).astype(np.uint8))
ring2 = Image.fromarray((np.array(ring2) * (0.10 + 0.55 * below)).astype(np.uint8)).filter(ImageFilter.GaussianBlur(2.0 * SS))
put(canvas, DEEP, ring2, 95)

# ---- a soft specular patch on the upper face
sp = Image.new('L', canvas.size, 0)
ImageDraw.Draw(sp).ellipse((450 * SS, 44 * SS, 556 * SS, 92 * SS), fill=255)
sp = sp.filter(ImageFilter.GaussianBlur(11 * SS))
put(canvas, HI, Image.fromarray(np.minimum(np.array(sp), np.array(M))), 190)

# ---- outline
d = ImageDraw.Draw(canvas)
d.line(poly + [poly[0]], fill=(118, 98, 82, 255), width=int(1.9 * SS), joint='curve')

edge_in = Image.fromarray(np.clip(np.array(erode(M, 5 * SS)).astype(np.int16) - np.array(erode(M, 9 * SS)), 0, 255).astype(np.uint8))
edge_in = edge_in.filter(ImageFilter.GaussianBlur(1.4 * SS))
put(canvas, DEEP, edge_in, 90)

hat = canvas.resize((W, H), Image.LANCZOS)

# ---------------- compose
layer = Image.new('RGBA', char.size, (0, 0, 0, 0))
layer.alpha_composite(hat, (0, 0))

# ribbon following the cap edge, sitting inside the silhouette
rib_pts = [(x / SS, y / SS) for x, y in P([(436, 123), (464, 139), (496, 153), (522, 159), (546, 152)])]
rib = Image.new('RGBA', char.size, (0, 0, 0, 0))
dr = ImageDraw.Draw(rib)
dr.line(rib_pts, fill=(54, 44, 36, 255), width=13, joint='curve')
dr.line(rib_pts, fill=(78, 64, 52, 255), width=5, joint='curve')
rib = rib.filter(ImageFilter.GaussianBlur(0.45))
layer = Image.alpha_composite(layer, rib)

fl = Image.open('inspect/parts/crf_skn_002_0001_01/005_hair_acc.png').convert('RGBA')
fl = fl.crop(fl.split()[-1].getbbox())
fw = 31
fl = fl.resize((fw, int(fw * fl.height / fl.width)), Image.LANCZOS).rotate(-14, expand=True, resample=Image.BICUBIC)
layer.alpha_composite(clean_edges(fl), (444, 98))

bk = Image.open('inspect/parts/crf_skn_002_0001_01/074_hair_acc.png').convert('RGBA')
bk = bk.crop(bk.split()[-1].getbbox())
bw = 24
bk = bk.resize((bw, max(1, int(bk.height * bw / bk.width))), Image.LANCZOS)
bk = bk.rotate(-14, resample=Image.BICUBIC, expand=True)
layer.alpha_composite(clean_edges(bk), (460, 128))

# soft shadow where the knot enters the crown
knot_sh = Image.new('L', char.size, 0)
ImageDraw.Draw(knot_sh).ellipse((418, 40, 492, 76), fill=130)
dark0 = (ca[:, :, :3].max(axis=2) < 128) & (ca[:, :, 3] > 180)
kk = Image.fromarray((dark0 * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(9))
kk = kk.filter(ImageFilter.GaussianBlur(6))
knot_sh = Image.fromarray((np.array(kk).astype(np.int16) * np.array(hat)[:, :, 3].astype(np.int16) // 255).astype(np.uint8))
layer = Image.new('RGBA', char.size, (0, 0, 0, 0)) if False else layer
ks = Image.new('RGBA', char.size, (150, 138, 122, 255))
layer = Image.alpha_composite(layer, Image.composite(ks, Image.new('RGBA', char.size, (0, 0, 0, 0)),
                                                       Image.fromarray((np.array(knot_sh) * 0.12).astype(np.uint8))))

# contact shadow on the hair beneath the cap edge
c2 = ca.astype(np.float32)
shm = Image.new('L', char.size, 0)
ImageDraw.Draw(shm).polygon([(398, 104), (444, 126), (486, 136), (524, 142), (546, 156),
                             (544, 182), (486, 168), (442, 150), (398, 130)], fill=110)
shm = shm.filter(ImageFilter.GaussianBlur(6))
k = (np.array(shm).astype(np.float32) / 255.0) * (ca[:, :, 3] > 200)
c2[:, :, :3] *= (1 - k[..., None] * 0.28)

out = Image.new('RGBA', char.size, (0, 0, 0, 0))
out.alpha_composite(Image.fromarray(np.clip(c2, 0, 255).astype(np.uint8)))
out.alpha_composite(layer)

# cat-ear knot pierces the crown
dark = (ca[:, :, :3].max(axis=2) < 128) & (ca[:, :, 3] > 180)
knot = Image.new('L', char.size, 0)
ImageDraw.Draw(knot).polygon([(412, 0), (492, 0), (494, 56), (412, 54)], fill=255)
km = np.minimum(np.array(Image.fromarray((dark * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(3))), np.array(knot))
kr = Image.new('RGBA', char.size, (0, 0, 0, 0))
kr.paste(char, (0, 0), Image.fromarray(km).filter(ImageFilter.GaussianBlur(0.7)))
out = Image.alpha_composite(out, kr)

out.save(D + A.out)
xs = [p[0] / SS for p in poly]
ys = [p[1] / SS for p in poly]
print('saved', A.out, 'bbox', int(min(xs)), int(min(ys)), int(max(xs)), int(max(ys)))
