#!/usr/bin/env python3
"""Vector-trace the official head: material masks -> smooth contours -> flat fills.

Same route as trace-head.py (official geometry, sprite-resolution finish) but the
shapes come from the official pixel masks instead of typed coordinates, so the
silhouette and the band line are exact rather than guessed.
"""
import argparse
from collections import deque

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

S, DX, DY = 1.8, 274.0, -76.0
SUP = 4
BOX = (336, -12, 604, 300)
LINE = (58, 38, 30)
COL = {
    "hair": (170, 129, 104),
    "skin": (250, 220, 202),
    "hat": (243, 241, 237),
    "band": (56, 39, 30),
    "gold": (206, 168, 100),
}
ORDER = ["hair", "skin", "hat", "band", "gold"]


def classify(a):
    r = a[:, :, 0].astype(np.int16)
    g = a[:, :, 1].astype(np.int16)
    b = a[:, :, 2].astype(np.int16)
    v = np.maximum(np.maximum(r, g), b)
    mn = np.minimum(np.minimum(r, g), b)
    rb, gb = r - b, g - b
    sat = (v - mn) / np.maximum(v, 1)
    lab = np.full(r.shape, "", dtype=object)
    lab[:] = ""
    lab[v < 72] = "band"
    warm = (lab == "") & (rb > 30) & (gb > 8)
    lab[warm & (rb > 55) & (gb > 58) & (v > 150)] = "gold"
    lab[warm & (lab == "")] = "hair"
    lab[(lab == "") & (rb > 12) & (rb <= 30) & (v > 185) & (sat < 0.32)] = "skin"
    lab[(lab == "") & (v > 170)] = "hat"
    lab[(lab == "") & (v <= 170)] = "hair"
    return lab


def majority(lab, passes=2):
    out = lab.copy()
    for _ in range(passes):
        h, w = out.shape
        res = out.copy()
        for y in range(h):
            for x in range(w):
                win = out[max(0, y - 1):y + 2, max(0, x - 1):x + 2].ravel()
                vals, cnt = np.unique(win, return_counts=True)
                res[y, x] = vals[cnt.argmax()]
        out = res
    return out


def components(mask, min_px=60):
    h, w = mask.shape
    seen = np.zeros((h, w), bool)
    comps = []
    for y in range(h):
        for x in range(w):
            if mask[y, x] and not seen[y, x]:
                q = deque([(y, x)])
                seen[y, x] = True
                cur = []
                while q:
                    cy, cx = q.popleft()
                    cur.append((cy, cx))
                    for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                        ny, nx = cy + dy, cx + dx
                        if 0 <= ny < h and 0 <= nx < w and mask[ny, nx] and not seen[ny, nx]:
                            seen[ny, nx] = True
                            q.append((ny, nx))
                if len(cur) >= min_px:
                    comps.append(cur)
    comps.sort(key=len, reverse=True)
    outs = []
    for c in comps:
        m = np.zeros_like(mask)
        for cy, cx in c:
            m[cy, cx] = True
        outs.append(m)
    return outs


def trace(mask):
    """Moore-neighbour boundary walk, returns an ordered list of (x, y)."""
    h, w = mask.shape
    ys, xs = np.where(mask)
    if len(xs) == 0:
        return []
    sx, sy = xs[0], ys[0]
    nbr = [(-1, 0), (-1, 1), (0, 1), (1, 1), (1, 0), (1, -1), (0, -1), (-1, -1)]
    contour = [(sx, sy)]
    cur = (sx, sy)
    backtrack = 0
    for _ in range(20000):
        found = False
        for i in range(8):
            d = (backtrack + i) % 8
            nx, ny = cur[0] + nbr[d][0], cur[1] + nbr[d][1]
            if 0 <= nx < w and 0 <= ny < h and mask[ny, nx]:
                contour.append((nx, ny))
                backtrack = (d + 5) % 8
                cur = (nx, ny)
                found = True
                break
        if not found:
            break
        if cur == (sx, sy) and len(contour) > 3:
            break
    return contour


def chaikin(pts, n=2, closed=True):
    p = [tuple(map(float, q)) for q in pts]
    for _ in range(n):
        out = []
        for i in range(len(p)):
            a = p[i]
            b = p[(i + 1) % len(p)]
            out.append((0.75 * a[0] + 0.25 * b[0], 0.75 * a[1] + 0.25 * b[1]))
            out.append((0.25 * a[0] + 0.75 * b[0], 0.25 * a[1] + 0.75 * b[1]))
        p = out
    return p


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--line", type=float, default=1.4)
    ap.add_argument("--out", default="evidence/head-review/head-vector.png")
    args = ap.parse_args()

    src = np.asarray(Image.open("evidence/head-review/port-head-raw.png").convert("RGBA"))
    a = src.copy()
    yy = np.arange(a.shape[0])[:, None]
    xx = np.arange(a.shape[1])[None, :]
    a[(yy > 168) & ((xx < 92) | (xx > 128)), 3] = 0
    a[186:, :, 3] = 0
    lab = classify(a)
    lab[a[:, :, 3] < 120] = ""

    # geometric prior: the black band divides the head into a cap side (above)
    # and a hair/face side (below). Without it the cap's shaded front gets
    # classified as hair and the beret disappears.
    band_pts = [(70, 66), (86, 73), (102, 84), (118, 97), (132, 112), (143, 129), (150, 147)]
    bx = np.array([p[0] for p in band_pts], np.float32)
    by = np.array([p[1] for p in band_pts], np.float32)
    cols = np.arange(a.shape[1])
    band_y = np.interp(cols, bx, by)
    slope = (by[-1] - by[0]) / (bx[-1] - bx[0])
    band_y = np.where(cols < bx[0], band_y + slope * (cols - bx[0]), band_y)
    band_y = np.where(cols > bx[-1], band_y + slope * (cols - bx[-1]), band_y)
    above = yy < (band_y[None, :] - 1.5)
    r = a[:, :, 0].astype(np.int16); g = a[:, :, 1].astype(np.int16); b = a[:, :, 2].astype(np.int16)
    v = np.maximum(np.maximum(r, g), b)
    mn = np.minimum(np.minimum(r, g), b)
    sat = (v - mn) / np.maximum(v, 1)
    solid = a[:, :, 3] > 120
    cap = above & solid & (v > 148) & (sat < 0.33)
    lab[cap] = "hat"
    band_zone = above & (v <= 148) & (v > 55)
    lab[band_zone & solid & (sat < 0.30)] = "hat"
    lab = majority(lab, 2)

    x0, y0, x1, y1 = BOX
    W, H = int((x1 - x0) * SUP), int((y1 - y0) * SUP)
    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    def m(p):
        return ((p[0] * S + DX - x0) * SUP, (p[1] * S + DY - y0) * SUP)

    MINPX = {"hair": 120, "skin": 70, "hat": 120, "band": 30, "gold": 18}
    for name in ORDER:
        parts = components(lab == name, min_px=MINPX[name])
        for k, mask in enumerate(parts):
            c = trace(mask)
            if len(c) < 8:
                continue
            poly = chaikin(c, 2)
            pts = [m(p) for p in poly]
            d.polygon(pts, fill=COL[name] + (255,))
            d.line(pts + [pts[0]], fill=LINE + (255,), width=max(1, int(args.line * SUP)), joint="curve")
        print(name, len(parts))

    out = img.resize((W // SUP, H // SUP), Image.BOX)
    out.save(args.out)
    print("saved", args.out, out.size)


if __name__ == "__main__":
    main()
