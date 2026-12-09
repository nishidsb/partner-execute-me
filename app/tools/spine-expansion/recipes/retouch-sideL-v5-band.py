#!/usr/bin/env python
"""v5: repaint ONLY the dark headband strip to the white band of the original design.
Keeps the black knot and the black ribbon ears untouched. Mask = dark pixels inside a
narrow corridor around the band, opened with MinFilter to drop 1-2px hair outlines.
Input : p1b-part-rebuild/side-L-standing-v3.png -> side-L-standing-v5.png
"""
from PIL import Image, ImageDraw, ImageFilter
import numpy as np

D = 'derived/casual-multiview-sitstand/p1b-part-rebuild/'
im = Image.open(D + 'side-L-standing-v3.png').convert('RGBA')
a = np.array(im)
rgb = a[:, :, :3].astype(np.int16)
dark = (rgb.max(axis=2) < 125) & (a[:, :, 3] > 200)

corridor = Image.new('L', im.size, 0)
ImageDraw.Draw(corridor).polygon(
    [(436, 66), (470, 56), (502, 168), (496, 198), (466, 192), (440, 112)], fill=255)
corridor = corridor.filter(ImageFilter.GaussianBlur(2))

m = Image.fromarray((dark * 255).astype(np.uint8))
m = m.filter(ImageFilter.MinFilter(3)).filter(ImageFilter.MaxFilter(3))   # drop thin outlines
m = Image.fromarray(np.minimum(np.array(m), np.array(corridor)).astype(np.uint8))
mask = np.array(m).astype(np.float32) / 255.0

lum = (a[:, :, 0] * 0.3 + a[:, :, 1] * 0.59 + a[:, :, 2] * 0.11) / 255.0
lum_n = np.clip((lum - 0.12) / 0.35, 0, 1)          # normalise the band's own shading
white = np.stack([214 + lum_n * 40, 210 + lum_n * 40, 198 + lum_n * 42], axis=2)
f = a[:, :, :3].astype(np.float32)
for c in range(3):
    f[:, :, c] = f[:, :, c] * (1 - mask) + white[:, :, c] * mask
out = Image.fromarray(np.clip(f, 0, 255).astype(np.uint8))
out.putalpha(Image.fromarray(a[:, :, 3]))
out.save(D + 'side-L-standing-v5.png')
print('masked px', int(mask.sum()))
