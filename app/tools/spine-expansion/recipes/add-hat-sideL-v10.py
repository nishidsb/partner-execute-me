#!/usr/bin/env python
"""v10: the white beret, seated correctly.

Fixes vs v9:
  * gold detection narrowed (beige cloth was being mistaken for the gold buckle, so the
    crown never turned white);
  * hat is clipped along the black ribbon line, so it covers the crown hair but stops at
    the ribbon - the real knot / rabbit ears / bangs stay untouched (no re-pasted hair).

Pixels: inspect/parts/crf_skn_002_0001_99/126_head.png
Input : p1b-part-rebuild/side-L-standing-v3.png
Output: p1b-part-rebuild/side-L-standing-v10.png
"""
from PIL import Image, ImageDraw, ImageFilter
import numpy as np

D = 'derived/casual-multiview-sitstand/p1b-part-rebuild/'
char = Image.open(D + 'side-L-standing-v3.png').convert('RGBA')

# ---- 1. recolour beige crown -> design white (keep outline + buckle)
hat = Image.open('inspect/parts/crf_skn_002_0001_99/126_head.png').convert('RGBA')
hat = hat.crop(hat.split()[-1].getbbox())
a = np.array(hat).astype(np.float32)
R, G, B = a[:, :, 0], a[:, :, 1], a[:, :, 2]
L = 0.299 * R + 0.587 * G + 0.114 * B
op = a[:, :, 3] > 60
gold = (R - B > 78) & (R > 150) & op                  # only the strongly warm metal
paint = op & ~gold & (L > 70)
base = np.array([250.0, 249.0, 245.0], np.float32)
shade = np.clip(L / 228.0, 0.52, 1.04)[..., None]
newc = base[None, None, :] * shade
for c in range(3):
    a[:, :, c] = np.where(paint, newc[:, :, c], a[:, :, c])
hat = Image.fromarray(np.clip(a, 0, 255).astype(np.uint8))
hat.save(D + 'hat-white-piece.png')

# ---- 2. scale / rotate / place
W = 206
hat = hat.resize((W, int(hat.height * W / hat.width)), Image.LANCZOS)
hat = hat.rotate(-12, resample=Image.BICUBIC, expand=True)
PX, PY = 400, 22
layer = Image.new('RGBA', char.size, (0, 0, 0, 0))
layer.alpha_composite(hat, (PX, PY))

# ---- 3. clip: stop at the ribbon line, keep the knot and the bangs free
keep = Image.new('L', char.size, 0)
d = ImageDraw.Draw(keep)
d.polygon([(430, 20), (640, 20), (640, 214), (534, 214), (462, 66)], fill=255)
d.ellipse((418, 0, 496, 74), fill=0)          # knot + ears stay in front
keep = keep.filter(ImageFilter.GaussianBlur(2))
h = np.array(layer)
h[:, :, 3] = (h[:, :, 3].astype(np.float32) * np.array(keep).astype(np.float32) / 255.0).astype(np.uint8)
layer = Image.fromarray(h)

out = Image.new('RGBA', char.size, (0, 0, 0, 0))
out.alpha_composite(char)
out.alpha_composite(layer)
out.save(D + 'side-L-standing-v10.png')
print('ok', hat.size, (PX, PY))
