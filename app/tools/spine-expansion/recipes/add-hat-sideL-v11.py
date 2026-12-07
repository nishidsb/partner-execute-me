#!/usr/bin/env python
"""v11: white beret, proportioned after the official side panel (hat width ~= head width,
brim resting just above the ear, crown breaking a little above the hair silhouette).

* crown pixels: inspect/parts/crf_skn_002_0001_01/075_hair_acc.png (game art, no buckle)
* the black ribbon already in the composite is preserved by cutting a hole in the hat,
  so the ribbon reads as crossing over the brim (as in the official side panel).

Input : p1b-part-rebuild/side-L-standing-v3.png
Output: p1b-part-rebuild/side-L-standing-v11.png
"""
from PIL import Image, ImageDraw, ImageFilter
import numpy as np

D = 'derived/casual-multiview-sitstand/p1b-part-rebuild/'
char = Image.open(D + 'side-L-standing-v3.png').convert('RGBA')

# ---- 1. crown -> warm white
hat = Image.open('inspect/parts/crf_skn_002_0001_01/075_hair_acc.png').convert('RGBA')
hat = hat.crop(hat.split()[-1].getbbox())
a = np.array(hat).astype(np.float32)
R, G, B = a[:, :, 0], a[:, :, 1], a[:, :, 2]
L = 0.299 * R + 0.587 * G + 0.114 * B
op = a[:, :, 3] > 60
paint = op & (L > 65) & ~((R - B > 78) & (R > 150))
base = np.array([252.0, 250.0, 244.0], np.float32)
shade = np.clip(L / 220.0, 0.50, 1.03)[..., None]
newc = base[None, None, :] * shade
for c in range(3):
    a[:, :, c] = np.where(paint, newc[:, :, c], a[:, :, c])
hat = Image.fromarray(np.clip(a, 0, 255).astype(np.uint8))

# ---- 2. scale / tilt / place over the crown
W = 182
hat = hat.resize((W, int(hat.height * W / hat.width)), Image.LANCZOS)
hat = hat.rotate(-7, resample=Image.BICUBIC, expand=True)
PX, PY = 380, 36
layer = Image.new('RGBA', char.size, (0, 0, 0, 0))
layer.alpha_composite(hat, (PX, PY))

# ---- 3. keep the face / bangs clear (hat starts behind the fringe)
keep = Image.new('L', char.size, 0)
d = ImageDraw.Draw(keep)
d.polygon([(428, 0), (660, 0), (660, 230), (498, 226), (432, 132)], fill=255)
keep = keep.filter(ImageFilter.GaussianBlur(3))

# ---- 4. hole for the real black ribbon so it reads on top of the brim
ca = np.array(char)
dark = (ca[:, :, :3].max(axis=2) < 120) & (ca[:, :, 3] > 180)
rib_lim = Image.new('L', char.size, 0)
ImageDraw.Draw(rib_lim).polygon([(448, 40), (486, 34), (516, 176), (500, 190), (470, 176), (440, 80)], fill=255)
hole = Image.fromarray((dark * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(5))
hole = Image.fromarray(np.minimum(np.array(hole), np.array(rib_lim))).filter(ImageFilter.GaussianBlur(2))

h = np.array(layer).astype(np.float32)
h[:, :, 3] = h[:, :, 3] * (np.array(keep).astype(np.float32) / 255.0) * (1 - np.array(hole).astype(np.float32) / 255.0)
layer = Image.fromarray(h.astype(np.uint8))

out = Image.new('RGBA', char.size, (0, 0, 0, 0))
out.alpha_composite(char)
out.alpha_composite(layer)
out.save(D + 'side-L-standing-v11.png')
print('ok', hat.size, (PX, PY))
