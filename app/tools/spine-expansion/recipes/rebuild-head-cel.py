#!/usr/bin/env python3
"""Rebuild the left-profile head at sprite resolution from the official turnaround.

Pipeline
  1. take the clean port (evidence/head-review/port-head-raw.png), drop the cap
     tail and the shoulder/cape so only head + jaw + a stub of neck remains
  2. classify every pixel to the sprite's own cel palette (k-means on the current
     head), median-filter the label map so 3D grain cannot survive
  3. nearest-upsample the label map at 2x supersample, box-down to target scale:
     flat colours, crisp edges, no 3D gradients
  4. put the line art back: material boundaries + silhouette get a dark stroke,
     which is the part the 3D render never had
"""
import argparse
import json

import numpy as np
from PIL import Image, ImageFilter

SPRITE = "derived/casual-multiview-sitstand/artwork/side-L-standing.png"

PALETTE = [
    (241, 239, 235),  # 0 hat lit
    (228, 225, 221),  # 1 hat mid
    (217, 212, 205),  # 2 hat shade
    (167, 126, 102),  # 3 hair mid
    (137, 95, 75),    # 4 hair dark
    (96, 67, 53),     # 5 hair deep
    (56, 39, 30),     # 6 line / band
    (249, 217, 198),  # 7 skin lit
    (199, 148, 127),  # 8 skin shade
    (201, 182, 166),  # 9 metal / gold
]
MATERIAL = np.array([0, 0, 0, 1, 1, 1, 2, 3, 3, 4])  # hat hair line skin metal
LINE_COLOR = (58, 38, 30)


def clean_port(path, cut_y=184):
    im = Image.open(path).convert("RGBA")
    a = np.asarray(im).copy()
    a[cut_y:, :, 3] = 0
    # kill the cap's translucent tail at the back of the crown
    tail = (slice(55, 100), slice(146, 190))
    a[tail[0], tail[1], 3] = 0
    im = Image.fromarray(a, "RGBA")
    # erode one pixel so the JPEG background fringe is gone
    al = np.asarray(im)[:, :, 3] > 128
    er = al & np.roll(al, 1, 0) & np.roll(al, -1, 0) & np.roll(al, 1, 1) & np.roll(al, -1, 1)
    b = np.asarray(im).copy()
    b[:, :, 3] = np.where(er, b[:, :, 3], 0)
    return Image.fromarray(b, "RGBA")


def nearest_labels(rgb, palette):
    p = np.array(palette, np.float32)
    d = ((rgb[:, :, None, :].astype(np.float32) - p[None, None, :, :]) ** 2).sum(3)
    return d.argmin(2)


def median_labels(lab, passes=1):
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
    ap.add_argument("--scale", type=float, default=1.71)
    ap.add_argument("--ss", type=int, default=2)
    ap.add_argument("--line", type=float, default=1.0)
    ap.add_argument("--out", default="evidence/head-review/head-cel.png")
    ap.add_argument("--debug", action="store_true")
    args = ap.parse_args()

    port = clean_port("evidence/head-review/port-head-raw.png")
    rgb = np.asarray(port)[:, :, :3]
    al = np.asarray(port)[:, :, 3]
    lab = nearest_labels(rgb, PALETTE)
    lab = median_labels(lab, passes=2)
    lab[al < 100] = -1

    # supersampled size
    tw = int(round(port.width * args.scale * args.ss))
    th = int(round(port.height * args.scale * args.ss))
    lab_img = Image.fromarray((lab + 1).astype(np.uint8), "L").resize((tw, th), Image.NEAREST)
    lab2 = np.asarray(lab_img).astype(np.int32) - 1
    # light smoothing so the nearest-upsample staircase becomes a clean curve
    lab2 = median_labels(lab2, passes=1)

    alpha2 = np.asarray(port.split()[-1].resize((tw, th), Image.LANCZOS)).astype(np.float32) / 255.0
    inside = alpha2 > 0.5

    # material boundaries -> line art
    mat = np.where(lab2 >= 0, MATERIAL[np.clip(lab2, 0, len(MATERIAL) - 1)], -1)
    edge = np.zeros((th, tw), bool)
    for dy, dx in ((0, 1), (1, 0)):
        a1 = mat[: th - dy, : tw - dx]
        b1 = mat[dy:, dx:]
        diff = (a1 != b1) & (a1 >= 0) & (b1 >= 0)
        edge[: th - dy, : tw - dx] |= diff
    # silhouette
    sil = inside & ~(np.roll(inside, 1, 0) & np.roll(inside, -1, 0) & np.roll(inside, 1, 1) & np.roll(inside, -1, 1))
    edge |= sil

    if args.line > 0:
        w = max(1, int(round(args.line * args.ss)))
        e = Image.fromarray((edge * 255).astype(np.uint8), "L")
        e = e.filter(ImageFilter.MaxFilter(2 * w + 1))
        edge = np.asarray(e) > 0

    out = np.zeros((th, tw, 4), np.uint8)
    for i, c in enumerate(PALETTE):
        m = lab2 == i
        out[m, :3] = c
    out[edge, :3] = LINE_COLOR
    out[:, :, 3] = (np.clip(alpha2, 0, 1) * 255).astype(np.uint8)
    out[~inside, 3] = 0

    img = Image.fromarray(out, "RGBA").resize((tw // args.ss, th // args.ss), Image.BOX)
    img.save(args.out)
    print("saved", args.out, img.size)

    if args.debug:
        dbg = np.zeros((th, tw, 3), np.uint8)
        rng = np.random.default_rng(11)
        cols = rng.integers(40, 255, (len(PALETTE), 3))
        for i in range(len(PALETTE)):
            dbg[lab2 == i] = cols[i]
        dbg[edge] = (255, 0, 0)
        Image.fromarray(dbg).resize((tw // args.ss, th // args.ss), Image.NEAREST).save(
            args.out.replace(".png", "-labels.png"))


if __name__ == "__main__":
    main()
