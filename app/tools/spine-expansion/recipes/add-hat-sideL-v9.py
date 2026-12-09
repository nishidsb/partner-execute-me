#!/usr/bin/env python
"""v9: place the white beret on the side head by silhouette matching against the official
side panel (hat ~= head size, sitting on the crown, hair still visible at bangs and nape).

Steps: recolour the beige crown of the game's own hat piece to design white -> scale ->
rotate -> paste over the crown -> mask off the face -> put the real ribbon/ears back on top.
"""
from PIL import Image, ImageDraw, ImageFilter
import numpy as np

D = 'derived/casual-multiview-sitstand/p1b-part-rebuild/'
char = Image.open(D + 'side-L-standing-v3.png').convert('RGBA')

# ---- 1. hat piece, beige -> white (keep outline + gold buckle)
hat = Image.open('inspect/parts/crf_skn_002_0001_99/126_head.png').convert('RGBA')
hat = hat.crop(hat.split()[-1].getbbox())
a = np.array(hat).astype(np.float32)
R, G, B = a[:, :, 0], a[:, :, 1], a[:, :, 2]
L = 0.299 * R + 0.587 * G + 0.114 * B
op = a[:, :, 3] > 60
gold = (R - G > 20) & (G - B > 8) & (L > 85) & op
paint = op & ~gold & (L > 70)
base = np.array([250.0, 249.0, 245.0], np.float32)
shade = np.clip(L / 225.0, 0.45, 1.05)[..., None]
newc = base[None, None, :] * shade
for c in range(3):
    a[:, :, c] = np.where(paint, newc[:, :, c], a[:, :, c])
hat = Image.fromarray(np.clip(a, 0, 255).astype(np.uint8))
hat.save(D + 'hat-white-piece.png')

# ---- 2. scale + rotate + place
W = 214
hat = hat.resize((W, int(hat.height * W / hat.width)), Image.LANCZOS)
hat = hat.rotate(-14, resample=Image.BICUBIC, expand=True)
PX, PY = 372, 6
layer = Image.new('RGBA', char.size, (0, 0, 0, 0))
layer.alpha_composite(hat, (PX, PY))

# ---- 3. keep the face / bangs / ear clear
keep = Image.new('L', char.size, 0)
d = ImageDraw.Draw(keep)
d.polygon([(414, 0), (900, 0), (900, 320), (470, 320), (420, 150), (414, 90)], fill=255)
keep = keep.filter(ImageFilter.GaussianBlur(2))
h = np.array(layer)
h[:, :, 3] = (h[:, :, 3].astype(np.float32) * np.array(keep).astype(np.float32) / 255.0).astype(np.uint8)
layer = Image.fromarray(h)

out = Image.new('RGBA', char.size, (0, 0, 0, 0))
out.alpha_composite(char)
out.alpha_composite(layer)

# ---- 4. real ribbon / knot / ears on top
dd = np.array(char)
dark = (dd[:, :, :3].max(axis=2) < 118) & (dd[:, :, 3] > 190)
rib = Image.fromarray((dark * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(5)).filter(ImageFilter.MedianFilter(3))
lim = Image.new('L', char.size, 0)
ImageDraw.Draw(lim).polygon([(396, 0), (572, 0), (572, 220), (426, 220)], fill=255)
mask = Image.fromarray(np.minimum(np.array(rib), np.array(lim))).filter(ImageFilter.GaussianBlur(1))
ribl = Image.new('RGBA', char.size, (0, 0, 0, 0))
ribl.paste(char, (0, 0), mask)
out = Image.alpha_composite(out, ribl)

out.save(D + 'side-L-standing-v9.png')
print('hat placed at', PX, PY, hat.size)
