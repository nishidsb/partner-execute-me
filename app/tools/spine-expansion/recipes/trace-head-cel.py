#!/usr/bin/env python3
"""Trace the official left-profile head at sprite resolution.

Route: official geometry supplies the shapes, the sprite supplies the finish.

    material rules -> geometric priors (cap band / eye socket / ear / mouth box)
    -> per-component Moore contour -> Chaikin -> flat fill at 4x supersample
    -> two-tone shadow blocks -> 1.4px line -> BOX downsample

The priors exist because pure colour rules cannot separate three things:
  * the cap's shaded front reads as hair (same value range),
  * the eye is a dark red pocket that reads as hair,
  * the ear is a pale warm island split by hair strands.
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
    "eye": (112, 56, 50),
    "eyehi": (252, 245, 240),
    "face": (110, 70, 58),
}
SHADE = {
    "hair": (146, 105, 82),
    "skin": (238, 194, 176),
    "hat": (216, 213, 207),
}
ORDER = ["hair", "skin", "hat", "band", "gold", "eye", "eyehi", "face"]

# raw-crop coordinates measured off evidence/head-review/face-grid-8x.png
EYE_BOX = (56, 122, 82, 156)
EAR_BOX = (97, 118, 123, 161)
FACE_BOX = (52, 146, 84, 197)


def boxmask(shape, box):
    y0, x0, y1, x1 = box[1], box[0], box[3], box[2]
    m = np.zeros(shape, bool)
    m[y0:y1 + 1, x0:x1 + 1] = True
    return m


def classify(a, use_priors=True):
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
    return lab, v, sat, rb


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--line", type=float, default=1.4)
    ap.add_argument("--shadow", type=float, default=0.38, help="quantile that becomes the shade tone")
    ap.add_argument("--no-priors", action="store_true")
    ap.add_argument("--out", default="evidence/head-review/head-cel-trace.png")
    args = ap.parse_args()

    src = np.asarray(Image.open("evidence/head-review/port-head-raw.png").convert("RGBA"))
    a = src.copy()
    sh = a.shape[:2]
    yy = np.arange(sh[0])[:, None]
    xx = np.arange(sh[1])[None, :]
    a[(yy > 168) & ((xx < 92) | (xx > 128)), 3] = 0
    a[186:, :, 3] = 0

    lab, v, sat, rb = classify(a)
    solid = a[:, :, 3] > 120
    lab[~solid] = ""

    if not args.no_priors:
        # --- prior 1: the black cap band divides crown from hair ---------------
        band_pts = [(70, 66), (86, 73), (102, 84), (118, 97), (132, 112), (143, 129), (150, 147)]
        bx = np.array([p[0] for p in band_pts], np.float32)
        by = np.array([p[1] for p in band_pts], np.float32)
        cols = np.arange(sh[1])
        band_y = np.interp(cols, bx, by)
        slope = (by[-1] - by[0]) / (bx[-1] - bx[0])
        band_y = np.where(cols < bx[0], band_y + slope * (cols - bx[0]), band_y)
        band_y = np.where(cols > bx[-1], band_y + slope * (cols - bx[-1]), band_y)
        above = yy < (band_y[None, :] - 1.5)
        lab[above & solid & (v > 148) & (sat < 0.33)] = "hat"
        lab[above & solid & (v <= 148) & (v > 55) & (sat < 0.30)] = "hat"

        # --- prior 2: eye socket -------------------------------------------------
        eye = boxmask(sh, EYE_BOX)
        lab[eye & solid & (v < 140) & (rb > 16) & (lab != "band")] = "eye"
        lab[eye & solid & (v >= 196) & (sat < 0.22)] = "eyehi"

        # --- prior 3: ear island -------------------------------------------------
        ear = boxmask(sh, EAR_BOX)
        lab[ear & solid & (v > 172) & (rb > 26)] = "skin"

        # --- prior 4: mouth / chin line keeps its own tone, not hair ------------
        face = boxmask(sh, FACE_BOX)
        lab[face & solid & (v < 152) & (rb > 22) & (lab != "eye")] = "face"

    lab = majority(lab, 2)

    x0, y0, x1, y1 = BOX
    W, H = int((x1 - x0) * SUP), int((y1 - y0) * SUP)
    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    def m(p):
        return ((p[0] * S + DX - x0) * SUP, (p[1] * S + DY - y0) * SUP)

    def shape(mask, fill, line_w=None, smooth=2):
        c = trace(mask)
        if len(c) < 8:
            return
        pts = [m(p) for p in chaikin(c, smooth)]
        d.polygon(pts, fill=fill + (255,))
        if line_w:
            d.line(pts + [pts[0]], fill=LINE + (255,), width=max(1, int(line_w * SUP)), joint="curve")

    MINPX = {"hair": 120, "skin": 60, "hat": 120, "band": 26, "gold": 16,
             "eye": 14, "eyehi": 8, "face": 8}

    # shading masks: blur first so the threshold cuts blocks, not noise
    vs_img = Image.fromarray(np.clip(v, 0, 255).astype(np.uint8), "L").filter(ImageFilter.GaussianBlur(2.2))
    vsoft = np.asarray(vs_img).astype(np.float32)

    for name in ORDER:
        parts = components(lab == name, min_px=MINPX[name])
        for mask in parts:
            shape(mask, COL[name], args.line)

    # shade blocks inside the three big materials
    for name in ("hat", "hair", "skin"):
        for mask in components(lab == name, min_px=MINPX[name]):
            vals = vsoft[mask]
            if len(vals) < 40:
                continue
            thr = np.quantile(vals, args.shadow)
            dark = mask & (vsoft <= thr)
            dark = foreground(dark)
            if dark.sum() < 30:
                continue
            shape(dark, SHADE[name], None, smooth=2)

    out = img.resize((W // SUP, H // SUP), Image.BOX)
    out.save(args.out)
    print("saved", args.out, out.size)


def foreground(mask, rounds=1):
    """Drop specks: keep a pixel only if its 3x3 neighbourhood is mostly set."""
    h, w = mask.shape
    out = mask.copy()
    for _ in range(rounds):
        p = np.pad(out.astype(np.int16), 1)
        acc = np.zeros((h, w), np.int16)
        for dy in range(3):
            for dx in range(3):
                acc += p[dy:dy + h, dx:dx + w]
        out = mask & (acc >= 3)
    return out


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


def chaikin(pts, n=2):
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


if __name__ == "__main__":
    main()
