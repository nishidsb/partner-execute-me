#!/usr/bin/env python
"""v19: same drawn beret, but the ribbon across the hat is drawn as one smooth band
(colour sampled from the existing ribbon) instead of pasted dark pixels, so no hair
fragments leak onto the crown.  The gold buckle is lifted back on top from the base art.

  python recipes/draw-hat-beret4.py --w 180 --x 414 --y 22 --rot -10 --out side-L-standing-v19.png
"""
import argparse, numpy as np
from PIL import Image, ImageDraw, ImageFilter

D = 'derived/casual-multiview-sitstand/p1b-part-rebuild/'
ap = argparse.ArgumentParser()
ap.add_argument('--x', type=int, default=414)
ap.add_argument('--y', type=int, default=22)
ap.add_argument('--w', type=int, default=180)
ap.add_argument('--rot', type=float, default=-10)
ap.add_argument('--out', default='side-L-standing-v19.png')
A = ap.parse_args()

hi, base, shade, deep, line = (253, 251, 246), (241, 237, 228), (215, 208, 195), (183, 173, 158), (98, 80, 67)

def chaikin(pts, it=4):
    for _ in range(it):
        out = []
        for i in range(len(pts)):
            p, q = pts[i], pts[(i + 1) % len(pts)]
            out.append((0.75 * p[0] + 0.25 * q[0], 0.75 * p[1] + 0.25 * q[1]))
            out.append((0.25 * p[0] + 0.75 * q[0], 0.25 * p[1] + 0.75 * q[1]))
        pts = out
    return pts

W0, H0, M = 420, 280, 4
ctrl = [(30, 200), (10, 150), (8, 104), (30, 62), (76, 30), (134, 16),
        (196, 22), (250, 46), (286, 86), (300, 136), (288, 180), (250, 208), (170, 216), (92, 212)]
poly = [(x * M, y * M) for x, y in chaikin(ctrl)]

hat = Image.new('RGBA', (W0 * M, H0 * M), (0, 0, 0, 0))
m = Image.new('L', hat.size, 0)
ImageDraw.Draw(m).polygon(poly, fill=255)
hat.paste(Image.new('RGBA', hat.size, base + (255,)), (0, 0), m)

def inside(layer):
    return Image.fromarray((np.array(layer) * (np.array(m) / 255.0)).astype(np.uint8))

def band(pts, color, blur):
    l = Image.new('L', hat.size, 0)
    ImageDraw.Draw(l).polygon(pts, fill=255)
    hat.paste(Image.new('RGBA', hat.size, color + (255,)), (0, 0), inside(l.filter(ImageFilter.GaussianBlur(blur * M))))

band([(0, 300 * M), (0, 168 * M), (120 * M, 188 * M), (240 * M, 194 * M), (300 * M, 166 * M), (300 * M, 300 * M)], shade, 2.0)
band([(0, 300 * M), (0, 204 * M), (140 * M, 212 * M), (250 * M, 194 * M), (300 * M, 184 * M), (300 * M, 300 * M)], deep, 1.4)

hl = Image.new('L', hat.size, 0)
ImageDraw.Draw(hl).ellipse((36 * M, 24 * M, 170 * M, 138 * M), fill=140)
hat.paste(Image.new('RGBA', hat.size, hi + (255,)), (0, 0), inside(hl.filter(ImageFilter.GaussianBlur(10 * M))))
ImageDraw.Draw(hat).line(poly + [poly[0]], fill=line + (255,), width=int(2.6 * M), joint='curve')

hat = hat.resize((W0, H0), Image.LANCZOS)
hat = hat.crop(hat.split()[-1].getbbox())
s = A.w / hat.width
hat = hat.resize((A.w, max(1, int(hat.height * s))), Image.LANCZOS)
if A.rot:
    hat = hat.rotate(A.rot, resample=Image.BICUBIC, expand=True)

char = Image.open(D + 'side-L-standing-v3.png').convert('RGBA')
ca = np.array(char)
layer = Image.new('RGBA', char.size, (0, 0, 0, 0))
layer.alpha_composite(hat, (A.x, A.y))

