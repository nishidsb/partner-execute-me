#!/usr/bin/env python3
"""Split the delivered side sprite's head into Spine parts, using its own pixels.

No redrawing: every output pixel is a pixel that was already there. Parts are cut
from the top layer down (hat -> hair_front -> face -> hair_back -> neck), and each
layer keeps only the pixels visible in the flat image. Lower layers are allowed to
be empty where an upper layer covers them, which is how a Spine stack is meant to
work -- the hole never shows because the upper part always sits on top and shares
the same bone parent.

    python recipes/split-head.py --check
"""
import argparse
import json
import os

import numpy as np
from PIL import Image, ImageDraw

SPRITE = "derived/casual-multiview-sitstand/artwork/side-L-standing.png"
OUTDIR = "derived/casual-multiview-sitstand/head-parts"

# head window in sprite pixels
HX0, HY0, HX1, HY1 = 360, 0, 600, 300


def masks(a):
    """Material masks tuned on this sprite (values measured, not guessed).

    hat   white, r-b about 3, v 210-245
    skin  very bright warm, r-b about 33, v 245+
    hair  warm brown, r-b 25-75, v 60-235
    ink   the black band and the outline, v < 95
    """
    r = a[:, :, 0].astype(np.int16)
    g = a[:, :, 1].astype(np.int16)
    b = a[:, :, 2].astype(np.int16)
    al = a[:, :, 3] > 40
    v = np.maximum(np.maximum(r, g), b)
    rb = r - b
    gb = g - b

    m = {}
    m["ink"] = al & (v < 95)
    m["gold"] = al & (rb > 70) & (gb > 30) & (v < 235) & (v > 120)
    m["hat"] = al & (v > 205) & (rb < 14)
    m["skin"] = al & (v >= 238) & (rb >= 24) & (rb <= 48)
    m["hair"] = al & (rb >= 22) & ~m["skin"] & ~m["gold"] & ~m["ink"]
    return m, al, v, rb


def head_only(mask):
    out = np.zeros_like(mask)
    out[HY0:HY1, HX0:HX1] = mask[HY0:HY1, HX0:HX1]
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--outdir", default=OUTDIR)
    args = ap.parse_args()
    os.makedirs(args.outdir, exist_ok=True)

    img = Image.open(SPRITE).convert("RGBA")
    a = np.asarray(img)
    m, al, v, rb = masks(a)
    for k in m:
        m[k] = head_only(m[k])

    # hat region: everything above the band line and outside the face
    yy = np.arange(a.shape[0])[:, None]
    xx = np.arange(a.shape[1])[None, :]
    hat_top = yy < 168
    hat = (m["hat"] | (m["ink"] & hat_top & (xx > 400)) | (m["gold"] & hat_top)) & hat_top
    # the tie standing on the crown belongs to the hat
    tie = m["ink"] & (yy < 50) & (xx > 415) & (xx < 480)
    hat = hat | tie

    face = m["skin"]
    hair = m["hair"] & ~hat

    parts = {"hat": hat, "face": face, "hair": hair}

    if args.check:
        COL = {"hat": (250, 250, 250), "face": (246, 190, 180), "hair": (150, 100, 70)}
        vis = np.zeros((a.shape[0], a.shape[1], 3), np.uint8)
        vis[:] = 30
        for k in ("hair", "face", "hat"):
            vis[parts[k]] = COL[k]
        crop = vis[0:300, 360:600]
        Image.fromarray(crop).resize((crop.shape[1] * 3, crop.shape[0] * 3), Image.NEAREST).save(
            "evidence/head-review/head-masks.png")
        for k, mm in m.items():
            print(f"{k:6s} {mm.sum():6d} px")
        print("hat", hat.sum(), "face", face.sum(), "hair", hair.sum())
        return

    meta = {}
    for name, mask in parts.items():
        layer = np.zeros_like(a)
        layer[mask] = a[mask]
        Image.fromarray(layer, "RGBA").save(os.path.join(args.outdir, f"{name}.png"))
        ys, xs = np.where(mask)
        if len(xs) == 0:
            continue
        meta[name] = {"bbox": [int(xs.min()), int(ys.min()), int(xs.max()), int(ys.max())],
                      "px": int(mask.sum())}
        print(name, meta[name])

    # recompose check: parts drawn back in the intended z order must equal the sprite
    rec = np.zeros_like(a)
    for name in ("hair", "face", "hat"):
        layer = np.asarray(Image.open(os.path.join(args.outdir, f"{name}.png")).convert("RGBA"))
        sel = layer[:, :, 3] > 0
        rec[sel] = layer[sel]
    win = (slice(0, 300), slice(360, 600))
    src = a[win]
    dst = rec[win]
    both = (src[:, :, 3] > 0) | (dst[:, :, 3] > 0)
    diff = np.abs(src[:, :, :3].astype(int) - dst[:, :, :3].astype(int)).sum(2) > 0
    print("recompose: pixels in either", int(both.sum()),
          "differing", int((diff & both).sum()),
          "uncovered", int((src[:, :, 3] > 0)[~(dst[:, :, 3] > 0)].sum()))
    json.dump(meta, open(os.path.join(args.outdir, "parts.json"), "w"), indent=2)


if __name__ == "__main__":
    main()
