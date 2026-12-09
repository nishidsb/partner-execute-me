#!/usr/bin/env python3
"""Trace the official left-profile head into flat colour blocks + line art.

The ported 3D head is correct in structure but soft. This pass keeps its
geometry exactly (no invention) and re-renders it flat:
  materials -> cleaned label map -> flat fills -> contour strokes.
"""
import argparse
from collections import deque

import numpy as np
from PIL import Image, ImageFilter

FLAT = {
    0: (242, 240, 236),  # hat
    1: (167, 126, 102),  # hair
    2: (249, 217, 198),  # skin
    3: (56, 39, 30),     # band / dark
    4: (203, 176, 132),  # gold
}
SHADE = {
    0: (216, 210, 203),
    1: (132, 91, 72),
    2: (236, 190, 172),
    3: (56, 39, 30),
    4: (166, 132, 86),
}
LINE = (58, 38, 30)
NAMES = ["hat", "hair", "skin", "dark", "gold"]


def classify(a):
    r = a[:, :, 0].astype(np.int16)
    g = a[:, :, 1].astype(np.int16)
    b = a[:, :, 2].astype(np.int16)
    v = np.maximum(np.maximum(r, g), b)
    mn = np.minimum(np.minimum(r, g), b)
    rb, gb = r - b, g - b
    sat = (v - mn) / np.maximum(v, 1)
    mat = np.full(r.shape, -1, np.int16)
    mat[v < 72] = 3
    warm = (mat < 0) & (rb > 30) & (gb > 8)
    mat[warm & (rb > 55) & (gb > 58) & (v > 150)] = 4
    mat[warm & (mat < 0)] = 1
    mat[(mat < 0) & (rb > 12) & (rb <= 30) & (v > 185) & (sat < 0.32)] = 2
    mat[(mat < 0) & (v > 170)] = 0
    mat[(mat < 0) & (v <= 170)] = 1
    return mat


def majority(lab, passes):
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


def drop_small(lab, min_px=40):
    h, w = lab.shape
    out = lab.copy()
    seen = np.zeros((h, w), bool)
    for y in range(h):
        for x in range(w):
            if seen[y, x]:
                continue
            v = lab[y, x]
            q = deque([(y, x)])
            seen[y, x] = True
            comp = []
            while q:
                cy, cx = q.popleft()
                comp.append((cy, cx))
                for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                    ny, nx = cy + dy, cx + dx
                    if 0 <= ny < h and 0 <= nx < w and not seen[ny, nx] and lab[ny, nx] == v:
                        seen[ny, nx] = True
                        q.append((ny, nx))
            if len(comp) < min_px:
                for cy, cx in comp:
                    nb = []
                    for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                        ny, nx = cy + dy, cx + dx
                        if 0 <= ny < h and 0 <= nx < w and lab[ny, nx] != v:
                            nb.append(lab[ny, nx])
                    if nb:
                        out[cy, cx] = max(set(nb), key=nb.count)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", default="evidence/head-review/port-head-raw.png")
    ap.add_argument("--scale", type=float, default=1.71)
    ap.add_argument("--ss", type=int, default=4)
    ap.add_argument("--cut", type=int, default=200)
    ap.add_argument("--out", default="evidence/head-review/head-flat2.png")
    args = ap.parse_args()

    a = np.asarray(Image.open(args.src).convert("RGBA")).copy()
    yy = np.arange(a.shape[0])[:, None]
    xx = np.arange(a.shape[1])[None, :]
    a[(yy > 178) & ((xx < 78) | (xx > 150)), 3] = 0
    a[args.cut:, :, 3] = 0
    al = a[:, :, 3] > 120
    er = al & np.roll(al, 1, 0) & np.roll(al, -1, 0) & np.roll(al, 1, 1) & np.roll(al, -1, 1)
    a[:, :, 3] = np.where(er, 255, 0)

    mat = classify(a)
    mat[~er] = -1
    mat = majority(mat, 2)
    mat = drop_small(mat, 30)
    mat = majority(mat, 1)
    mat[~er] = -1

    lum = np.asarray(Image.fromarray(
        np.clip(a[:, :, 0] * .3 + a[:, :, 1] * .6 + a[:, :, 2] * .1, 0, 255).astype(np.uint8), "L"
    ).filter(ImageFilter.GaussianBlur(2.6))).astype(np.float32)
    shade = np.zeros(mat.shape, bool)
    for i in range(5):
        m = mat == i
        if m.sum() < 60:
            continue
        thr = lum[m].mean() - 0.15 * lum[m].std()
        shade |= m & (lum < thr)

    tw, th = int(round(a.shape[1] * args.scale * args.ss)), int(round(a.shape[0] * args.scale * args.ss))
    key = np.where(mat < 0, 0, mat).astype(np.int16) * 2 + shade.astype(np.int16)
    kimg = Image.fromarray(np.clip(key, 0, 255).astype(np.uint8), "L").resize((tw, th), Image.NEAREST)
    key = np.asarray(kimg).astype(np.int32)
    key = majority(np.where(key >= 0, key, 0), 1)
    k_shade = key % 2 == 1
    k_mat = key // 2
    er2 = np.asarray(Image.fromarray((er * 255).astype(np.uint8), "L").resize((tw, th), Image.NEAREST)) > 0
    k_mat[~er2] = 0

    alpha = np.asarray(Image.fromarray(a[:, :, 3], "L").resize((tw, th), Image.LANCZOS)).astype(np.float32) / 255
    inside = alpha > 0.5

    rgb = np.zeros((th, tw, 3), np.uint8)
    for i in range(5):
        m = (k_mat == i) & inside
        rgb[m & ~k_shade] = FLAT[i]
        rgb[m & k_shade] = SHADE[i]

    edge = np.zeros((th, tw), bool)
    for dy, dx in ((0, 1), (1, 0)):
        a1, b1 = k_mat[: th - dy, : tw - dx], k_mat[dy:, dx:]
        edge[: th - dy, : tw - dx] |= (a1 != b1)
    sil = inside & ~(np.roll(inside, 1, 0) & np.roll(inside, -1, 0) & np.roll(inside, 1, 1) & np.roll(inside, -1, 1))
    edge |= sil
    lw = args.ss + 1 if args.ss % 2 == 0 else args.ss
    e = Image.fromarray((edge * 255).astype(np.uint8), "L").filter(ImageFilter.MaxFilter(lw))
    edge = np.asarray(e) > 0

    out = np.zeros((th, tw, 4), np.uint8)
    out[:, :, :3] = rgb
    out[edge & inside, :3] = LINE
    out[:, :, 3] = (np.clip((alpha - 0.5) / 0.4, 0, 1) * 255).astype(np.uint8)
    out[~inside] = 0
    img = Image.fromarray(out, "RGBA").resize((tw // args.ss, th // args.ss), Image.BOX)
    img.save(args.out)
    print("saved", args.out, img.size)
    for i, n in enumerate(NAMES):
        print(f"  {n:5s} {int((k_mat == i).sum())}")


if __name__ == "__main__":
    main()
