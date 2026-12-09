#!/usr/bin/env python
"""Draw the side-view white beret, v2 of the drawn approach.

Fixes vs v1: Chaikin-smoothed silhouette (no octagon edges), crisp cel shading instead of
blurred fog, tighter ribbon hole (no bite out of the crown), flower seated on the brim edge,
and a contact shadow where the hat meets the hair.
"""
import argparse, numpy as np
from PIL import Image, ImageDraw, ImageFilter

D = 'derived/casual-multiview-sitstand/p1b-part-rebuild/'
ap = argparse.ArgumentParser()
ap.add_argument('--x', type=int, default=398)
ap.add_argument('--y', type=int, default=22)
ap.add_argument('--w', type=int, default=206)
ap.add_argument('--rot', type=float, default=-6)
ap.add_argument('--out', default='side-L-standing-v15.png')
A = ap.parse_args()

hi, base, shade, deep, line = (253, 251, 246), (241, 237, 228), (215, 208, 195), (183, 173, 158), (104, 84, 70)

def chaikin(pts, it=3):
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

def shade_pass(poly_pts, color, blur):
    layer = Image.new('L', hat.size, 0)
    ImageDraw.Draw(layer).polygon(poly_pts, fill=255)
    layer = layer.filter(ImageFilter.GaussianBlur(blur * M))
    layer = Image.fromarray((np.array(layer) * (np.array(m) / 255.0)).astype(np.uint8))
    hat.paste(Image.new('RGBA', hat.size, color + (255,)), (0, 0), layer)

# shaded lower band (crisp cel step, only inside the silhouette)
shade_pass([(0, 300 * M), (0, 172 * M), (120 * M, 190 * M), (240 * M, 196 * M), (300 * M, 168 * M),
            (300 * M, 300 * M)], shade, 2.2)
# deeper tone hugging the brim
shade_pass([(0, 300 * M), (0, 206 * M), (140 * M, 214 * M), (250 * M, 196 * M), (300 * M, 186 * M),
            (300 * M, 300 * M)], deep, 1.6)

# top-left highlight
hl = Image.new('L', hat.size, 0)
ImageDraw.Draw(hl).ellipse((36 * M, 26 * M, 168 * M, 140 * M), fill=150)
hl = hl.filter(ImageFilter.GaussianBlur(10 * M))
hl = Image.fromarray((np.array(hl) * (np.array(m) / 255.0)).astype(np.uint8))
hat.paste(Image.new('RGBA', hat.size, hi + (255,)), (0, 0), hl)

# outline, strictly following the silhouette
d = ImageDraw.Draw(m)
inner = m.filter(ImageFilter.MinFilter(5 * M - 1)) if M > 1 else m
edge = Image.fromarray(np.clip(np.array(m) - np.array(inner) + 0, 0, 255).astype(np.uint8))
hat.paste(Image.new('RGBA', hat.size, line + (255,)), (0, 0), edge)

hat = hat.resize((W0, H0), Image.LANCZOS).crop(hat.resize((W0, H0), Image.LANCZOS).split()[-1].getbbox())
s = A.w / hat.width
hat = hat.resize((A.w, max(1, int(hat.height * s))), Image.LANCZOS)
if A.rot:
    hat = hat.rotate(A.rot, resample=Image.BICUBIC, expand=True)

char = Image.open(D + 'side-L-standing-v3.png').convert('RGBA')
layer = Image.new('RGBA', char.size, (0, 0, 0, 0))
layer.alpha_composite(hat, (A.x, A.y))

fl = Image.open('inspect/parts/crf_skn_002_0001_01/005_hair_acc.png').convert('RGBA')
fl = fl.crop(fl.split()[-1].getbbox())
fw = int(A.w * 0.17)
fl = fl.resize((fw, int(fw * fl.height / fl.width)), Image.LANCZOS).rotate(-12, expand=True, resample=Image.BICUBIC)
layer.alpha_composite(fl, (A.x + int(A.w * 0.13), A.y + int(A.w * 0.40)))

# ribbon hole: band only, no bite out of the crown
ca = np.array(char)
_rb = None
dark = (ca[:, :, :3].max(axis=2) < 122) & (ca[:, :, 3] > 180)
lim = Image.new('L', char.size, 0)
ImageDraw.Draw(lim).polygon([(452, 56), (492, 46), (516, 176), (498, 190), (470, 176), (446, 84)], fill=255)
hole = Image.fromarray((dark * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(3))
hole = Image.fromarray(np.minimum(np.array(hole), np.array(lim))).filter(ImageFilter.GaussianBlur(1.2))
h3 = np.array(layer).astype(np.float32)
h3[:, :, 3] *= (1 - np.array(hole).astype(np.float32) / 255.0)
layer = Image.fromarray(h3.astype(np.uint8))

# contact shadow on the hair under the brim
c2 = ca.astype(np.float32)
shm = Image.new('L', char.size, 0)
ImageDraw.Draw(shm).polygon([(A.x + 40, A.y + int(A.w * 0.62)), (A.x + int(A.w * 0.8), A.y + int(A.w * 0.62)),
                             (A.x + int(A.w * 0.8), A.y + int(A.w * 0.82)), (A.x + 40, A.y + int(A.w * 0.85))], fill=110)
shm = shm.filter(ImageFilter.GaussianBlur(5))
k = (np.array(shm).astype(np.float32) / 255.0) * (ca[:, :, 3] > 200)
c2[:, :, :3] *= (1 - k[..., None] * 0.22)
out = Image.new('RGBA', char.size, (0, 0, 0, 0))
out.alpha_composite(Image.fromarray(np.clip(c2, 0, 255).astype(np.uint8)))
out.alpha_composite(layer)

# the knot and the rabbit ears are tied OVER the hat - bring the real ones back on top
band = Image.new('L', char.size, 0)
ImageDraw.Draw(band).polygon([(448, 52), (492, 44), (520, 184), (500, 198), (468, 184), (440, 80)], fill=255)
knot = Image.new('L', char.size, 0)
ImageDraw.Draw(knot).polygon([(408, 0), (500, 0), (506, 66), (410, 62)], fill=255)
ribmask = Image.fromarray((dark * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(3))
ribmask = Image.fromarray(np.maximum(np.minimum(np.array(ribmask), np.array(band)), np.array(knot)))
ribmask = ribmask.filter(ImageFilter.GaussianBlur(1.0))
rib = Image.new('RGBA', char.size, (0, 0, 0, 0))
rib.paste(char, (0, 0), ribmask)
out = Image.alpha_composite(out, rib)

out.save(D + A.out)
print('saved', A.out, hat.size, (A.x, A.y))
