"""Widen the back drape that already exists in the assembly.

The official side view has a broad pale panel hanging behind the hip. Our assembly has
the right panel in the right place, just far too narrow (63 px vs ~110 px). Rather than
importing a differently-shaped atlas cloth, this stretches the existing panel laterally
with its left edge pinned, then composites the figure back on top so the leg still
occludes it.

Usage:
    python recipes/widen-drape.py --out side-L-standing-w1.png --scale 1.55
"""
import argparse
import os

from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
D = os.path.join(ROOT, "derived", "casual-multiview-sitstand") + os.sep
BASE = D + "artwork/side-L-standing-rev5.png"

# measured extent of the cloth strip in the assembly
X0, Y0, X1, Y1 = 538, 604, 598, 886


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--scale", type=float, default=1.55)
    ap.add_argument("--dy", type=int, default=0)
    args = ap.parse_args()

    fig = Image.open(BASE).convert("RGBA")
    strip = fig.crop((X0, Y0, X1, Y1))
    w = int(strip.width * args.scale)
    wide = strip.resize((w, strip.height), Image.LANCZOS)

    layer = Image.new("RGBA", fig.size, (0, 0, 0, 0))
    layer.alpha_composite(wide, (X0, Y0 + args.dy))

    out = Image.alpha_composite(layer, fig)
    out.save(D + "p1b-part-rebuild/" + args.out)
    print("%s strip %d->%d wide at %d,%d" % (args.out, strip.width, w, X0, Y0 + args.dy))


if __name__ == "__main__":
    main()
