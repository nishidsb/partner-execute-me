#!/usr/bin/env python3
"""Render the ported official head as a cel-shaded sprite head.

Geometry and shading blocks come from the official turnaround; the palette, the
two-tone split and the line art come from the sprite, so the head belongs to the
same drawing as the body instead of looking like a pasted 3D render.
"""
import argparse

import numpy as np
from PIL import Image, ImageFilter

PAL = {
    "hat":  [(241, 239, 235), (217, 212, 205)],
    "hair": [(176, 134, 106), (137, 95, 75), (96, 67, 53)],
    "skin": [(250, 219, 201), (236, 192, 173)],
    "dark": [(56, 39, 30)],
    "gold": [(214, 176, 108), (176, 136, 74)],
}
LINE = (58, 38, 30)

MATS = ["hat", "hair", "skin", "dark", "gold"]


def clean_port(path, cut_y):
    a = np.asarray(Image.open(path).convert("RGBA")).copy()
    a[cut_y:, :, 3] = 0
    a[55:102, 144:190, 3] = 0  # cap tail
    al = a[:, :, 3] > 128
    er = al & np.roll(al, 1, 0) & np.roll(al, -1, 0) & np.roll(al, 1, 1) & np.roll(al, -1, 1)
    a[:, :, 3] = np.where(er, a[:, :, 3], 0)
    return a


def classify(a):
    r = a[:, :, 0].astype(np.int16)
    g = a[:, :, 1].astype(np.int16)
    b = a[:, :, 2].astype(np.int16)
    al = a[:, :, 3]
    v = np.maximum(np.maximum(r, g), b)
    mn = np.minimum(np.minimum(r, g), b)
    rb, gb = r - b, g - b
    sat = (v - mn) / np.maximum(v, 1)

    mat = np.full(r.shape, -1, np.int16)
    mat[v < 78] = 3  # dark
    warm = (mat < 0) & (rb > 30) & (gb > 8)
    gold = warm & (rb > 55) & (gb > 58) & (v > 150)
    mat[gold] = 4
    mat[warm & (mat < 0)] = 1  # hair
    skin = (mat < 0) & (rb > 12) & (rb <= 30) & (v > 185) & (sat < 0.32)
    mat[skin] = 2
    mat[(mat < 0) & (v > 170)] = 0  # hat
    mat[(mat < 0) & (v <= 170)] = 1
    mat[al < 100] = -1
    return mat


def majority(lab, passes=1):
    out = lab.copy()
    for _ in range(passes):
        h, w = out.shape
        res = out.copy()
        for y in range(h):
            for x in range(w):
                win = out[max(0, y - 1):y + 2, max(0, x - 1):x + 2].ravel()
                win = win[win >= 0]
                if len(win):
                    res[y, x] = np.bincount(win).argmax()
        out = res
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", default="evidence/head-review/port-head-raw.png")
    ap.add_argument("--scale", type=float, default=1.71)
    ap.add_argument("--ss", type=int, default=3)
    ap.add_argument("--cut", type=int, default=184)
    ap.add_argument("--shade", type=float, default=0.55, help="tone split, in std units below mean")
    ap.add_argument("--line", type=float, default=0.75)
    ap.add_argument("--out", default="evidence/head-review/head-cel2.png")
    args = ap.parse_args()

    a = clean_port(args.src, args.cut)
    mat = classify(a)
    majority_lab = majority(mat, 2)
    mat = np.where(a[:, :, 3] > 100, majority_lab, -1)

    lum = (a[:, :, 0] * 0.3 + a[:, :, 1] * 0.6 + a[:, :, 2] * 0.1)
    lum_img = Image.fromarray(np.clip(lum, 0, 255).astype(np.uint8), "L").filter(ImageFilter.GaussianBlur(1.2))
    lum = np.asarray(lum_img).astype(np.float32)

    # per material: 3 tones for hair, 2 for the rest, split on blurred luminance
    tone = np.zeros_like(mat)
    for i, name in enumerate(MATS):
        m = mat == i
        if not m.any():
            continue
        vals = lum[m]
        mu, sd = vals.mean(), vals.std() + 1e-6
        n = len(PAL[name])
        if n == 1:
            tone[m] = 0
            continue
        thr = mu - args.shade * sd
        hi = m & (lum >= thr)
        lo = m & (lum < thr)
        tone[hi] = 0
        tone[lo] = n - 1
        if n == 3:
            thr2 = mu + 0.9 * sd
            tone[m & (lum >= thr2)] = 0
            tone[lo] = 2
            tone[hi & (lum < thr2)] = 1

    tw, th = int(round(a.shape[1] * args.scale * args.ss)), int(round(a.shape[0] * args.scale * args.ss))
    key = (mat.astype(np.int16) * 8 + tone.astype(np.int16) + 1)  # mat -1 -> offset 1
    key_img = Image.fromarray(np.clip(key, 0, 255).astype(np.uint8), "L").resize((tw, th), Image.NEAREST)
    key = np.asarray(key_img).astype(np.int32) - 1
    key = majority(key, 1)

    alpha = np.asarray(Image.fromarray(a[:, :, 3], "L").resize((tw, th), Image.LANCZOS)).astype(np.float32) / 255
    inside = alpha > 0.45

    rgb = np.zeros((th, tw, 3), np.uint8)
    for i, name in enumerate(MATS):
        for t, col in enumerate(PAL[name]):
            rgb[(key // 8 == i) & (key % 8 == t)] = col

    m2 = np.where(key >= 0, key // 8, -1)
    edge = np.zeros((th, tw), bool)
    for dy, dx in ((0, 1), (1, 0)):
        a1, b1 = m2[: th - dy, : tw - dx], m2[dy:, dx:]
        edge[: th - dy, : tw - dx] |= (a1 != b1) & (a1 >= 0) & (b1 >= 0)
    sil = inside & ~(np.roll(inside, 1, 0) & np.roll(inside, -1, 0) & np.roll(inside, 1, 1) & np.roll(inside, -1, 1))
    edge |= sil
    if args.line > 0:
        w = max(1, int(round(args.line * args.ss)))
        e = Image.fromarray((edge * 255).astype(np.uint8), "L").filter(ImageFilter.MaxFilter(2 * w + 1))
        edge = np.asarray(e) > 0

    out = np.zeros((th, tw, 4), np.uint8)
    out[:, :, :3] = rgb
    out[edge, :3] = LINE
    out[:, :, 3] = (np.clip((alpha - 0.45) / 0.35, 0, 1) * 255).astype(np.uint8)
    out[~inside, 3] = 0
    img = Image.fromarray(out, "RGBA").resize((tw // args.ss, th // args.ss), Image.BOX)
    img.save(args.out)
    print("saved", args.out, img.size, "lines", int(edge.sum()))


if __name__ == "__main__":
    main()
