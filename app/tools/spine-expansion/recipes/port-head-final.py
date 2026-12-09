#!/usr/bin/env python3
"""Final port of the official left-profile head onto side-L-standing.

Fixes over v1-v3:
  * cut at the jaw (y184) so the cap's shoulder/cape never enters the sprite
  * one pixel erosion + edge colour decontamination -> no white JPEG halo
  * per-channel colour transfer half-way to the sprite's own head palette
  * neck hand-off: the sprite's choker is restored on top of the port
  * 1 px contour so the head keeps the sprite's line weight
"""
import argparse
from collections import deque

import numpy as np
from PIL import Image, ImageFilter

SRC = "references/ryza3-official/model-turnaround.jpg"
TARGET = "derived/casual-multiview-sitstand/artwork/side-L-standing.png"
LINE = (58, 38, 30)


def extract(x0=1255, y0=25, x1=1445, y1=290):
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
    mask = ~seen
    lbl = np.zeros((h, w), np.int32)
    cur, best = 0, (0, 0)
    for y in range(h):
        for x in range(w):
            if mask[y, x] and lbl[y, x] == 0:
                cur += 1
                c = 0
                dq = deque([(y, x)])
                lbl[y, x] = cur
                while dq:
                    cy, cx = dq.popleft()
                    c += 1
                    for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                        ny, nx = cy + dy, cx + dx
                        if 0 <= ny < h and 0 <= nx < w and mask[ny, nx] and lbl[ny, nx] == 0:
                            lbl[ny, nx] = cur
                            dq.append((ny, nx))
                if c > best[0]:
                    best = (c, cur)
    m = lbl == best[1]
    return np.dstack([sub.astype(np.uint8), (m * 255).astype(np.uint8)])


def bleed(rgba, iters=40):
    """Fill transparent pixels with the nearest interior colour.

    Without this, LANCZOS mixes the page blue into the silhouette and every edge
    gets a pale-blue halo.
    """
    a = rgba.astype(np.float32)
    m = a[:, :, 3] > 60
    rgb = a[:, :, :3].copy()
    known = m.copy()
    for _ in range(iters):
        if known.all():
            break
        acc = np.zeros_like(rgb)
        cnt = np.zeros(known.shape, np.float32)
        for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            sh_r = np.roll(np.roll(rgb, dy, 0), dx, 1)
            sh_k = np.roll(np.roll(known, dy, 0), dx, 1)
            if dy == 1:
                sh_k[0, :] = False
            elif dy == -1:
                sh_k[-1, :] = False
            if dx == 1:
                sh_k[:, 0] = False
            elif dx == -1:
                sh_k[:, -1] = False
            acc += sh_r * sh_k[:, :, None]
            cnt += sh_k
        grow = (~known) & (cnt > 0)
        rgb[grow] = acc[grow] / cnt[grow][:, None]
        known |= grow
    a[:, :, :3] = rgb
    return a


