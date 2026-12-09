"""Add the missing back drape (米白长摆) to the side view.

The official side view has a large pale cloth panel hanging from the waist down past
the hip behind the leg. Our assembly only had a narrow strip there. The panel is taken
from atlas 121_body (the real drape art: folds + gold-trimmed top edge), recoloured
toward the official's cream and composited BEHIND the figure so the leg occludes it.

Usage:
    python recipes/add-back-drape.py --out side-L-standing-d1.png [--dw 1.0 --dx 0 --dy 0]
"""
import argparse
import os

import numpy as np
from PIL import Image, ImageFilter

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
D = os.path.join(ROOT, "derived", "casual-multiview-sitstand") + os.sep
BASE = D + "artwork/side-L-standing-rev5.png"
PIECE = D + "p1b-part-rebuild/piece-121_body.png"


def to_cream(img, amount=0.28):
    """Pull the ochre drape toward the official's pale cream without flattening folds."""
    a = np.array(img).astype(np.float32)
    rgb = a[:, :, :3]
    lum = (0.299 * rgb[:, :, 0] + 0.587 * rgb[:, :, 1] + 0.114 * rgb[:, :, 2])[..., None]
    # keep the drawing's value structure, replace the hue/saturation with cream
    cream = np.array([246, 238, 216], np.float32) * (0.55 + 0.45 * (lum / 255.0))
    cream = np.clip(cream, 0, 255)
    a[:, :, :3] = rgb * (1 - amount) + cream * amount
    return Image.fromarray(np.clip(a, 0, 255).astype(np.uint8))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--dx", type=int, default=0)
    ap.add_argument("--dy", type=int, default=0)
    ap.add_argument("--dw", type=float, default=1.0)
    ap.add_argument("--dh", type=float, default=1.0)
    ap.add_argument("--rot", type=float, default=-5.0)
    ap.add_argument("--piece", default="121_body")
    ap.add_argument("--x", type=int, default=524)
    ap.add_argument("--y", type=int, default=612)
    ap.add_argument("--w", type=int, default=152)
    ap.add_argument("--h", type=int, default=330)
    args = ap.parse_args()

    fig = Image.open(BASE).convert("RGBA")
    piece = Image.open(D + "p1b-part-rebuild/piece-%s.png" % args.piece).convert("RGBA")
    piece = to_cream(piece)

    w = int(args.w * args.dw)
    h = int(args.h * args.dh)
    drape = piece.resize((w, h), Image.LANCZOS)
    drape = drape.rotate(args.rot, resample=Image.BICUBIC, expand=True)

    layer = Image.new("RGBA", fig.size, (0, 0, 0, 0))
    layer.alpha_composite(drape, (args.x + args.dx, args.y + args.dy))

    # the drape sits behind everything, so the figure is composited on top of it
    out = Image.alpha_composite(layer, fig)
    out.save(D + "p1b-part-rebuild/" + args.out)
    print("%s drape=%dx%d at %d,%d" % (args.out, drape.width, drape.height,
                                       args.x + args.dx, args.y + args.dy))


if __name__ == "__main__":
    main()
