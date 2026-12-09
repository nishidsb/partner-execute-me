"""Extract one atlas region as an isolated RGBA piece.

The atlas page has neighbouring pieces touching each region's bounding box, so a
plain crop drags their pixels along. We keep only the largest opaque blob.

Usage:
    python recipes/extract-atlas-piece.py --region 126_head --out piece.png
"""
import argparse
import json
import os
import re
from collections import deque

import numpy as np
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
PAGE = os.path.join(ROOT, "derived", "ryza3-profile-rig", "crf_skn_002_0001_99.png")
ATLAS = os.path.join(ROOT, "derived", "ryza3-profile-rig", "profile-rig.atlas")


def read_region(name):
    """Pull `bounds` and `rotate` for a named region out of the atlas file."""
    with open(ATLAS, encoding="utf-8") as fh:
        lines = [ln.rstrip("\n") for ln in fh]
    for i, ln in enumerate(lines):
        if ln.strip() == name:
            bounds = None
            rotate = 0
            for nxt in lines[i + 1:i + 4]:
                key = nxt.split(":", 1)[0].strip()
                if key not in ("bounds", "rotate", "offsets", "size", "orig", "index"):
                    break            # ran into the next region name
                if key == "bounds":
                    bounds = [int(v) for v in nxt.split(":", 1)[1].split(",")]
                elif key == "rotate":
                    rotate = int(nxt.split(":", 1)[1])
            if bounds:
                return bounds, rotate
    raise KeyError(name)


def largest_blob(mask):
    h, w = mask.shape
    seen = np.zeros_like(mask, bool)
    best = []
    for sy in range(h):
        for sx in range(w):
            if mask[sy, sx] and not seen[sy, sx]:
                q = deque([(sy, sx)])
                seen[sy, sx] = True
                comp = []
                while q:
                    y, x = q.popleft()
                    comp.append((y, x))
                    for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                        ny, nx = y + dy, x + dx
                        if 0 <= ny < h and 0 <= nx < w and mask[ny, nx] and not seen[ny, nx]:
                            seen[ny, nx] = True
                            q.append((ny, nx))
                if len(comp) > len(best):
                    best = comp
    keep = np.zeros((h, w), bool)
    for y, x in best:
        keep[y, x] = True
    return keep


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--region", default="126_head")
    ap.add_argument("--out", required=True)
    ap.add_argument("--pad", type=int, default=24)
    args = ap.parse_args()

    (x, y, w, h), rotate = read_region(args.region)
    page = Image.open(PAGE).convert("RGBA")
    box = (x - args.pad, y - args.pad, x + max(w, h) + args.pad, y + max(w, h) + args.pad)
    crop = page.crop(box)
    a = np.array(crop)
    solid = a[:, :, 3] > 200
    keep = largest_blob(solid)
    a[~keep] = (0, 0, 0, 0)
    ys, xs = np.where(a[:, :, 3] > 0)
    piece = Image.fromarray(a).crop((xs.min(), ys.min(), xs.max() + 1, ys.max() + 1))
    piece.save(args.out)
    print(json.dumps({
        "region": args.region,
        "atlasBounds": [x, y, w, h],
        "rotate": rotate,
        "pieceSize": list(piece.size),
        "out": args.out,
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
