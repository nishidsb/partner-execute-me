#!/usr/bin/env python
"""Draw the side-view white beret in the game's flat cel style.

Shape comes from the official side panel (dome over the crown, brim line running down to
the nape); colours and outline come from the game art (outline 104,84,70 / cream ramp).
Deterministic: same input -> same pixels.  The real black ribbon + rabbit ears are then
composited on top, and the small white flower ornament is taken from the game atlas.

  python recipes/draw-hat-beret.py --x 402 --y 26 --w 200 --rot -6 --out side-L-standing-v14.png
"""
import argparse, numpy as np
from PIL import Image, ImageDraw, ImageFilter

D = 'derived/casual-multiview-sitstand/p1b-part-rebuild/'
ap = argparse.ArgumentParser()
ap.add_argument('--x', type=int, default=402)
ap.add_argument('--y', type=int, default=26)
ap.add_argument('--w', type=int, default=200)
ap.add_argument('--rot', type=float, default=-5)
ap.add_argument('--out', default='side-L-standing-v14.png')
A = ap.parse_args()

W0, H0 = 400, 260
M = 3
hi = (252, 250, 244)
base = (240, 236, 227)
shade = (214, 207, 194)
deep = (186, 176, 161)
line = (104, 84, 70)

hat = Image.new('RGBA', (W0 * M, H0 * M), (0, 0, 0, 0))
d = ImageDraw.Draw(hat)

dome = [(28, 214), (8, 168), (4, 118), (22, 74), (62, 40), (118, 22),
        (180, 26), (238, 52), (272, 96), (284, 150), (262, 196), (206, 222), (108, 228)]
d.polygon([(x * M, y * M) for x, y in dome], fill=base)

# shade on the lower right of the dome
sh = Image.new('L', hat.size, 0)
ImageDraw.Draw(sh).polygon([(x * M, y * M) for x, y in
    [(60, 200), (130, 232), (210, 222), (272, 180), (286, 140), (286, 200), (210, 250), (90, 248)]], fill=255)
sh = sh.filter(ImageFilter.GaussianBlur(9 * M))
hat.paste(Image.new('RGBA', hat.size, shade + (255,)), (0, 0), sh)

# deep shade right at the brim
dp = Image.new('L', hat.size, 0)
ImageDraw.Draw(dp).polygon([(x * M, y * M) for x, y in
    [(46, 226), (120, 244), (214, 230), (268, 202), (280, 226), (200, 258), (96, 252)]], fill=255)
dp = dp.filter(ImageFilter.GaussianBlur(6 * M))
hat.paste(Image.new('RGBA', hat.size, deep + (255,)), (0, 0), dp)

# highlight crescent upper-left
hl = Image.new('L', hat.size, 0)
ImageDraw.Draw(hl).ellipse((40 * M, 34 * M, 150 * M, 150 * M), fill=170)
hl = hl.filter(ImageFilter.GaussianBlur(11 * M))
hat.paste(Image.new('RGBA', hat.size, hi + (255,)), (0, 0), hl)

# outline
d.line([(x * M, y * M) for x, y in dome] + [(28 * M, 214 * M)], fill=line + (255,), width=int(2.4 * M), joint='curve')
hat = hat.resize((W0, H0), Image.LANCZOS)
hat = hat.crop(hat.split()[-1].getbbox())

s = A.w / hat.width
hat = hat.resize((A.w, max(1, int(hat.height * s))), Image.LANCZOS)
if A.rot:
    hat = hat.rotate(A.rot, resample=Image.BICUBIC, expand=True)

char = Image.open(D + 'side-L-standing-v3.png').convert('RGBA')
layer = Image.new('RGBA', char.size, (0, 0, 0, 0))
layer.alpha_composite(hat, (A.x, A.y))

# white flower ornament from the game atlas, tucked at the hat's front edge
fl = Image.open('inspect/parts/crf_skn_002_0001_01/005_hair_acc.png').convert('RGBA')
fl = fl.crop(fl.split()[-1].getbbox())
fl = fl.resize((int(A.w * 0.20), int(A.w * 0.20 * fl.height / fl.width)), Image.LANCZOS)
fl = fl.rotate(-18, expand=True, resample=Image.BICUBIC)
layer.alpha_composite(fl, (A.x + int(A.w * 0.06), A.y + int(A.w * 0.30)))

# hole for the real ribbon
ca = np.array(char)
dark = (ca[:, :, :3].max(axis=2) < 122) & (ca[:, :, 3] > 180)
lim = Image.new('L', char.size, 0)
ImageDraw.Draw(lim).polygon([(446, 30), (486, 24), (518, 180), (500, 194), (468, 180), (438, 74)], fill=255)
hole = Image.fromarray((dark * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(5))
hole = Image.fromarray(np.minimum(np.array(hole), np.array(lim))).filter(ImageFilter.GaussianBlur(2))
h3 = np.array(layer).astype(np.float32)
h3[:, :, 3] *= (1 - np.array(hole).astype(np.float32) / 255.0)
layer = Image.fromarray(h3.astype(np.uint8))

out = Image.new('RGBA', char.size, (0, 0, 0, 0))
out.alpha_composite(char)
out.alpha_composite(layer)
out.save(D + A.out)
print('saved', A.out, hat.size, (A.x, A.y))
