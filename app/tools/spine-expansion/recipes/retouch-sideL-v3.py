#!/usr/bin/env python
"""Alpha-safe retouch of the left-side standing composite (v3).
1. erase the truncated far-boot toe entirely (polygon over the artefact, all pixels)
2. shade jaw/nape strictly INSIDE the character silhouette (multiply RGB, never touch alpha)
Input : p1b-part-rebuild/side-L-standing-clean.png
Output: p1b-part-rebuild/side-L-standing-v3.png
"""
from PIL import Image, ImageDraw, ImageFilter
import numpy as np

D = 'derived/casual-multiview-sitstand/p1b-part-rebuild/'
im = Image.open(D + 'side-L-standing-clean.png').convert('RGBA')
a = np.array(im)

# ---- 1. remove far-boot toe artefact (whole blob incl. its dark outline)
mask = Image.new('L', im.size, 0)
ImageDraw.Draw(mask).polygon(
    [(366, 1300), (392, 1294), (410, 1302), (412, 1322), (400, 1336), (372, 1334)],
    fill=255)
mask = mask.filter(ImageFilter.GaussianBlur(1))
m = np.array(mask).astype(np.float32) / 255.0
a[:, :, 3] = (a[:, :, 3].astype(np.float32) * (1 - m)).astype(np.uint8)
im = Image.fromarray(a)
a = np.array(im)

# ---- 2. silhouette-confined shading
sh = Image.new('L', im.size, 0)
d = ImageDraw.Draw(sh)
d.ellipse((330, 226, 430, 296), fill=52)     # under jaw / nape
d.ellipse((346, 238, 400, 272), fill=70)     # deeper core
sh = sh.filter(ImageFilter.GaussianBlur(9))
s = np.array(sh).astype(np.float32) / 255.0
alpha_mask = (a[:, :, 3] > 0).astype(np.float32)
k = s * alpha_mask
rgb = a[:, :, :3].astype(np.float32)
warm = np.array([0.62, 0.50, 0.44], dtype=np.float32)      # shadow tint
rgb = rgb * (1 - k[..., None] * 0.55) + (rgb * warm) * (k[..., None] * 0.55)
a[:, :, :3] = np.clip(rgb, 0, 255).astype(np.uint8)
out = Image.fromarray(a)
out.save(D + 'side-L-standing-v3.png')
print('saved')
