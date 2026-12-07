#!/usr/bin/env python
"""Targeted retouch of the left-side standing composite:
1. erase the truncated far-boot toe cap (double-toe artefact) -> strict single-foot side view
   matching the official side panel
2. add a soft shadow under the jaw / back of neck so the head does not read as floating
3. knock down the over-bright white shoulder strap behind the neck
Input : p1b-part-rebuild/side-L-standing-clean.png
Output: p1b-part-rebuild/side-L-standing-v2.png
"""
from PIL import Image, ImageDraw, ImageFilter
import numpy as np

D = 'derived/casual-multiview-sitstand/p1b-part-rebuild/'
im = Image.open(D + 'side-L-standing-clean.png').convert('RGBA')

# 1) far toe cap removal (gold-ish pixels inside the artefact box, above the near boot toe)
a = np.array(im)
x0, y0, x1, y1 = 368, 1300, 406, 1334
patch = a[y0:y1, x0:x1]
gold = (patch[:, :, 0] > 120) & (patch[:, :, 1] > 95) & (patch[:, :, 2] < 140) & (patch[:, :, 3] > 10)
patch[gold] = 0
a[y0:y1, x0:x1] = patch
im = Image.fromarray(a)

# 2+3) shading passes on a transparent overlay
shadow = Image.new('RGBA', im.size, (0, 0, 0, 0))
d = ImageDraw.Draw(shadow)
# jaw / nape shadow
d.ellipse((330, 232, 432, 292), fill=(90, 60, 45, 46))
# under-chin core
d.ellipse((352, 240, 404, 276), fill=(80, 52, 40, 34))
shadow = shadow.filter(ImageFilter.GaussianBlur(7))
im = Image.alpha_composite(im, shadow)

# warm down the bright strap behind the neck
tone = Image.new('RGBA', im.size, (0, 0, 0, 0))
d2 = ImageDraw.Draw(tone)
d2.polygon([(352, 250), (392, 268), (376, 330), (346, 300)], fill=(150, 108, 84, 40))
tone = tone.filter(ImageFilter.GaussianBlur(5))
im = Image.alpha_composite(im, tone)

im.save(D + 'side-L-standing-v2.png')
print('saved', im.size)
