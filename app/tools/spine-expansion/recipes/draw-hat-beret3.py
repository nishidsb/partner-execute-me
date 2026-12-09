#!/usr/bin/env python
"""Draw the side-view white beret, v3.

Clean outline stroked at 4x (no edge-extraction artefacts), knot re-pasted on top of the hat,
band continued only below the brim, contact shadow kept inside the silhouette.
"""
import argparse, numpy as np
from PIL import Image, ImageDraw, ImageFilter

D = 'derived/casual-multiview-sitstand/p1b-part-rebuild/'
ap = argparse.ArgumentParser()
ap.add_argument('--x', type=int, default=416)
ap.add_argument('--y', type=int, default=24)
ap.add_argument('--w', type=int, default=176)
ap.add_argument('--rot', type=float, default=-6)
ap.add_argument('--out', default='side-L-standing-v16.png')
A = ap.parse_args()

hi, base, shade, deep, line = (253, 251, 246), (241, 237, 228), (215, 208, 195), (183, 173, 158), (98, 80, 67)

def chaikin(pts, it=4):
    for _ in range(it):
        out = []
        for i in range(len(pts)):
            p, q = pts[i], pts[(i + 1) % len(pts)]
            out.append((0.75 * p[0] + 0.25 * q[0], 0.75 * p[1] + 0.25 * q[1]))
            out.append((0.25 * p[0] + 0.75 * q[0], 0.25 * p[1] + 0.75 * q[1]))
        return_pts = None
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
hat.save(D + 'hat-drawn-piece.png')
s = A.w / hat.width
hat = hat.resize((A.w, max(1, int(hat.height * s))), Image.LANCZOS)
if A.rot:
    hat = hat.rotate(A.rot, resample=Image.BICUBIC, expand=True)

char = Image.open(D + 'side-L-standing-v3.png').convert('RGBA')
ca = np.array(char)
layer = Image.new('RGBA', char.size, (0, 0, 0, 0))
layer.alpha_composite(hat, (A.x, A.y))

# flower ornament on the brim
fl = Image.open('inspect/parts/crf_skn_002_0001_01/005_hair_acc.png').convert('RGBA')
fl = fl.crop(fl.split()[-1].getbbox())
fw = int(A.w * 0.16)
fl = fl.resize((fw, int(fw * fl.height / fl.width)), Image.LANCZOS).rotate(-12, expand=True, resample=Image.BICUBIC)
layer.alpha_composite(fl, (A.x + int(A.w * 0.05), A.y + int(A.w * 0.42)))

# knot + ears back on top of the hat
dark = (ca[:, :, :3].max(axis=2) < 122) & (ca[:, :, 3] > 180)
knot = Image.new('L', char.size, 0)
ImageDraw.Draw(knot).polygon([(416, 0), (484, 0), (486, 58), (416, 56)], fill=255)
km = np.maximum(np.minimum(np.array(Image.fromarray((dark * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(3))), np.array(knot)), 0)
kim = Image.fromarray(km).filter(ImageFilter.GaussianBlur(0.8))

# band: only the part below the hat's brim, so it continues instead of being buried
bandlim = Image.new('L', char.size, 0)
ImageDraw.Draw(bandlim).polygon([(442, 66), (492, 58), (522, 184), (500, 198), (470, 188), (436, 84)], fill=255)
bm = np.array(Image.fromarray((dark * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(3)))
bm = np.minimum(bm, np.array(bandlim))
bm = np.maximum(bm, km)
bim = Image.fromarray(bm).filter(ImageFilter.GaussianBlur(0.8))

rib = Image.new('RGBA', char.size, (0, 0, 0, 0))
rib.paste(char, (0, 0), bim)

# contact shadow under the brim
c2 = ca.astype(np.float32)
shm = Image.new('L', char.size, 0)
ImageDraw.Draw(shm).polygon([(A.x + 30, A.y + int(A.w * 0.60)), (A.x + int(A.w * 0.86), A.y + int(A.w * 0.60)),
                             (A.x + int(A.w * 0.86), A.y + int(A.w * 0.80)), (A.x + 30, A.y + int(A.w * 0.84))], fill=105)
shm = shm.filter(ImageFilter.GaussianBlur(5))
k = (np.array(shm).astype(np.float32) / 255.0) * (ca[:, :, 3] > 200)
c2[:, :, :3] *= (1 - k[..., None] * 0.20)

out = Image.new('RGBA', char.size, (0, 0, 0, 0))
out.alpha_composite(Image.fromarray(np.clip(c2, 0, 255).astype(np.uint8)))
out.alpha_composite(layer)
out = Image.alpha_composite(out, rib)
out.save(D + A.out)
print('saved', A.out, hat.size, (A.x, A.y))
