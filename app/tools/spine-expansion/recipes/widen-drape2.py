"""Widen the back drape without duplicating its trim.

Stretching the whole strip clones the gold trim that sits on its right edge, which
reads as two overlapping panels. This takes only the plain fabric part, stretches it,
then re-adds ONE gold trim line and ONE tassel so the panel stays a single piece.

Usage:
    python recipes/widen-drape2.py --out side-L-standing-w2.png --width 104
"""
import argparse
import os

import numpy as np
from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
D = os.path.join(ROOT, "derived", "casual-multiview-sitstand") + os.sep
BASE = D + "artwork/side-L-standing-rev5.png"

PLAIN = (538, 604, 578, 872)        # left fabric only, no trim
TASSEL = (560, 852, 596, 900)       # the gold end ornament
TRIM = (176, 138, 74)
TRIM_HI = (222, 190, 120)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--width", type=int, default=104)
    args = ap.parse_args()

    fig = Image.open(BASE).convert("RGBA")
    plain = fig.crop(PLAIN)
    panel = plain.resize((args.width, plain.height), Image.LANCZOS)

    layer = Image.new("RGBA", fig.size, (0, 0, 0, 0))
    layer.alpha_composite(panel, (PLAIN[0], PLAIN[1]))

    # one trim line on the new outer edge
    dr = ImageDraw.Draw(layer)
    ex = PLAIN[0] + args.width - 3
    dr.line([(ex, PLAIN[1] + 6), (ex, PLAIN[3] - 10)], fill=TRIM + (255,), width=3)
    dr.line([(ex - 2, PLAIN[1] + 6), (ex - 2, PLAIN[3] - 10)], fill=TRIM_HI + (255,), width=1)

    tassel = fig.crop(TASSEL)
    layer.alpha_composite(tassel, (PLAIN[0] + args.width - 16, TASSEL[1]))

    out = Image.alpha_composite(layer, fig)
    out.save(D + "p1b-part-rebuild/" + args.out)
    print("%s panel %d->%d" % (args.out, plain.width, args.width))


if __name__ == "__main__":
    main()
