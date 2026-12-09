#!/usr/bin/env python
"""v6: put the white beret back on the left-side view.

Source pixels: inspect/parts/crf_skn_002_0001_99/126_head.png (the game's own white hat
crown with its white brim band and gold buckle) - no painted-in substitute.
Layering follows the game's own front sprite: the hat sits BEHIND the head, so only the
crown/back of the dome shows past the hair silhouette.
Input : p1b-part-rebuild/side-L-standing-v5.png
Output: p1b-part-rebuild/side-L-standing-v6.png
"""
from PIL import Image, ImageDraw, ImageFilter
import numpy as np

D = 'derived/casual-multiview-sitstand/p1b-part-rebuild/'
char = Image.open(D + 'side-L-standing-v5.png').convert('RGBA')
hat = Image.open('inspect/parts/crf_skn_002_0001_99/126_head.png').convert('RGBA')

# trim and normalise
hat = hat.crop(hat.split()[-1].getbbox())
SCALE = 250 / hat.width                     # head width ~190, hat a bit wider
hat = hat.resize((int(hat.width * SCALE), int(hat.height * SCALE)), Image.LANCZOS)
hat = hat.rotate(14, resample=Image.BICUBIC, expand=True)

# placement: dome centred slightly behind the skull top
PX, PY = 432, 6
canvas = Image.new('RGBA', char.size, (0, 0, 0, 0))
canvas.alpha_composite(hat, (PX, PY))

# keep only the back/top part of the hat (never cross the face)
keep = Image.new('L', char.size, 0)
d = ImageDraw.Draw(keep)
d.polygon([(421, 0), (700, 0), (700, 260), (470, 260), (421, 150)], fill=255)
keep = keep.filter(ImageFilter.GaussianBlur(3))
h = np.array(canvas)
h[:, :, 3] = (h[:, :, 3].astype(np.float32) * (np.array(keep).astype(np.float32) / 255.0)).astype(np.uint8)
hat_layer = Image.fromarray(h)

out = Image.new('RGBA', char.size, (0, 0, 0, 0))
out.alpha_composite(hat_layer)      # behind
out.alpha_composite(char)           # character over it
out.save(D + 'side-L-standing-v6.png')
print('hat size', hat.size, 'saved')
