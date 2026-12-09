#!/usr/bin/env python
"""v8: seat the white beret correctly on the left-side head.

Geometry is driven by the brim line: the hat piece's white brim band is mapped onto the
brim line measured from the official side panel (temple-top -> nape), so the dome lands on
the crown instead of floating behind the head.  The beige crown is recoloured to the white
of the official design while keeping the original dark outline and gold buckle.

Pixels: inspect/parts/crf_skn_002_0001_99/126_head.png
Input : p1b-part-rebuild/side-L-standing-v3.png
Output: p1b-part-rebuild/side-L-standing-v8.png
"""
from PIL import Image, ImageDraw, ImageFilter
import numpy as np, math

D = 'derived/casual-multiview-sitstand/p1b-part-rebuild/'
char = Image.open(D + 'side-L-standing-v3.png').convert('RGBA')

# ---------- 1. hat piece: trim + recolour beige crown to design white
hat = Image.open('inspect/parts/crf_skn_002_0001_99/126_head.png').convert('RGBA')
hat = hat.crop(hat.split()[-1].getbbox())
a = np.array(hat).astype(np.float32)
R, G, B = a[:, :, 0], a[:, :, 1], a[:, :, 2]
L = 0.299 * R + 0.587 * G + 0.114 * B
opaque = a[:, :, 3] > 40
gold = (R - G > 22) & (G - B > 10) & (L > 90) & opaque      # buckle / piping
paint = opaque & ~gold & (L > 80)                            # cloth, not the outline
base = np.array([250.0, 248.0, 243.0], dtype=np.float32)     # design white
shade = np.clip(L / 232.0, 0.42, 1.06)[..., None]
newc = base[None, None, :] * shade
for c in range(3):
    a[:, :, c] = np.where(paint, newc[:, :, c], a[:, :, c])
hat = Image.fromarray(np.clip(a, 0, 255).astype(np.uint8))

# ---------- 2. similarity transform: brim line (piece) -> brim line (official side)
src_a, src_b = (58.0, 312.0), (300.0, 314.0)      # brim band ends inside the piece
dst_a, dst_b = (436.0, 92.0), (566.0, 194.0)      # temple-top -> nape on our head
va = (src_b[0] - src_a[0], src_b[1] - src_a[1])
vb = (dst_b[0] - dst_a[0], dst_b[1] - dst_a[1])
sa = math.hypot(*va); sb = math.hypot(*vb)
scale = sb / sa
ang = math.atan2(vb[1], vb[0]) - math.atan2(va[1], va[0])
ca, sn = math.cos(ang) * scale, math.sin(ang) * scale
# affine maps (x,y) -> [ca -sn; sn ca]·(x,y) + t , t chosen so src_a -> dst_a
tx = dst_a[0] - (ca * src_a[0] - sn * src_a[1])
ty = dst_a[1] - (sn * src_a[0] + ca * src_a[1])
det = ca * ca + sn * sn
ia, ib = ca / det, sn / det          # inverse linear part
itx = -(ia * tx + ib * ty)
ity = -(-ib * tx + ia * ty)
hat_t = hat.transform(char.size, Image.AFFINE, (ia, ib, itx, -ib, ia, ity),
                      resample=Image.BICUBIC)

# ---------- 3. never cross the face / bangs
keep = Image.new('L', char.size, 0)
ImageDraw.Draw(keep).polygon([(428, 0), (900, 0), (900, 300), (468, 300), (428, 120)], fill=255)
keep = keep.filter(ImageFilter.GaussianBlur(2))
h = np.array(hat_t)
h[:, :, 3] = (h[:, :, 3].astype(np.float32) * np.array(keep).astype(np.float32) / 255.0).astype(np.uint8)
hat_t = Image.fromarray(h)

out = Image.new('RGBA', char.size, (0, 0, 0, 0))
out.alpha_composite(char)
out.alpha_composite(hat_t)

# ---------- 4. real black ribbon + rabbit ears back on top of the hat
d = np.array(char)
dark = (d[:, :, :3].max(axis=2) < 118) & (d[:, :, 3] > 190)
rib = Image.fromarray((dark * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(5)).filter(ImageFilter.MedianFilter(3))
lim = Image.new('L', char.size, 0)
ImageDraw.Draw(lim).polygon([(400, 0), (566, 0), (566, 214), (430, 214)], fill=255)
mask = Image.fromarray(np.minimum(np.array(rib), np.array(lim))).filter(ImageFilter.GaussianBlur(1))
layer = Image.new('RGBA', char.size, (0, 0, 0, 0))
layer.paste(char, (0, 0), mask)
out = Image.alpha_composite(out, layer)

out.save(D + 'side-L-standing-v8.png')
print('scale %.3f  angle %.1f deg  t=(%.1f, %.1f)' % (scale, math.degrees(ang), tx, ty))