fl = Image.open('inspect/parts/crf_skn_002_0001_01/005_hair_acc.png').convert('RGBA')
fl = fl.crop(fl.split()[-1].getbbox())
fw = int(A.w * 0.16)
fl = fl.resize((fw, int(fw * fl.height / fl.width)), Image.LANCZOS).rotate(-12, expand=True, resample=Image.BICUBIC)
layer.alpha_composite(fl, (A.x + int(A.w * 0.05), A.y + int(A.w * 0.42)))

# --- smooth ribbon across the hat (colour sampled from the real one)
ribble = ca[60:190, 430:530]
dk = ribble[:, :, :3].max(axis=2) < 90
band_col = tuple(int(v) for v in ribble[dk][:, :3].mean(axis=0)) if dk.sum() > 50 else (58, 48, 40)
rib = Image.new('RGBA', char.size, (0, 0, 0, 0))
dr = ImageDraw.Draw(rib)
pts = [(452, 52), (466, 78), (480, 110), (492, 140), (500, 162)]
dr.line(pts, fill=band_col + (255,), width=14, joint='curve')
dr.line([(492, 140), (500, 162)], fill=band_col + (255,), width=11, joint='curve')
dr.ellipse((500 - 5, 162 - 5, 500 + 5, 162 + 5), fill=band_col + (255,))
dr.ellipse((452 - 7, 52 - 7, 452 + 7, 52 + 7), fill=band_col + (255,))
drc = ImageDraw.Draw(rib)
drc.line([(x - 5, y - 4) for x, y in pts], fill=(band_col[0] + 34, band_col[1] + 30, band_col[2] + 26, 110), width=4, joint='curve')
rib = rib.filter(ImageFilter.GaussianBlur(0.6))
layer = Image.alpha_composite(layer, rib)

# --- knot + ears back on top
dark = (ca[:, :, :3].max(axis=2) < 122) & (ca[:, :, 3] > 180)
knot = Image.new('L', char.size, 0)
ImageDraw.Draw(knot).polygon([(416, 0), (484, 0), (486, 58), (416, 56)], fill=255)
km = np.minimum(np.array(Image.fromarray((dark * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(3))), np.array(knot))
kim = Image.fromarray(km).filter(ImageFilter.GaussianBlur(0.8))
kr = Image.new('RGBA', char.size, (0, 0, 0, 0))
kr.paste(char, (0, 0), kim)
layer = Image.alpha_composite(layer, kr)

# --- gold buckle: the atlas' own buckle piece, seated on the ribbon
bk = Image.open('inspect/parts/crf_skn_002_0001_01/074_hair_acc.png').convert('RGBA')
bk = bk.crop(bk.split()[-1].getbbox())
bw = max(10, int(A.w * 0.155))
bk = bk.resize((bw, max(1, int(bk.height * bw / bk.width))), Image.LANCZOS)
bk = bk.rotate(-26, resample=Image.BICUBIC, expand=True)
layer.alpha_composite(bk, (458, 112))

# --- contact shadow under the brim
c2 = ca.astype(np.float32)
shm = Image.new('L', char.size, 0)
ImageDraw.Draw(shm).polygon([(A.x + 30, A.y + int(A.w * 0.58)), (A.x + int(A.w * 0.88), A.y + int(A.w * 0.58)),
                             (A.x + int(A.w * 0.88), A.y + int(A.w * 0.78)), (A.x + 30, A.y + int(A.w * 0.82))], fill=100)
shm = shm.filter(ImageFilter.GaussianBlur(5))
k = (np.array(shm).astype(np.float32) / 255.0) * (ca[:, :, 3] > 200)
c2[:, :, :3] *= (1 - k[..., None] * 0.18)

out = Image.new('RGBA', char.size, (0, 0, 0, 0))
out.alpha_composite(Image.fromarray(np.clip(c2, 0, 255).astype(np.uint8)))
out.alpha_composite(layer)
out.save(D + A.out)
print('saved', A.out, 'band colour', band_col)
