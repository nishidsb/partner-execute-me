#!/usr/bin/env python
"""v4: correct the headband read (white band, dark ribbon only near the ear tie) and add the
white flower cluster behind the band, both sourced from the in-game front sprite.
Input : p1b-part-rebuild/side-L-standing-v3.png + render/audit-20261118/crf_skn_002_0001_99-setup.png
Output: p1b-part-rebuild/side-L-standing-v4.png
"""
from PIL import Image, ImageDraw, ImageFilter
import numpy as np

D = 'derived/casual-multiview-sitstand/p1b-part-rebuild/'
im = Image.open(D + 'side-L-standing-v3.png').convert('RGBA')
a = np.array(im).astype(np.float32)

# --- band polygon (from grid inspection; faces left so the nape is on the right)
band = Image.new('L', im.size, 0)
ImageDraw.Draw(band).polygon(
    [(430, 52), (466, 40), (497, 132), (492, 172), (470, 176), (452, 120)], fill=255)
band = band.filter(ImageFilter.GaussianBlur(3))
bm = np.array(band).astype(np.float32) / 255.0

w, h = im.size
yy = np.arange(h)[:, None].repeat(w, axis=1).astype(np.float32)
# 0 = keep dark near the ear tie, 1 = white band lower down
t = np.clip((yy - 96.0) / 34.0, 0, 1) * bm

lum = (a[:, :, 0] * 0.30 + a[:, :, 1] * 0.59 + a[:, :, 2] * 0.11) / 255.0
whitened = np.stack([
    226 + lum * 26,
    222 + lum * 26,
    210 + lum * 28,
], axis=2)
for c in range(3):
    a[:, :, c] = a[:, :, c] * (1 - t) + whitened[:, :, c] * t
out = Image.fromarray(np.clip(a, 0, 255).astype(np.uint8))

# --- flower cluster copied from the front sprite (small, sits behind the band)
front = Image.open('render/audit-20261118/crf_skn_002_0001_99-setup.png').convert('RGBA')
flower = front.crop((322, 84, 362, 120))
flower = flower.resize((int(flower.width * 1.15), int(flower.height * 1.15)), Image.LANCZOS)
flower = flower.rotate(-8, expand=True, resample=Image.BICUBIC)
out.alpha_composite(flower, (441, 108))
out.save(D + 'side-L-standing-v4.png')
print('saved')
