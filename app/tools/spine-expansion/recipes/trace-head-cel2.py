#!/usr/bin/env python3
"""Trace the official left-profile head at sprite resolution.

Route: official geometry supplies the shapes, the sprite supplies the finish.

Stage A  material rules + the cap-band prior -> per-component contour -> flat fill + line.
Stage B  face details are *overlaid*, never used to re-label pixels: re-labelling
         broke the connectivity that makes stage A work (the beret fell apart).
         Eye pocket, mouth/chin line and the ear rim are traced from their own
         masks and drawn on top.
Stage C  one low-frequency shade block per material, quantile-cut after a wide
         blur so it lands as a block instead of speckle.

    4x supersample, BOX downsample.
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
    "eye": (118, 60, 52),
}
SHADE = {
    "hair": (150, 108, 84),
    "skin": (239, 196, 178),
    "hat": (219, 216, 210),
}
ORDER = ["hair", "skin", "hat", "band", "gold", "eye"]

# Hand-measured off evidence/head-review/face-grid-8x.png in the same crop space.
# The face has to be a declared region: nose and mouth shadows are the same warm
# brown as hair, so no colour rule can tell them apart. Tracing the official
# geometry means typing the geometry, not guessing it from value.
FACE_POLY = [(64, 132), (80, 134), (96, 134), (100, 152), (96, 172),
             (88, 186), (76, 192), (66, 190), (62, 182), (62, 174),
             (60, 168), (57, 160), (60, 152), (62, 142)]
EYE_POLY = [(63, 130), (79, 131), (78, 141), (72, 150), (65, 146)]
EYE_BOX = (56, 122, 82, 156)
EAR_BOX = (97, 118, 123, 161)
FACE_BOX = (52, 146, 84, 197)
EYE_COL = (118, 60, 52)
FACE_COL = (124, 76, 62)
NECK_BOX = (88, 170, 132, 186)   # x0,y0,x1,y1 -- keep the neck skin, not a white block


def boxmask(shape, box):
    x0, y0, x1, y1 = box
    m = np.zeros(shape, bool)
    m[y0:y1 + 1, x0:x1 + 1] = True
    return m


def classify(a):
    """Three-way split by (chroma sign, value).

    Measured on the official crop: the cap is *cool* white (r-b about -15), hair
    is warm 40-60, skin is warm 15-30 but bright. The old rule demanded v>185 for
    skin, which lost every shadowed part of the face to hair; the value split is
    what actually separates skin from hair.
    """
    r = a[:, :, 0].astype(np.int16)
    g = a[:, :, 1].astype(np.int16)
    b = a[:, :, 2].astype(np.int16)
    v = np.maximum(np.maximum(r, g), b)
    rb, gb = r - b, g - b
    lab = np.full(r.shape, "", dtype=object)
    lab[:] = ""
    lab[v < 78] = "band"
    cool = rb < 8
    lab[(lab == "") & cool] = "hat"
    warm = lab == ""
    lab[warm & (rb > 72) & (gb > 40) & (v > 138)] = "gold"
    lab[(lab == "") & (v >= 176) & (rb <= 34)] = "skin"
    lab[(lab == "")] = "hair"
    return lab, v, rb


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--line", type=float, default=1.3)
    ap.add_argument("--shadow", type=float, default=0.30)
    ap.add_argument("--no-shadow", action="store_true")
    ap.add_argument("--no-detail", action="store_true")
    ap.add_argument("--out", default="evidence/head-review/head-cel-a.png")
    args = ap.parse_args()

    src = np.asarray(Image.open("evidence/head-review/port-head-raw.png").convert("RGBA"))
    a = src.copy()
    sh = a.shape[:2]
    yy = np.arange(sh[0])[:, None]
    xx = np.arange(sh[1])[None, :]
    a[(yy > 168) & ((xx < 92) | (xx > 128)), 3] = 0
    a[186:, :, 3] = 0

    lab, v, rb = classify(a)
    solid = a[:, :, 3] > 120
    lab[~solid] = ""

    # the neck stub is skin, not a white block
    neck = boxmask(sh, NECK_BOX)
    lab[neck & solid] = "skin"

    # --- cap-band prior: above the band is crown, so it cannot be hair --------
    band_pts = [(70, 66), (86, 73), (102, 84), (118, 97), (132, 112), (143, 129), (150, 147)]
    bx = np.array([p[0] for p in band_pts], np.float32)
    by = np.array([p[1] for p in band_pts], np.float32)
    cols = np.arange(sh[1])
    band_y = np.interp(cols, bx, by)
    slope = (by[-1] - by[0]) / (bx[-1] - bx[0])
    band_y = np.where(cols < bx[0], band_y + slope * (cols - bx[0]), band_y)
    band_y = np.where(cols > bx[-1], band_y + slope * (cols - bx[-1]), band_y)
    above = yy < (band_y[None, :] - 1.5)
    lab[above & solid & (lab == "hair")] = "hat"
    # face and eye as declared regions
    poly = Image.new("L", (sh[1], sh[0]), 0)
    ImageDraw.Draw(poly).polygon(FACE_POLY, fill=255)
    face_reg = np.asarray(poly) > 0
    lab[face_reg & solid & (v >= 150)] = "skin"
    lab[face_reg & solid & (v < 150)] = "hair"
    poly2 = Image.new("L", (sh[1], sh[0]), 0)
    ImageDraw.Draw(poly2).polygon(EYE_POLY, fill=255)
    lab[(np.asarray(poly2) > 0) & solid] = "eye"

    # a bright hair highlight can pass the skin rule; drop skin islands too small
    # to be a cheek or an ear back to hair
    keep = np.zeros(sh, bool)
    for c in components(lab == "skin", min_px=45):
        keep |= c
    lab[(lab == "skin") & ~keep] = "hair"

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
            return False
        pts = [m(p) for p in chaikin(c, smooth)]
        d.polygon(pts, fill=fill + (255,))
        if line_w:
            d.line(pts + [pts[0]], fill=LINE + (255,), width=max(1, int(line_w * SUP)), joint="curve")
        return True

    MINPX = {"hair": 120, "skin": 60, "hat": 120, "band": 26, "gold": 16, "eye": 20}

    # ---- stage A ----
    for name in ORDER:
        for mask in components(lab == name, min_px=MINPX[name]):
            shape(mask, COL[name], args.line)

    # ---- stage C: shade blocks, drawn before the details so lines stay on top ----
    if not args.no_shadow:
        vsoft = np.asarray(Image.fromarray(np.clip(v, 0, 255).astype(np.uint8), "L")
                           .filter(ImageFilter.GaussianBlur(3.4))).astype(np.float32)
        for name in ("hat", "hair", "skin"):
            for mask in components(lab == name, min_px=MINPX[name]):
                vals = vsoft[mask]
                if len(vals) < 60:
                    continue
                dark = mask & (vsoft <= np.quantile(vals, args.shadow))
                dark = foreground(dark, 2)
                if dark.sum() < 60:
                    continue
                shape(dark, SHADE[name], None, smooth=2)

    # ---- stage B: face details as an overlay ----
    if not args.no_detail:
        # eye: the darkest warm pocket inside the socket
        # the eye is already a declared region in `lab`
        pass

        # mouth / chin crease: thin dark warm strokes low on the face
        face = boxmask(sh, FACE_BOX) & solid & (v < 158) & (rb > 24)
        face = foreground(face, 1)
        for p in components(face, min_px=12)[:3]:
            c = trace(p)
            if len(c) < 8:
                continue
            c = simplify(c, 3)
            pts = [m(q) for q in chaikin(c, 1)]
            d.polygon(pts, fill=FACE_COL + (255,))
            print("face stroke", len(p))

        # ear rim: pale warm island inside the ear box
        ear = boxmask(sh, EAR_BOX) & solid & (v > 180) & (rb > 26)
        ear = foreground(ear, 1)
        parts = components(ear, min_px=60)
        if parts:
            shape(parts[0], COL["skin"], args.line, smooth=2)
            print("ear", len(parts[0]))

    out = img.resize((W // SUP, H // SUP), Image.BOX)
    out.save(args.out)
    print("saved", args.out, out.size)


def simplify(pts, step=4):
    """Keep every n-th contour point: a detail that does not need 1px fidelity."""
    if step < 2 or len(pts) <= 8:
        return pts
    keep = list(pts[::step])
    if keep[0] != pts[0]:
        keep.insert(0, pts[0])
    return keep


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
