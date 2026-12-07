# -*- coding: utf-8 -*-
"""Add the cream diamond check row along the side seam of the red shorts.

Reference: references/ryza3-official/character-design.jpg -- the casual outfit's shorts carry a
vertical row of cream diamonds with a dark red edge along the side seam. rev5 has them missing
(the panel there is plain red).

Additive only, and every stroke is clipped by a mask of the existing red fabric, so nothing can
spill onto the dark outline, the belt, or the gold scabbard behind it.
"""
import argparse
import numpy as np
from PIL import Image, ImageDraw

D = 'derived/casual-multiview-sitstand/p1b-part-rebuild/'
SS = 4

CREAM = (243, 236, 221)
CREAM_SH = (222, 210, 188)
EDGE = (118, 40, 36)

# side seam of the shorts, top -> bottom (asset coordinates)
SEAM = [(522, 604), (520, 622), (518, 638), (516, 654)]
N = 4
HW, HH = 4.2, 5.4   # half width / half height of one diamond


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', default='side-L-standing-s4.png')
    A = ap.parse_args()

    src = Image.open(D + 'side-L-standing-rev5.png').convert('RGBA')
    W, H = src.size
    big = (W * SS, H * SS)

    a = np.array(src)
    r, g, b, al = a[:, :, 0].astype(int), a[:, :, 1].astype(int), a[:, :, 2].astype(int), a[:, :, 3].astype(int)
    red = (r > 108) & (g < 96) & (b < 96) & (al > 150)
    # keep only the near-side panel, away from the far leg's shorts
    keep = np.zeros_like(red)
    keep[575:678, 492:534] = True
    red &= keep
    print('red px in panel', int(red.sum()))

    mask = Image.fromarray((red * 255).astype(np.uint8)).resize(big, Image.LANCZOS)
    mask = mask.point(lambda v: 255 if v > 128 else 0)

    lay = Image.new('RGBA', big, (0, 0, 0, 0))
    d = ImageDraw.Draw(lay)

    # interpolate along the seam
    def pt(t):
        seg = t * (len(SEAM) - 1)
        i = min(int(seg), len(SEAM) - 2)
        f = seg - i
        x = SEAM[i][0] + (SEAM[i + 1][0] - SEAM[i][0]) * f
        y = SEAM[i][1] + (SEAM[i + 1][1] - SEAM[i][1]) * f
        return x, y

    for k in range(N):
        cx, cy = pt((k + 0.5) / N)
        cx *= SS
        cy *= SS
        w = HW * SS
        h = HH * SS
        dia = [(cx, cy - h), (cx + w, cy), (cx, cy + h), (cx - w, cy)]
        # a diamond that would be clipped reads as debris, so drop it instead
        if not all(0 <= int(x) < big[0] and 0 <= int(y) < big[1]
                   and mask.getpixel((int(x), int(y))) > 128 for x, y in dia):
            print('skip diamond', k)
            continue
        d.polygon(dia, fill=CREAM + (255,))
        # lower half in shade, hard edge: a diamond is a folded surface
        d.polygon([(cx, cy), (cx + w, cy), (cx, cy + h), (cx - w, cy)], fill=CREAM_SH + (255,))
        d.line(dia + [dia[0]], fill=EDGE + (235,), width=int(0.9 * SS), joint='curve')

    # clip to the fabric
    lay.putalpha(Image.composite(lay.getchannel('A'), Image.new('L', big, 0), mask))
    add = lay.resize((W, H), Image.BOX)

    out = src.copy()
    out.alpha_composite(add)
    out.save(D + A.out)

    nb = np.array(out)
    ch = (np.abs(nb.astype(int) - a.astype(int)).sum(2) > 8)
    ys, xs = np.where(ch)
    print('changed', int(ch.sum()), 'bbox x', xs.min(), xs.max(), 'y', ys.min(), ys.max())
    print('wrote', D + A.out)


if __name__ == '__main__':
    main()
