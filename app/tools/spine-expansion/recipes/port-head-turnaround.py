#!/usr/bin/env python3
"""Port the official left-profile head from model-turnaround.jpg into side-L-standing.

Route change (user directive 2026-11-19):
  stop hand-drawing the head; take the official 3D turnaround head, decompose,
  and only supply what it lacks (skeleton + line art).

Landmarks measured on 1600x900 turnaround, figure 4 (facing left):
  bow tip y33  crown y57  eye y135  nose x45 y148  chin y172  hair back x168
Target sprite landmarks (961x1439, face left):
  crown y50  eye y172  nose x355 y205  chin y232  hair back x570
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
    bg = (b - r) > 22  # page background is blue: b-r ~ +45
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
    alpha = (mask * 255).astype(np.uint8)
    rgba = np.dstack([sub.astype(np.uint8), alpha])
    return Image.fromarray(rgba, "RGBA")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--scale", type=float, default=1.58)
    ap.add_argument("--dx", type=float, default=284)
    ap.add_argument("--dy", type=float, default=-40)
    ap.add_argument("--cut", type=float, default=195, help="ported y where the paste ends")
    ap.add_argument("--feather", type=float, default=10)
    ap.add_argument("--erase-ymax", type=int, default=270)
    ap.add_argument("--erase-x0", type=int, default=318)
    ap.add_argument("--erase-x1", type=int, default=602)
    ap.add_argument("--out", default="derived/casual-multiview-sitstand/p1b-part-rebuild/side-L-standing-headport.png")
    args = ap.parse_args()

    base = Image.open(TARGET).convert("RGBA")
    head = extract_head()

    # crop the paste block: everything above the cut
    head = head.crop((0, 0, head.width, int(round(args.cut))))
    sw = max(1, int(round(head.width * args.scale)))
    sh = max(1, int(round(head.height * args.scale)))
    head = head.resize((sw, sh), Image.LANCZOS)

    # feather the bottom edge so the cut is not a hard line
    a = np.asarray(head).astype(np.float32)
    if args.feather > 0:
        ramp = np.clip((sh - np.arange(sh)) / args.feather, 0, 1)[:, None]
        a[:, :, 3] *= ramp
    head = Image.fromarray(np.clip(a, 0, 255).astype(np.uint8), "RGBA")

    out = base.copy()
    pa = np.asarray(out).copy()
    ex0, ex1 = args.erase_x0, args.erase_x1
    pa[: args.erase_ymax, ex0:ex1, 3] = 0
    out = Image.fromarray(pa, "RGBA")
    out.alpha_composite(head, (int(round(args.dx)), int(round(args.dy))))
    out.save(args.out)
    print("saved", args.out, out.size)


if __name__ == "__main__":
    main()
