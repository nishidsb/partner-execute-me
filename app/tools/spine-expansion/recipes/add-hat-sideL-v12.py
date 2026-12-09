#!/usr/bin/env python
"""v12: white beret - smaller, seated on the crown, rim cut along the skull arc.

* drops stray fragments carried by the source piece (the orange sliver at the top right)
* hat bottom follows the skull arc so the brim reads as resting on the head
* soft shadow under the brim on the hair
* the real black ribbon is preserved by cutting a hole in the hat alpha

Input : p1b-part-rebuild/side-L-standing-v3.png
Output: p1b-part-rebuild/side-L-standing-v12.png
"""
from PIL import Image, ImageDraw, ImageFilter
import numpy as np
from collections import deque

D = 'derived/casual-multiview-sitstand/p1b-part-rebuild/'
char = Image.open(D + 'side-L-standing-v3.png').convert('RGBA')

# ---- crown pixels -> warm white, stray blobs removed
hat = Image.open('inspect/parts/crf_skn_002_0001_01/075_hair_acc.png').convert('RGBA')
a0 = np.array(hat)
m = a0[:, :, 3] > 40
H, Wd = m.shape
seen = np.zeros_like(m)
best, best_size = None, 0
for sy in range(H):
    for sx in range(Wd):
        if m[sy, sx] and not seen[sy, sx]:
            q = deque([(sy, sx)]); seen[sy, sx] = True; comp = []
            while q:
                y, x = q.popleft(); comp.append((y, x))
                for dy, dx in ((1,0),(-1,0),(0,1),(0,-1)):
                    ny, nx = y+dy, x+dx
                    if 0 <= ny < H and 0 <= nx < Wd and m[ny, nx] and not seen[ny, nx]:
                        seen[ny, nx] = True; q.append((ny, nx))
            if len(comp) > best_size:
                best, best_size = comp, len(comp)
drop = m.copy()
for y, x in best:
    drop[y, x] = False
a0[drop] = 0
hat = Image.fromarray(a0)
hat = hat.crop(hat.split()[-1].getbbox())

a = np.array(hat).astype(np.float32)
R, G, B = a[:, :, 0], a[:, :, 1], a[:, :, 2]
L = 0.299 * R + 0.587 * G + 0.114 * B
op = a[:, :, 3] > 60
paint = op & (L > 65)
base = np.array([252.0, 250.0, 244.0], np.float32)
shade = np.clip(L / 205.0, 0.46, 1.02)[..., None]
newc = base[None, None, :] * shade
for c in range(3):
    a[:, :, c] = np.where(paint, newc[:, :, c], a[:, :, c])
hat = Image.fromarray(np.clip(a, 0, 255).astype(np.uint8))

# ---- scale / tilt / place
W = 164
hat = hat.resize((W, int(hat.height * W / hat.width)), Image.LANCZOS)
hat = hat.rotate(-9, resample=Image.BICUBIC, expand=True)
PX, PY = 421, 14

layer = Image.new('RGBA', char.size, (0, 0, 0, 0))
layer.alpha_composite(hat, (PX, PY))

# ---- rim along the skull arc + keep the face clear
keep = Image.new('L', char.size, 0)
d = ImageDraw.Draw(keep)
d.polygon([(430, 0), (660, 0), (660, 176), (572, 168), (516, 182), (462, 150), (432, 104)], fill=255)
keep = keep.filter(ImageFilter.GaussianBlur(3))

# ---- hole for the real ribbon
ca = np.array(char)
dark = (ca[:, :, :3].max(axis=2) < 120) & (ca[:, :, 3] > 180)
lim = Image.new('L', char.size, 0)
ImageDraw.Draw(lim).polygon([(444, 34), (482, 28), (512, 172), (496, 186), (466, 172), (436, 74)], fill=255)
hole = Image.fromarray((dark * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(5))
hole = Image.fromarray(np.minimum(np.array(hole), np.array(lim))).filter(ImageFilter.GaussianBlur(2))

h = np.array(layer).astype(np.float32)
alpha = h[:, :, 3] * (np.array(keep).astype(np.float32) / 255.0) * (1 - np.array(hole).astype(np.float32) / 255.0)
h[:, :, 3] = alpha
layer = Image.fromarray(h.astype(np.uint8))

# ---- brim shadow on the hair (multiply only inside the silhouette)
sh = Image.new('L', char.size, 0)
ds = ImageDraw.Draw(sh)
ds.polygon([(438, 108), (470, 152), (520, 180), (578, 170), (578, 150), (516, 158), (466, 128)], fill=90)
sh = sh.filter(ImageFilter.GaussianBlur(6))
sm = (np.array(sh).astype(np.float32) / 255.0) * (ca[:, :, 3] > 200)
ca2 = ca.astype(np.float32)
ca2[:, :, :3] *= (1 - sm[..., None] * 0.30)
char2 = Image.fromarray(np.clip(ca2, 0, 255).astype(np.uint8))
# restore the hat pixels over the darkened base
out = Image.new('RGBA', char.size, (0, 0, 0, 0))
out.alpha_composite(char2)
out.alpha_composite(layer)
out.save(D + 'side-L-standing-v12.png')
print('ok', hat.size, (PX, PY))
