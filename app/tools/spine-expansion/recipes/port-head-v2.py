#!/usr/bin/env python3
"""Port the official left-profile head onto side-L-standing (v2: neck hand-off).

v1 pasted the whole head+neck, leaving a white collar stump floating above the
shoulder. v2 cuts the port at chin level and hands the neck back to the sprite's
own neck + choker, which already sits at the right place.
"""
import argparse
from collections import deque

import numpy as np
from PIL import Image, ImageFilter

SRC = "references/ryza3-official/model-turnaround.jpg"
TARGET = "derived/casual-multiview-sitstand/artwork/side-L-standing.png"


def extract_head(x0=1255, y0=25, x1=1445, y1=290):
    im = Image.open(SRC).convert("RGB")
    sub = np.asarray(im.crop((x0, y0, x1, y1))).astype(np.int16)
    r, b = sub[:, :, 0], sub[:, :, 2]
    bg = (b - r) > 22
    h, w = bg.shape
    seen = np.zeros((h, w), bool)
    q = deque()
    for x in range(w):
        for y in (0, h - 1):
            if bg[y, x] and not seen[y, x]:
                seen[y, x] = True
                q.append((y, x))
    for y in range(h):
        for x in (0, w - 1):
            if bg[y, x] and not seen[y, x]:
                seen[y, x] = True
                q.append((y, x))
    while q:
        y, x = q.popleft()
        for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            ny, nx = y + dy, x + dx
            if 0 <= ny < h and 0 <= nx < w and bg[ny, nx] and not seen[ny, nx]:
                seen[ny, nx] = True
                q.append((ny, nx))
    char = ~seen
    lbl = np.zeros((h, w), np.int32)
    cur = 0
    best = (0, 0)
    for y in range(h):
        for x in range(w):
            if char[y, x] and lbl[y, x] == 0:
                cur += 1
                c = 0
                dq = deque([(y, x)])
                lbl[y, x] = cur
                while dq:
                    cy, cx = dq.popleft()
                    c += 1
                    for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                        ny, nx = cy + dy, cx + dx
                        if 0 <= ny < h and 0 <= nx < w and char[ny, nx] and lbl[ny, nx] == 0:
                            lbl[ny, nx] = cur
                            dq.append((ny, nx))
                if c > best[0]:
                    best = (c, cur)
    mask = lbl == best[1]
    rgba = np.dstack([sub.astype(np.uint8), (mask * 255).astype(np.uint8)])
    return Image.fromarray(rgba, "RGBA")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--scale", type=float, default=1.58)
    ap.add_argument("--dx", type=float, default=284)
    ap.add_argument("--dy", type=float, default=-40)
    ap.add_argument("--cut", type=float, default=181)
    ap.add_argument("--feather", type=float, default=9)
    ap.add_argument("--erase-ymax", type=int, default=248)
    ap.add_argument("--erase-x0", type=int, default=316)
    ap.add_argument("--erase-x1", type=int, default=604)
    ap.add_argument("--neck", type=str, default="392,248,478,300", help="x0,y0,x1,y1 restored from source")
    ap.add_argument("--out", default="evidence/head-review/port-v2.png")
    args = ap.parse_args()

    base = Image.open(TARGET).convert("RGBA")
    head = extract_head().crop((0, 0, 190, int(round(args.cut))))
    head = head.resize((int(round(head.width * args.scale)), int(round(head.height * args.scale))),
                       Image.LANCZOS)
    a = np.asarray(head).astype(np.float32)
    ramp = np.clip((a.shape[0] - np.arange(a.shape[0])) / args.feather, 0, 1)[:, None]
    a[:, :, 3] *= ramp
    head = Image.fromarray(np.clip(a, 0, 255).astype(np.uint8), "RGBA")

    out = base.copy()
    pa = np.asarray(out).copy()
    pa[: args.erase_ymax, args.erase_x0:args.erase_x1, 3] = 0
    out = Image.fromarray(pa, "RGBA")
    out.alpha_composite(head, (int(round(args.dx)), int(round(args.dy))))

    if args.neck:
        x0, y0, x1, y1 = [int(v) for v in args.neck.split(",")]
        neck = base.crop((x0, y0, x1, y1))
        na = np.asarray(neck).astype(np.float32)
        ramp2 = np.clip(np.arange(na.shape[0]) / 8.0, 0, 1)[:, None]
        na[:, :, 3] *= ramp2
        neck = Image.fromarray(np.clip(na, 0, 255).astype(np.uint8), "RGBA")
        out.alpha_composite(neck, (x0, y0))

    out.save(args.out)
    print("saved", args.out)


if __name__ == "__main__":
    main()