def decontaminate(rgba, iters=2):
    """Colour-bleed: push interior colours outward so edge pixels stop carrying page blue."""
    a = rgba.astype(np.float32)
    m = a[:, :, 3] > 128
    for _ in range(iters):
        pad = np.pad(a[:, :, :3], ((1, 1), (1, 1), (0, 0)), mode="edge")
        mp = np.pad(m, 1, mode="constant", constant_values=False)
        acc = np.zeros_like(a[:, :, :3])
        cnt = np.zeros(m.shape, np.float32)
        for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            nb = pad[1 + dy:1 + dy + m.shape[0], 1 + dx:1 + dx + m.shape[1]]
            nm = mp[1 + dy:1 + dy + m.shape[0], 1 + dx:1 + dx + m.shape[1]]
            acc += nb * nm[:, :, None]
            cnt += nm
        ring = (~m) & (cnt > 0)
        a[ring, :3] = (acc[ring] / cnt[ring][:, None])
    return a


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--scale", type=float, default=1.71)
    ap.add_argument("--dx", type=float, default=278)
    ap.add_argument("--dy", type=float, default=-62)
    ap.add_argument("--cut", type=int, default=184)
    ap.add_argument("--warm", type=float, default=0.5)
    ap.add_argument("--feather", type=int, default=4)
    ap.add_argument("--erase", type=int, default=250)
    ap.add_argument("--neck", type=str, default="384,248,484,306")
    ap.add_argument("--outline", type=float, default=1.0)
    ap.add_argument("--outline-alpha", type=float, default=0.55)
    ap.add_argument("--contrast", type=float, default=1.0)
    ap.add_argument("--saturate", type=float, default=1.0)
    ap.add_argument("--out", default="evidence/head-review/head-final.png")
    args = ap.parse_args()

    a = bleed(decontaminate(extract()))
    # below the jaw keep only the neck column: no cap shoulder, no cape, no collar wing
    yy = np.arange(a.shape[0])[:, None]
    xx = np.arange(a.shape[1])[None, :]
    a[(yy > 168) & ((xx < 92) | (xx > 128)), 3] = 0
    a[args.cut:, :, 3] = 0

    al = a[:, :, 3] > 128
    er = al
    for _ in range(2):
        er = er & np.roll(er, 1, 0) & np.roll(er, -1, 0) & np.roll(er, 1, 1) & np.roll(er, -1, 1)
    a[:, :, 3] = np.where(er, a[:, :, 3], 0)
    a[~er] = 0

    head = Image.fromarray(np.clip(a, 0, 255).astype(np.uint8), "RGBA")
    head = head.crop((0, 0, 190, args.cut))
    head = head.resize((int(round(head.width * args.scale)), int(round(head.height * args.scale))), Image.LANCZOS)
    head = head.filter(ImageFilter.UnsharpMask(radius=2, percent=55, threshold=2))

    # colour transfer towards the sprite's head, partial
    sprite = Image.open(TARGET).convert("RGBA")
    sp = np.asarray(sprite).astype(np.float32)
    sm = (sp[:270, 350:580, 3] > 240)
    sports = sp[:270, 350:580, :3][sm]
    hd = np.asarray(head).astype(np.float32)
    hm = hd[:, :, 3] > 200
    hh = hd[:, :, :3][hm]
    gain = sports.mean(0) / np.maximum(hh.mean(0), 1)
    gain = 1 + (gain - 1) * args.warm
    hd[:, :, :3] = np.clip(hd[:, :, :3] * gain, 0, 255)
    if args.contrast != 1.0:
        hd[:, :, :3] = np.clip((hd[:, :, :3] - 128) * args.contrast + 128, 0, 255)
    if args.saturate != 1.0:
        gray = hd[:, :, :3].mean(2, keepdims=True)
        hd[:, :, :3] = np.clip(gray + (hd[:, :, :3] - gray) * args.saturate, 0, 255)
    head = Image.fromarray(hd.astype(np.uint8), "RGBA")
    print("gain", gain.round(3))

    out = sprite.copy()
    pa = np.asarray(out).copy()
    pa[: args.erase, 316:604, 3] = 0
    out = Image.fromarray(pa, "RGBA")
    out.alpha_composite(head, (int(round(args.dx)), int(round(args.dy))))

    x0, y0, x1, y1 = [int(v) for v in args.neck.split(",")]
    neck = sprite.crop((x0, y0, x1, y1))
    na = np.asarray(neck).astype(np.float32)
    na[:, :, 3] *= np.clip(np.arange(na.shape[0]) / 7.0, 0, 1)[:, None]
    out.alpha_composite(Image.fromarray(na.astype(np.uint8), "RGBA"), (x0, y0))

    if args.outline > 0:
        o = np.asarray(out).copy()
        al2 = o[:, :, 3] > 40
        # only the ported block gets the contour
        yy, xx = np.mgrid[0:o.shape[0], 0:o.shape[1]]
        region = (yy < args.erase - 9) & (xx >= args.dx) & (xx <= args.dx + head.width)
        sil = al2 & ~(np.roll(al2, 1, 0) & np.roll(al2, -1, 0) & np.roll(al2, 1, 1) & np.roll(al2, -1, 1))
        sil &= region
        e = Image.fromarray((sil * 255).astype(np.uint8), "L").filter(ImageFilter.MaxFilter(3))
        sil = np.asarray(e) > 0
        blend = (o[sil, :3].astype(np.float32) * (1 - args.outline_alpha)
                 + np.array(LINE, np.float32) * args.outline_alpha)
        o[sil, :3] = blend.astype(np.uint8)
        out = Image.fromarray(o, "RGBA")

    out.save(args.out)
    print("saved", args.out)


if __name__ == "__main__":
    main()
