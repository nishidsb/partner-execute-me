# -*- coding: utf-8 -*-
"""Cloth scabbard sleeve around the upper half of the hip scabbard.

Only adds pixels; the gold scabbard, shorts and thigh stay byte-identical.
The sleeve is drawn UNDER the body so the thigh clips its left edge and the shorts
cover its top edge -- that is what stops it reading as a floating plate.
"""
import argparse
from PIL import Image, ImageDraw, ImageFilter

D = 'derived/casual-multiview-sitstand/p1b-part-rebuild/'
SS = 4

LIGHT = (252, 246, 234)
BASE = (239, 230, 214)
MID = (226, 215, 196)
SHADE = (208, 195, 174)
DARK = (186, 171, 148)
LINE = (96, 68, 52)
GOLD_L = (238, 204, 134)
GOLD = (202, 160, 90)
GOLD_D = (150, 110, 52)
CHECK = (238, 214, 146)

# Tapered sleeve: wide at the waist, narrowing down, hem cut on the diagonal on the
# right so the gold scabbard leaves it at a notch. Left edge runs into the thigh.
SIL = [
    (516, 542), (566, 540), (606, 546), (614, 578),
    (618, 640), (620, 706), (616, 764), (608, 800),
    (596, 826), (578, 818), (568, 806), (560, 760),
    (552, 700), (542, 640), (530, 588),
]


def P(pts):
    return [(x * SS, y * SS) for x, y in pts]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', default='side-L-standing-s3.png')
    A = ap.parse_args()

    src = Image.open(D + 'side-L-standing-rev5.png').convert('RGBA')
    W, H = src.size
    big = (W * SS, H * SS)

    lay = Image.new('RGBA', big, (0, 0, 0, 0))
    d = ImageDraw.Draw(lay)

    d.polygon(P(SIL), fill=BASE + (255,))

    # --- cel blocks: three vertical zones with hard edges -------------------
    # contact side (against the thigh)
    d.polygon(P([(516, 542), (556, 542), (560, 610), (566, 690), (572, 762),
                 (578, 802), (568, 806), (560, 760), (552, 700), (542, 640),
                 (530, 588)]), fill=MID + (255,))
    # lit band down the middle
    d.polygon(P([(566, 544), (590, 546), (594, 640), (596, 720), (594, 782),
                 (590, 806), (578, 812), (572, 762), (568, 690), (562, 610)]),
              fill=LIGHT + (255,))
    # back third in shade
    d.polygon(P([(598, 548), (606, 546), (614, 578), (618, 640), (620, 706),
                 (616, 764), (608, 800), (596, 826), (578, 818), (586, 780),
                 (590, 720), (592, 650), (592, 580)]), fill=SHADE + (255,))
    # deepest strip right at the back hem
    d.polygon(P([(610, 780), (616, 764), (608, 800), (596, 826), (586, 818),
                 (594, 782)]), fill=DARK + (255,))

    # --- folds: tapered wedges with a crisp edge ---------------------------
    d.polygon(P([(574, 560), (582, 578), (585, 700), (581, 780), (575, 800),
                 (571, 776), (569, 696), (570, 600)]), fill=SHADE + (175,))
    d.polygon(P([(592, 600), (597, 616), (598, 720), (594, 790), (590, 800),
                 (588, 780), (589, 700)]), fill=DARK + (120,))
    d.polygon(P([(560, 790), (582, 806), (592, 818), (580, 824), (564, 810)]),
              fill=SHADE + (150,))

    # --- check patch, tilted with the cloth -------------------------------
    cx0, cy0, cell = 568, 636, 14
    for iy in range(3):
        for ix in range(3):
            if (ix + iy) % 3 == 2:
                continue
            x0 = cx0 + ix * cell
            y0 = cy0 + iy * cell
            d.polygon(P([(x0, y0 + 3), (x0 + cell - 3, y0), (x0 + cell, y0 + cell - 3),
                         (x0 + 3, y0 + cell)]), fill=CHECK + (196,))

    # --- gold piping on the hem, faint gold shading on the back edge -------
    d.line(P([(560, 760), (568, 806), (578, 818), (596, 826), (608, 800)]),
           fill=GOLD + (255,), width=int(3.2 * SS), joint='curve')
    d.line(P([(560, 760), (568, 806), (578, 818), (596, 826)]),
           fill=GOLD_L + (210,), width=int(1.1 * SS), joint='curve')
    d.line(P([(616, 690), (618, 745), (612, 786)]),
           fill=GOLD_D + (130,), width=int(1.4 * SS), joint='curve')

    # --- ink outline -------------------------------------------------------
    d.line(P(SIL + [SIL[0]]), fill=LINE + (255,), width=int(1.8 * SS), joint='curve')
    for f in ([(574, 560), (581, 640), (577, 760)],
              [(592, 600), (596, 680), (592, 780)]):
        d.line(P(f), fill=LINE + (120,), width=int(1.1 * SS), joint='curve')

    # --- contact shadow from the thigh -------------------------------------
    sh = Image.new('L', big, 0)
    ImageDraw.Draw(sh).line(P([(548, 540), (540, 620), (532, 700), (526, 780)]),
                            fill=140, width=int(28 * SS), joint='curve')
    sh = sh.filter(ImageFilter.GaussianBlur(5 * SS))
    mask = Image.new('L', big, 0)
    ImageDraw.Draw(mask).polygon(P(SIL), fill=255)
    sh = Image.composite(sh, Image.new('L', big, 0), mask)
    sl = Image.new('RGBA', big, (112, 90, 72, 0))
    sl.putalpha(sh)
    lay = Image.alpha_composite(lay, sl)

    sleeve = lay.resize((W, H), Image.BOX)

    out = sleeve.copy()
    out.alpha_composite(src)
    out.save(D + A.out)
    print('wrote', D + A.out)


if __name__ == '__main__':
    main()
