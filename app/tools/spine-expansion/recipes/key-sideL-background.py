#!/usr/bin/env python
"""Remove the opaque near-white backdrop of the side-view composite by a border-connected
flood fill, preserving interior white garment pixels (sleeve, blouse, headband).
Input : audit-20261118/side-rig/side-audit.png  (opaque white background)
Output: derived/casual-multiview-sitstand/p1b-part-rebuild/side-L-standing-clean.png
"""
from PIL import Image
import numpy as np
from collections import deque

SRC = 'audit-20261118/side-rig/side-audit.png'
OUT = 'derived/casual-multiview-sitstand/p1b-part-rebuild/side-L-standing-clean.png'
TOL = 246          # a pixel counts as backdrop if all channels >= TOL
SOFT = 232         # semi-transparent rim band

im = Image.open(SRC).convert('RGBA')
a = np.array(im)
h, w = a.shape[:2]
rgb = a[:, :, :3].astype(np.int16)

bg = (rgb >= TOL).all(axis=2)
# flood fill from the border across bg pixels only
seen = np.zeros((h, w), bool)
q = deque()
for x in range(w):
    for y in (0, h - 1):
        if bg[y, x] and not seen[y, x]:
            seen[y, x] = True; q.append((y, x))
for y in range(h):
    for x in (0, w - 1):
        if bg[y, x] and not seen[y, x]:
            seen[y, x] = True; q.append((y, x))
while q:
    y, x = q.popleft()
    for dy, dx in ((1,0),(-1,0),(0,1),(0,-1)):
        ny, nx = y+dy, x+dx
        if 0 <= ny < h and 0 <= nx < w and not seen[ny, nx] and bg[ny, nx]:
            seen[ny, nx] = True; q.append((ny, nx))

alpha = a[:, :, 3].astype(np.uint8).copy()
alpha[seen] = 0
# soften the 1px rim just outside the kept art to avoid a hard white halo
from numpy.lib.stride_tricks import sliding_window_view
keep = ~seen
near = np.zeros_like(alpha, dtype=bool)
near[1:, :] |= keep[:-1, :]; near[:-1, :] |= keep[1:, :]
near[:, 1:] |= keep[:, :-1]; near[:, :-1] |= keep[:, 1:]
rim = seen & near
low = (rgb < SOFT).any(axis=2)
alpha[rim & ~low] = 0

out = a.copy(); out[:, :, 3] = alpha
Image.fromarray(out).save(OUT)

ys, xs = np.where(alpha > 8)
bb = (int(xs.min()), int(ys.min()), int(xs.max())+1, int(ys.max())+1)
Image.fromarray(out).crop(bb).save(OUT)
print('kept pixels', int((alpha > 8).sum()), 'trim bbox', bb, 'size', (bb[2]-bb[0], bb[3]-bb[1]))
