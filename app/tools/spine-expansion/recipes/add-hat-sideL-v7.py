#!/usr/bin/env python
"""v7: seat the white beret ON the crown (not as a halo behind it) and keep the real
black ribbon + rabbit-ear knot on top of it, exactly like the official side panel.

Pixels: hat = inspect/parts/crf_skn_002_0001_99/126_head.png (game's own white crown+brim)
        ribbon/ears = the real dark pixels already in side-L-standing-v3.png
Input : p1b-part-rebuild/side-L-standing-v3.png
Output: p1b-part-rebuild/side-L-standing-v7.png
Params are module-level so the placement can be tuned without rewriting logic.
"""
from PIL import Image, ImageDraw, ImageFilter
import numpy as np

D = 'derived/casual-multiview-sitstand/p1b-part-rebuild/'
BASE = 'side-L-standing-v3.png'

# ---- tunables
HAT_W = 236          # px width after scaling
HAT_ROT = 26         # degrees clockwise, so the brim runs down toward the nape
HAT_X = 402          # top-left placement on the canvas
HAT_Y = 20

char = Image.open(D + BASE).convert('RGBA')

hat = Image.open('inspect/parts/crf_skn_002_0001_99/126_head.png').convert('RGBA')
hat = hat.crop(hat.split()[-1].getbbox())
s = HAT_W / hat.width
hat = hat.resize((int(hat.width * s), int(hat.height * s)), Image.LANCZOS)
hat = hat.rotate(HAT_ROT, resample=Image.BICUBIC, expand=True)

canvas = Image.new('RGBA', char.size, (0, 0, 0, 0))
canvas.alpha_composite(hat, (HAT_X, HAT_Y))

# never let the hat cross the face / the front bangs
keep = Image.new('L', char.size, 0)
ImageDraw.Draw(keep).polygon([(432, 0), (760, 0), (760, 300), (470, 300), (432, 128)], fill=255)
keep = keep.filter(ImageFilter.GaussianBlur(2))
h = np.array(canvas)
h[:, :, 3] = (h[:, :, 3].astype(np.float32) * np.array(keep).astype(np.float32) / 255.0).astype(np.uint8)
hat_layer = Image.fromarray(h)

out = Image.new('RGBA', char.size, (0, 0, 0, 0))
out.alpha_composite(char)          # hair first
out.alpha_composite(hat_layer)     # hat over the crown

# ---- put the real black ribbon / knot / ears back on top of the hat
a = np.array(char)
rgb = a[:, :, :3].astype(np.int16)
dark = (rgb.max(axis=2) < 118) & (a[:, :, 3] > 190)
ribbon = Image.fromarray((dark * 255).astype(np.uint8))
ribbon = ribbon.filter(ImageFilter.MaxFilter(5))           # grow to keep outlines/AA
ribbon = ribbon.filter(ImageFilter.MedianFilter(3))
# limit to the head-top area so eyes/lashes are never copied
lim = Image.new('L', char.size, 0)
ImageDraw.Draw(lim).polygon([(400, 0), (560, 0), (560, 210), (430, 210)], fill=255)
m = np.minimum(np.array(ribbon), np.array(lim))
mask = Image.fromarray(m).filter(ImageFilter.GaussianBlur(1))

rib = Image.new('RGBA', char.size, (0, 0, 0, 0))
rib.paste(char, (0, 0), mask)
out = Image.alpha_composite(out, rib)

out.save(D + 'side-L-standing-v7.png')
print('ok hat', hat.size)
