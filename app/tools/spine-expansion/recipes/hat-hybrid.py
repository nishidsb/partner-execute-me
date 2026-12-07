"""Combine the best of both hat attempts.

v69 had the right SILHOUETTE (a domed cap that covers the skull and overhangs behind)
but the wrong ribbon (a ring near the hem) and a glossy specular blob.
The atlas-warp build had the right ribbon topology (a diagonal strap from the cat-ear
knot to the lower-rear edge, two gold slides) but a flat disc silhouette.

This script keeps v69's pixels, flattens the specular, and redraws the ribbon the way
the official turnaround shows it.

Usage:
    python recipes/hat-hybrid.py --out side-L-standing-hy1.png
"""
import argparse
import os

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
D = os.path.join(ROOT, "derived", "casual-multiview-sitstand") + os.sep
BASE = D + "p1b-part-rebuild/side-L-standing-v3.png"
OLD = D + "p1b-part-rebuild/side-L-standing-v69.png"
SS = 3

BAND_DARK = (42, 34, 28)
BAND_MID = (70, 57, 45)
GOLD_HI = (236, 200, 122)
GOLD_MID = (180, 136, 56)
GOLD_LO = (110, 76, 26)


def gold_slide(layer, cx, cy, w, h, angle):
    pad = 8
    tile = Image.new("RGBA", (w * SS + pad * 2, h * SS + pad * 2), (0, 0, 0, 0))
    d = ImageDraw.Draw(tile)
    rect = (pad, pad, pad + w * SS, pad + h * SS)
    d.rounded_rectangle(rect, radius=int(2 * SS), fill=GOLD_MID)
    d.rounded_rectangle((rect[0], rect[1], rect[2], rect[1] + int(2.4 * SS)), fill=GOLD_HI)
    d.rounded_rectangle((rect[0] + int(1.8 * SS), rect[1] + int(3.2 * SS),
                         rect[2] - int(1.8 * SS), rect[3] - int(1.8 * SS)), fill=GOLD_LO)
    d.rounded_rectangle((rect[0] + int(2.8 * SS), rect[1] + int(4.0 * SS),
                         rect[2] - int(2.8 * SS), rect[3] - int(2.8 * SS)), fill=GOLD_MID)
    tile = tile.resize((tile.width // SS, tile.height // SS), Image.LANCZOS)
    tile = tile.rotate(angle, resample=Image.BICUBIC, expand=True)
    layer.alpha_composite(tile, (int(cx - tile.width / 2), int(cy - tile.height / 2)))


def bezier(p0, p2, pull, n=28):
    p1 = ((p0[0] + p2[0]) / 2 + pull[0], (p0[1] + p2[1]) / 2 + pull[1])
    pts = []
    for i in range(n + 1):
        t = i / n
        pts.append(((1 - t) ** 2 * p0[0] + 2 * (1 - t) * t * p1[0] + t * t * p2[0],
                    (1 - t) ** 2 * p0[1] + 2 * (1 - t) * t * p1[1] + t * t * p2[1]))
    return pts


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--gloss", type=float, default=238.0)
    ap.add_argument("--dy", type=int, default=0)
    args = ap.parse_args()

    base = np.array(Image.open(BASE).convert("RGBA")).astype(np.int16)
    old = np.array(Image.open(OLD).convert("RGBA")).astype(np.int16)
    diff = np.abs(base - old).max(axis=2)
    hat_mask = (diff > 6) & (old[:, :, 3] > 60)
    hat_mask[250:, :] = False                       # keep the diff inside the head

    # take v69's hat pixels, flatten the specular so it stops reading as plastic
    out = old.copy()
    interior = hat_mask & (out[:, :, 3] > 200)
    lum = (0.299 * out[:, :, 0] + 0.587 * out[:, :, 1] + 0.114 * out[:, :, 2])
    hot = interior & (lum > args.gloss) & (np.abs(out[:, :, 0] - out[:, :, 2]) < 14)
    k = np.clip(1.0 - (lum - args.gloss) / 40.0, 0.0, 1.0)
    for c in range(3):
        ch = out[:, :, c].astype(np.float32)
        ch[hot] = ch[hot] * k[hot] + args.gloss * 0.92 * (1 - k[hot])
        out[:, :, c] = ch
    out = np.clip(out, 0, 255).astype(np.uint8)
    char = Image.fromarray(out)

    # wipe v69's hem ring and its ornaments: the official ribbon is a strap ACROSS the
    # crown, with a ring of white hem left visible below it
    ha = np.array(char).astype(np.float32)
    hm = np.zeros(ha.shape[:2], bool)
    hm[hat_mask] = True
    inner = np.array(Image.fromarray((hm * 255).astype(np.uint8)).filter(ImageFilter.MinFilter(5))) > 60
    lum2 = 0.299 * ha[:, :, 0] + 0.587 * ha[:, :, 1] + 0.114 * ha[:, :, 2]
    sat2 = ha[:, :, :3].max(axis=2) - ha[:, :, :3].min(axis=2)
    junk = inner & ((lum2 < 175) | ((sat2 > 45) & (lum2 < 225)))
    junk[:6, :] = False
    fill = ha.copy()
    known = (~junk) & hm
    for _ in range(26):
        blur = np.array(Image.fromarray(np.clip(fill[:, :, :3], 0, 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(3))).astype(np.float32)
        fill[:, :, :3] = np.where(junk[..., None], blur, fill[:, :, :3])
    char = Image.fromarray(np.clip(fill, 0, 255).astype(np.uint8))

    # ribbon: from the knot down across the crown to the lower-rear edge
    ys, xs = np.where(hat_mask)
    hx0, hx1, hy0, hy1 = xs.min(), xs.max(), ys.min(), ys.max()
    start = (int(hx0 + (hx1 - hx0) * 0.42), int(hy0 + (hy1 - hy0) * 0.06) + args.dy)
    end = (int(hx0 + (hx1 - hx0) * 0.86), int(hy1 - 12) + args.dy)
    pts = bezier(start, end, pull=(14, 10))

    band = Image.new("RGBA", char.size, (0, 0, 0, 0))
    dr = ImageDraw.Draw(band)
    dr.line(pts, fill=BAND_DARK + (255,), width=10, joint="curve")
    dr.line(pts, fill=BAND_MID + (255,), width=4, joint="curve")
    ba = np.array(band)
    keep = np.zeros_like(hat_mask)
    keep[hat_mask] = True
    keep = np.array(Image.fromarray((keep * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(3))) > 60
    ba[..., 3] = np.where(keep, ba[..., 3], 0).astype(np.uint8)
    char = Image.alpha_composite(char, Image.fromarray(ba))

    for f in (0.30, 0.72):
        p = pts[int(len(pts) * f)]
        gold_slide(char, p[0], p[1], 11, 10, -34)

    char.save(D + "p1b-part-rebuild/" + args.out)
    print("%s hatbox %d-%d / %d-%d band %s->%s" % (args.out, hx0, hx1, hy0, hy1, start, end))


if __name__ == "__main__":
    main()
