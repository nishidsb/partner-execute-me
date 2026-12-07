#!/usr/bin/env python3
"""Trace the official left-profile head at sprite resolution (line + flat fill).

Route chosen by the user: use the official side view as the skeleton (contours,
band line, feature positions) and re-ink / re-flat it at the sprite's own
resolution, instead of upscaling the 115 px press render by 1.8x.

Coordinates below are in the official 1x space of port-head-raw.png
(190x265, head spans x45-172 / y33-206). They are mapped to the sprite with
X = x*1.8 + 274, Y = y*1.8 - 76.
"""
import argparse
from collections import deque

import numpy as np
from PIL import Image, ImageDraw

S, DX, DY = 1.8, 274.0, -76.0
SUP = 4          # supersample for the line art
FILL_SUP = 2     # supersample for region identity
BOX = (336, -12, 604, 300)

PAL = {
    "hat": (243, 241, 237),
    "hat_sh": (219, 213, 206),
    "hair": (170, 129, 104),
    "hair_sh": (137, 95, 75),
    "hair_dp": (96, 67, 53),
    "skin": (250, 220, 202),
    "skin_sh": (236, 190, 172),
    "line": (58, 38, 30),
    "gold": (206, 168, 100),
}

# --- hand-traced control points, official 1x space -------------------------
BAND = [(70, 66), (86, 73), (102, 84), (118, 97), (132, 112), (143, 129), (150, 147)]
FACE = [(57, 126), (55, 136), (58, 146), (52, 152), (56, 159), (54, 162), (58, 167), (62, 173), (72, 177), (84, 178)]
HAT_FRONT = [(70, 66), (80, 60), (92, 56), (106, 55), (122, 57)]
HAIRLINE = [(57, 126), (56, 112), (57, 98), (60, 84)]
EAR = [(108, 128), (120, 133), (122, 146), (112, 154), (105, 146), (105, 134)]
EYE = [(58, 131), (64, 129), (71, 133), (72, 137), (67, 141), (61, 140)]
NECK = [(84, 178), (82, 196), (114, 197), (112, 179)]


def chaikin(pts, n=2, closed=False):
    p = [tuple(map(float, q)) for q in pts]
    for _ in range(n):
        out = []
        rng = range(len(p)) if closed else range(len(p) - 1)
        if not closed:
            out.append(p[0])
        for i in rng:
            a = p[i]
            b = p[(i + 1) % len(p)]
            out.append((0.75 * a[0] + 0.25 * b[0], 0.75 * a[1] + 0.25 * b[1]))
            out.append((0.25 * a[0] + 0.75 * b[0], 0.25 * a[1] + 0.75 * b[1]))
        if not closed:
            out.append(p[-1])
        p = out
    return p


def to_sprite(pts):
    return [(x * S + DX, y * S + DY) for x, y in pts]


def silhouette(mask_path="evidence/head-review/port-head-raw.png"):
    a = np.asarray(Image.open(mask_path).convert("RGBA"))[:, :, 3] > 120
    left, right = [], []
    for y in range(a.shape[0]):
        xs = np.where(a[y])[0]
        if len(xs) == 0:
            continue
        left.append((int(xs.min()), y))
        right.append((int(xs.max()), y))
    poly = left + right[::-1]
    return chaikin(poly, 1, closed=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="evidence/head-review/head-trace.png")
    ap.add_argument("--line", type=float, default=1.5)
    ap.add_argument("--no-silhouette", action="store_true")
    args = ap.parse_args()

    x0, y0, x1, y1 = BOX
    W, H = int((x1 - x0) * SUP), int((y1 - y0) * SUP)
    Wf, Hf = int((x1 - x0) * FILL_SUP), int((y1 - y0) * FILL_SUP)

    def canvas(sup):
        return Image.new("L", (int((x1 - x0) * sup), int((y1 - y0) * sup)), 0)

    def mapper(sup):
        return lambda p: ((p[0] - x0) * sup, (p[1] - y0) * sup)

    def draw_all(img, sup, width):
        d = ImageDraw.Draw(img)
        m = mapper(sup)
        if not args.no_silhouette:
            poly = [m(p) for p in to_sprite(silhouette())]
            d.polygon(poly, outline=255)
            d.line(poly + [poly[0]], fill=255, width=max(1, int(width * sup)), joint="curve")
        for pts, closed in ((BAND, False), (FACE, False), (HAT_FRONT, False), (HAIRLINE, False),
                            (EAR, True), (EYE, True), (NECK, False)):
            sm = chaikin(pts, 2, closed)
            line = [m(p) for p in to_sprite(sm)]
            if closed:
                line = line + [line[0]]
            d.line(line, fill=255, width=max(1, int(width * sup)), joint="curve")
        return img

    lines_hi = draw_all(canvas(SUP), SUP, args.line)
    lines_f = draw_all(canvas(FILL_SUP), FILL_SUP, args.line)
    lf = np.asarray(lines_f) > 120
    fillable = ~lf
    hf, wf = lf.shape

    # flood fill regions from seeds (sprite coords)
    seeds = {
        "hat": (520, 120),
        "hair": (400, 150),
        "skin": (400, 215),
        "band": (490, 120),
        "neck": (420, 250),
    }
    reg = np.full((hf, wf), -1, np.int32)
    names = list(seeds)
    for idx, name in enumerate(names):
        sx, sy = seeds[name]
        px, py = int((sx - x0) * FILL_SUP), int((sy - y0) * FILL_SUP)
        if not (0 <= px < wf and 0 <= py < hf) or not fillable[py, px]:
            print("seed outside fillable:", name, px, py)
            continue
        if reg[py, px] >= 0:
            print("seed already filled:", name)
            continue
        q = deque([(py, px)])
        reg[py, px] = idx
        while q:
            cy, cx = q.popleft()
            for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                ny, nx = cy + dy, cx + dx
                if 0 <= ny < hf and 0 <= nx < wf and fillable[ny, nx] and reg[ny, nx] < 0:
                    reg[ny, nx] = idx
                    q.append((ny, nx))

    colors = {"hat": PAL["hat"], "hair": PAL["hair"], "skin": PAL["skin"],
              "band": PAL["line"], "neck": PAL["skin_sh"]}
    rgb = np.zeros((hf, wf, 3), np.uint8)
    for i, name in enumerate(names):
        rgb[reg == i] = colors[name]

    rgb_img = Image.fromarray(rgb, "RGB").resize((W, H), Image.NEAREST)
    rgb = np.asarray(rgb_img).copy()
    lh = np.asarray(lines_hi) > 120
    rgb[lh] = PAL["line"]
    img = Image.fromarray(rgb, "RGB").resize((W // SUP, H // SUP), Image.BOX)

    # alpha: anything that got a colour and is inside the silhouette
    sil = Image.new("L", (W, H), 0)
    d = ImageDraw.Draw(sil)
    m = mapper(SUP)
    poly = [m(p) for p in to_sprite(silhouette())]
    d.polygon(poly, fill=255)
    alpha = sil.resize((W // SUP, H // SUP), Image.BOX)

    out = img.convert("RGBA")
    out.putalpha(alpha)
    out.save(args.out)
    print("saved", args.out, out.size)


if __name__ == "__main__":
    main()
