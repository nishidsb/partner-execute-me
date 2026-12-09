#!/usr/bin/env python3
"""Material segmentation of the ported official head.

Nearest-RGB-palette matching failed: the 3D render's cool pale skin sits closer
to the warm white beret than to the sprite's skin tone, so the face was painted
white. Materials are separated by chroma rules instead (hat is blue-white, skin
is warm-pale, hair and gold are strongly warm, band is near black).
"""
import argparse

import numpy as np
from PIL import Image

MATS = ["hat", "hair", "skin", "dark", "gold", "eye"]
SHOW = {
    "hat": (255, 255, 255),
    "hair": (170, 110, 70),
    "skin": (250, 205, 185),
    "dark": (40, 40, 40),
    "gold": (220, 180, 60),
    "eye": (200, 30, 30),
}


def classify(a):
    r = a[:, :, 0].astype(np.int16)
    g = a[:, :, 1].astype(np.int16)
    b = a[:, :, 2].astype(np.int16)
    al = a[:, :, 3]
    v = np.maximum(np.maximum(r, g), b)
    mn = np.minimum(np.minimum(r, g), b)
    rb = r - b
    gb = g - b
    sat = (v - mn) / np.maximum(v, 1)

    mat = np.full(r.shape, -1, np.int16)
    # order matters: darkest first, then strongly warm, then warm-pale, then hat
    mat[v < 78] = MATS.index("dark")
    warm = (mat < 0) & (rb > 42) & (gb > 12)
    mat[warm & (rb > 62) & (v > 150) & (sat > 0.30)] = MATS.index("gold")
    mat[warm & (mat < 0)] = MATS.index("hair")
    mid = (mat < 0) & (rb > 16) & (rb <= 42) & (v > 190) & (sat < 0.30)
    mat[mid] = MATS.index("skin")
    mat[(mat < 0) & (v > 175)] = MATS.index("hat")
    mat[(mat < 0) & (v <= 175)] = MATS.index("hair")
    mat[al < 100] = -1
    return mat


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", default="evidence/head-review/port-head-raw.png")
    ap.add_argument("--out", default="evidence/head-review/head-materials.png")
    ap.add_argument("--scale", type=int, default=3)
    args = ap.parse_args()
    im = Image.open(args.src).convert("RGBA")
    a = np.asarray(im)
    mat = classify(a)
    out = np.zeros((a.shape[0], a.shape[1], 4), np.uint8)
    for i, name in enumerate(MATS):
        m = mat == i
        out[m, :3] = SHOW[name]
        out[m, 3] = 255
    img = Image.fromarray(out, "RGBA")
    bg = Image.new("RGBA", img.size, (255, 255, 255, 255))
    bg.alpha_composite(img)
    bg.convert("RGB").resize((img.width * args.scale, img.height * args.scale), Image.NEAREST).save(args.out)
    for i, name in enumerate(MATS):
        print(f"{name:5s} {(mat == i).sum():6d}")


if __name__ == "__main__":
    main()
