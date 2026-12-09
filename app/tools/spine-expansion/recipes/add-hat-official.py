#!/usr/bin/env python
"""Seat a white beret on the left-side head using the OFFICIAL side panel silhouette
(the only reference that actually shows this hat from the side), restyled to the game's
flat cel palette.

  python recipes/add-hat-official.py --w 170 --x 402 --y 26 --rot -6 --out side-L-standing-v13.png

Pipeline: cut white dome (+ sprig, dark band dropped) -> mirror for the left-facing head ->
posterise to 4 game-palette tones -> add outline -> place over the crown -> cut a hole for the
existing black ribbon so the real ribbon/ears stay on top.
"""
import argparse, numpy as np
from PIL import Image, ImageDraw, ImageFilter

D = 'derived/casual-multiview-sitstand/p1b-part-rebuild/'
ap = argparse.ArgumentParser()
ap.add_argument('--w', type=int, default=170)
ap.add_argument('--x', type=int, default=402)
ap.add_argument('--y', type=int, default=26)
ap.add_argument('--rot', type=float, default=-6)
ap.add_argument('--out', default='side-L-standing-v13.png')
A = ap.parse_args()

# ---- 1. cut the white dome from the official side panel
p2 = Image.open(D + 'official-p2-raw.png').convert('RGB')
c = p2.crop((192, 62, 344, 176))
a = np.array(c).astype(np.int16)
R, G, B = a[:, :, 0], a[:, :, 1], a[:, :, 2]
white = (R > 178) & (B - R < 34) & (G > 168)
m = Image.fromarray((white * 255).astype(np.uint8)).filter(ImageFilter.MedianFilter(3))
m = m.filter(ImageFilter.MaxFilter(3)).filter(ImageFilter.MinFilter(3))
rgba = np.dstack([np.array(c), np.array(m)]).astype(np.uint8)
hat = Image.fromarray(rgba).crop(Image.fromarray(rgba).split()[-1].getbbox())

# ---- 2. mirror so the dome sits on the back of a LEFT-facing head
hat = hat.transpose(Image.FLIP_LEFT_RIGHT)

# ---- 3. restyle: 4-tone cel ramp in the game's hat palette
x = np.array(hat).astype(np.float32)
L = (0.299 * x[:, :, 0] + 0.587 * x[:, :, 1] + 0.114 * x[:, :, 2])
tones = np.array([[252, 250, 245],    # highlight
                  [238, 234, 225],    # base
                  [212, 205, 192],    # shade
                  [182, 172, 157]], np.float32)   # deep shade
idx = np.digitize(L, [150, 205, 235])
rec = tones[np.clip(idx, 0, 3)]
sel = x[:, :, 3] > 40
for ch in range(3):
    x[:, :, ch] = np.where(sel, rec[:, :, ch], x[:, :, ch])
x[:, :, 3] = np.where(sel, 255, 0)
hat = Image.fromarray(x.astype(np.uint8)).filter(ImageFilter.SMOOTH)
# outline from the alpha edge
al = np.array(hat)[:, :, 3]
edge = np.zeros_like(al)
edge[1:, :] |= (al[1:, :] > 40) & (al[:-1, :] <= 40)
edge[:-1, :] |= (al[:-1, :] > 40) & (al[1:, :] <= 40)
edge[:, 1:] |= (al[:, 1:] > 40) & (al[:, :-1] <= 40)
edge[:, :-1] |= (al[:, :-1] > 40) & (al[:, 1:] <= 40)
h2 = np.array(hat).astype(np.uint8)
h2[edge] = [104, 84, 70, 255]
hat = Image.fromarray(h2)

# ---- 4. scale / rotate / place
s = A.w / hat.width
hat = hat.resize((A.w, max(1, int(hat.height * s))), Image.LANCZOS)
if A.rot:
    hat = hat.rotate(A.rot, resample=Image.BICUBIC, expand=True)
layer = Image.new('RGBA', (961, 1439), (0, 0, 0, 0))
layer.alpha_composite(hat, (A.x, A.y))

# ---- 5. hole for the real ribbon
char = Image.open(D + 'side-L-standing-v3.png').convert('RGBA')
ca = np.array(char)
dark = (ca[:, :, :3].max(axis=2) < 122) & (ca[:, :, 3] > 180)
lim = Image.new('L', char.size, 0)
ImageDraw.Draw(lim).polygon([(444, 34), (484, 26), (516, 178), (498, 192), (466, 178), (436, 76)], fill=255)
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
