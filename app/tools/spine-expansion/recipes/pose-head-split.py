#!/usr/bin/env python3
"""Exercise the split parts: rotate the head about the neck joint and look for holes.

This is the only honest test of whether the split is usable. Rotating one flat
image proves nothing; rotating the parts proves whether the layers actually cover
each other, and it shows exactly where new art is needed.

    python recipes/pose-head-split.py --angle 8 --out evidence/head-review/pose-8deg.png
"""
import argparse
import os

import numpy as np
from PIL import Image

PARTS = "derived/casual-multiview-sitstand/profile-parts"
# z order, back to front
ORDER = ["rear_hair", "neck_overlap", "face", "near_ear", "nose",
         "mouth", "eye", "brow", "front_hair", "accessory"]
# parts that follow the head bone
HEAD_PARTS = {"rear_hair", "face", "near_ear", "nose", "mouth",
              "eye", "brow", "front_hair", "accessory"}
SPRITE = "derived/casual-multiview-sitstand/artwork/side-L-standing.png"
PIVOT = (452, 252)   # neck joint, measured on the sprite


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--angle", type=float, default=8.0)
    ap.add_argument("--sup", type=int, default=3)
    ap.add_argument("--out", default="evidence/head-review/pose-8deg.png")
    args = ap.parse_args()

    base = Image.open(SPRITE).convert("RGBA")
    W, H = base.size
    S = args.sup
    canvas = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    big = Image.new("RGBA", (W * S, H * S), (0, 0, 0, 0))
    px, py = PIVOT

    for name in ORDER:
        p = os.path.join(PARTS, f"{name}.png")
        if not os.path.exists(p):
            continue
        layer = Image.open(p).convert("RGBA")
        if layer.getbbox() is None:
            continue
        up = layer.resize((W * S, H * S), Image.NEAREST)
        if name in HEAD_PARTS:
            # rotate about the neck joint: move pivot to origin, rotate, move back
            up = up.rotate(args.angle, resample=Image.BICUBIC,
                           center=(px * S, py * S))
        big.alpha_composite(up)
        print("placed", name)

    out = big.resize((W, H), Image.BOX)
    out.save(args.out)

    # hole check: head area that is transparent now but opaque in the sprite
    a = np.asarray(base)
    b = np.asarray(out)
    win = np.s_[0:300, 360:600]
    was = a[win][:, :, 3] > 40
    now = b[win][:, :, 3] > 40
    holes = was & ~now
    print("sprite head px", int(was.sum()), "posed head px", int(now.sum()),
          "holes", int(holes.sum()))
    print("saved", args.out)

    # side-by-side evidence
    g = Image.new("RGBA", (240 * 3 + 24, 320), (214, 217, 220, 255))
    g.alpha_composite(base.crop((366, 0, 366 + 240, 320)), (0, 0))
    g.alpha_composite(out.crop((366, 0, 366 + 240, 320)), (252, 0))
    hv = np.zeros((a.shape[0], a.shape[1], 4), np.uint8)
    full = np.zeros((a.shape[0], a.shape[1]), bool)
    full[win] = holes
    hv[full] = (255, 40, 40, 255)
    g.alpha_composite(Image.fromarray(hv, "RGBA").crop((366, 0, 366 + 240, 320)), (504, 0))
    g.convert("RGB").resize(((240 * 3 + 24) * 2, 640), Image.LANCZOS).save(
        args.out.replace(".png", "-compare.png"))


if __name__ == "__main__":
    main()
