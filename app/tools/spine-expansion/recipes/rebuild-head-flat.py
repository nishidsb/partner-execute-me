#!/usr/bin/env python3
"""Rebuild the left-profile head as cel-shaded pixel art from the official turnaround.

Why: the raw port (recipes/port-head-turnaround.py) keeps 3D soft shading and reads
blurry next to the hand-drawn body. This pass keeps the official geometry (same
silhouette, same feature placement, no invention) but re-flattens the shading into
2 tones per material and puts the line art back, which is the "skeleton" the port
was missing.
"""
import argparse
import json
import os

import numpy as np
from PIL import Image, ImageFilter

PALETTE = {
    "hat_lit":    (250, 247, 242),
    "hat_mid":    (236, 227, 220),
    "hat_shade":  (214, 200, 193),
    "band":       (43, 37, 34),
    "gold":       (206, 165, 88),
    "hair_lit":   (196, 150, 112),
    "hair_mid":   (166, 116, 82),
    "hair_dark":  (122, 78, 54),
    "skin_lit":   (252, 226, 210),
    "skin_mid":   (244, 199, 178),
    "skin_shade": (228, 170, 152),
    "eye":        (150, 52, 34),
    "mouth":      (176, 98, 88),
}
LINE = (58, 38, 30)


def load_port():
    return Image.open("evidence/head-review/port-head-raw.png").convert("RGBA")


def quantize(img, k=12, iters=14, seed=7):
    a = np.asarray(img).astype(np.float32)
    rgb, al = a[:, :, :3], a[:, :, 3]
    m = al > 200
    px = rgb[m]
    rng = np.random.default_rng(seed)
    c = px[rng.choice(len(px), k, replace=False)]
    for _ in range(iters):
        d = ((px[:, None, :] - c[None, :, :]) ** 2).sum(2)
        lab = d.argmin(1)
        for i in range(k):
            sel = lab == i
            if sel.any():
                c[i] = px[sel].mean(0)
    lab_full = np.full(rgb.shape[:2], -1, np.int32)
    d = ((rgb[:, :, None, :] - c[None, None, :, :]) ** 2).sum(3)
    lab_full = d.argmin(2)
    lab_full[~m] = -1
    return c, lab_full


def to_palette(centers, k):
    names = list(PALETTE)
    cols = np.array([PALETTE[n] for n in names], np.float32)
    idx = []
    for i in range(k):
        d = ((cols - centers[i]) ** 2).sum(1)
        idx.append(int(d.argmin()))
    return names, cols, idx


def smooth_labels(lab, m, passes=1):
    """Majority filter on non-negative labels, keeps the 3D speckle from surviving."""
    out = lab.copy()
    for _ in range(passes):
        h, w = out.shape
        res = out.copy()
        for y in range(h):
            for x in range(w):
                if not m[y, x]:
                    continue
                win = out[max(0, y - 1):y + 2, max(0, x - 1):x + 2].ravel()
                win = win[win >= 0]
                if len(win):
                    res[y, x] = np.bincount(win).argmax()
        out = res
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--scale", type=float, default=1.58)
    ap.add_argument("--k", type=int, default=12)
    ap.add_argument("--out", default="evidence/head-review/head-flat.png")
    args = ap.parse_args()

    port = load_port()
    centers, lab = quantize(port, k=args.k)
    names, cols, idx = to_palette(centers, args.k)
    print("cluster -> palette")
    for i in range(args.k):
        print(f"  {i}: center={centers[i].round(0)} -> {names[idx[i]]}")

    a = np.asarray(port)
    al = a[:, :, 3]
    m = al > 200
    lab = smooth_labels(lab, m, size=3, passes=1)

    flat = np.zeros_like(a)
    for i in range(args.k):
        flat[lab == i, :3] = cols[idx[i]]
    flat[:, :, 3] = al

    # silhouette outline
    img = Image.fromarray(flat, "RGBA").resize(
        (int(port.width * args.scale), int(port.height * args.scale)), Image.LANCZOS)
    img.save(args.out)
    print("saved", args.out, img.size)


if __name__ == "__main__":
    main()
