"""Rebuild the side-view beret from the REAL atlas hat piece (126_head).

Earlier revisions hand-painted the hat with polygons and always read as a hard
glossy helmet. The atlas already stores the hat as a top-down disc (white crown +
pale rim + gold slide), so the side view is produced by mirroring that disc,
squashing it into the beret profile and slumping the front edge. Palette, outline
and the gold slide are原画 pixels; only the black ribbon is drawn here, because in
the official side view it is a separate strap crossing the crown from the cat-ear
knot down to the lower-rear edge.

The atlas gold slide is located by replaying the exact same transform chain on a
marker dot, so the ribbon starts on it instead of merely near it.

Usage:
    python recipes/hat-from-atlas.py --out side-L-standing-h10.png
"""
import argparse
import os

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
D = os.path.join(ROOT, "derived", "casual-multiview-sitstand") + os.sep
BASE = D + "p1b-part-rebuild/side-L-standing-v3.png"
PIECE = D + "p1b-part-rebuild/piece-126-white.png"
SS = 3

HEAD_TOP = 62
FACE_X = 375
BACK_X = 566
BUCKLE = (74, 5, 119, 33)          # gold slide bbox inside the unrotated piece

BAND_DARK = (44, 36, 29)
BAND_MID = (72, 59, 47)
GOLD_HI = (232, 196, 116)
GOLD_MID = (178, 134, 54)
GOLD_LO = (112, 78, 28)


def load_piece(mirror, rot):
    p = Image.open(PIECE).convert("RGBA")
    if mirror:
        p = p.transpose(Image.FLIP_LEFT_RIGHT)
    p = p.rotate(rot, resample=Image.BICUBIC, expand=True)
    a = np.array(p)
    a[a[:, :, 3] < 200] = (0, 0, 0, 0)
    ys, xs = np.where(a[:, :, 3] > 0)
    return Image.fromarray(a).crop((xs.min(), ys.min(), xs.max() + 1, ys.max() + 1))


def slump(img, strength):
    """Push the front-lower part of the disc down: the soft beret overhang."""
    a = np.array(img)
    h, w = a.shape[:2]
    out = np.zeros_like(a)
    cols = np.linspace(0.0, 1.0, w)
    weight = np.clip((0.70 - cols) / 0.70, 0.0, 1.0) ** 1.7
    vert = np.linspace(0.0, 1.0, h)
    for x in range(w):
        wgt = weight[x]
        if wgt <= 0:
            out[:, x] = a[:, x]
            continue
        shift = (strength * wgt * np.clip((vert - 0.30) / 0.70, 0.0, 1.0) ** 1.5 * h).astype(int)
        idx = np.clip(np.arange(h) - shift, 0, h - 1)
        out[:, x] = a[idx, x]
        if shift.max() > 0:
            out[:shift.max(), x] = 0 if a.shape[2] == 1 else (0, 0, 0, 0)
    return Image.fromarray(out)


def bezier(p0, p2, pull, n=26):
    p1 = ((p0[0] + p2[0]) / 2 + pull[0], (p0[1] + p2[1]) / 2 + pull[1])
    out = []
    for i in range(n + 1):
        t = i / n
        x = (1 - t) ** 2 * p0[0] + 2 * (1 - t) * t * p1[0] + t * t * p2[0]
        y = (1 - t) ** 2 * p0[1] + 2 * (1 - t) * t * p1[1] + t * t * p2[1]
        out.append((x, y))
    return out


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


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--dx", type=int, default=26)
    ap.add_argument("--dy", type=int, default=22)
    ap.add_argument("--dw", type=float, default=0.83)
    ap.add_argument("--rot", type=float, default=-42)
    ap.add_argument("--tilt", type=float, default=-4)
    ap.add_argument("--squash", type=float, default=1.0)
    ap.add_argument("--slump", type=float, default=0.05)
    ap.add_argument("--no-mirror", action="store_true")
    ap.add_argument("--face-clip", action="store_true")
    ap.add_argument("--cut-curve", default="", help="y1,x1,y2,x2,y3,x3 : smooth front edge, drop hat pixels left of the quadratic through the 3 points")
    ap.add_argument("--ellipse", default="", help="cx,cy,rx,ry,angle : clip the warped disc to this silhouette")
    args = ap.parse_args()

    char = Image.open(BASE).convert("RGBA")
    piece = load_piece(not args.no_mirror, args.rot)

    pw = int(186 * args.dw) * SS
    ph = int(piece.height * (pw / piece.width) * args.squash)

    disc = piece.resize((pw, ph), Image.LANCZOS)
    disc = slump(disc, args.slump)
    disc = disc.rotate(args.tilt, resample=Image.BICUBIC, expand=True)
    disc = disc.resize((disc.width // SS, disc.height // SS), Image.LANCZOS)
    a = np.array(disc)
    a[a[:, :, 3] < 120] = (0, 0, 0, 0)
    disc = Image.fromarray(a)

    # replay the same ops on a marker dot to find where the atlas slide ended up
    marker = Image.new("RGBA", piece.size, (0, 0, 0, 0))
    bx = (BUCKLE[0] + BUCKLE[2]) / 2.0
    by = (BUCKLE[1] + BUCKLE[3]) / 2.0
    ImageDraw.Draw(marker).ellipse((bx - 3, by - 3, bx + 3, by + 3), fill=(255, 255, 255, 255))
    mk = marker.resize((pw, ph), Image.LANCZOS)
    mk = slump(mk, args.slump)
    mk = mk.rotate(args.tilt, resample=Image.BICUBIC, expand=True)
    mk = mk.resize((mk.width // SS, mk.height // SS), Image.LANCZOS)
    mka = np.array(mk)
    mys, mxs = np.where(mka[:, :, 3] > 120)
    buckle_local = (int(mxs.mean()), int(mys.mean())) if len(mxs) else (disc.width // 2, disc.height // 3)

    px = int(392 + args.dx)
    py = int(HEAD_TOP - disc.height * 0.16 + args.dy)

    hat = Image.new("RGBA", char.size, (0, 0, 0, 0))
    hat.alpha_composite(disc, (px, py))

    # the atlas disc is a TOP-DOWN view: its lighting and rim direction belong to a
    # front view, so the warped pixels are re-clipped to a side silhouette instead of
    # inheriting the disc's own outline (which reads as a plate)
    if args.ellipse:
        cx, cy, rx, ry, ang = [float(v) for v in args.ellipse.split(",")]
        pad = 8
        ew, eh = int((cx + rx + pad) * 2), int((cy + ry + pad) * 2)
        em = Image.new("L", (ew, eh), 0)
        ImageDraw.Draw(em).ellipse((ew / 2 - rx, eh / 2 - ry, ew / 2 + rx, eh / 2 + ry), fill=255)
        em = em.rotate(ang, resample=Image.BICUBIC, center=(ew / 2, eh / 2))
        full = Image.new("L", char.size, 0)
        full.paste(em, (int(cx - ew / 2), int(cy - eh / 2)))
        ha = np.array(hat)
        hm = np.array(full.filter(ImageFilter.GaussianBlur(0.6))).astype(np.int16)
        ha[..., 3] = (ha[..., 3].astype(np.int16) * hm // 255).astype(np.uint8)
        hat = Image.fromarray(ha)

    if args.cut_curve:
        v = [float(t) for t in args.cut_curve.split(",")]
        (ya, xa), (yb, xb), (yc, xc) = (v[0], v[1]), (v[2], v[3]), (v[4], v[5])
        coef = np.polyfit([ya, yb, yc], [xa, xb, xc], 2)
        ha = np.array(hat)
        yy, xx = np.mgrid[0:ha.shape[0], 0:ha.shape[1]]
        xedge = coef[0] * yy ** 2 + coef[1] * yy + coef[2]
        drop = (xx < xedge) & (yy > ya - 6) & (yy < yc + 30)
        m = Image.fromarray(((~drop) * 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(1.2))
        ha[..., 3] = (ha[..., 3].astype(np.float32) * (np.array(m).astype(np.float32) / 255.0)).astype(np.uint8)
        hat = Image.fromarray(ha)

    # the cap sits BEHIND the face: the official side view shows skin in front of
    # the hat edge, so punch the face out of the hat alpha instead of painting over it
    ca = np.array(char)
    r_, g_, b_ = ca[:, :, 0].astype(np.int16), ca[:, :, 1].astype(np.int16), ca[:, :, 2].astype(np.int16)
    skin = (r_ > 205) & (g_ > 150) & (g_ < 220) & (b_ > 135) & (b_ < 205) & (r_ - b_ > 18)
    skin[:0, :] = False
    skin_img = Image.fromarray((skin * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(5))
    if args.face_clip:
        ha = np.array(hat)
        sm = np.array(skin_img) > 96
        ha[sm] = (0, 0, 0, 0)
        hat = Image.fromarray(ha)
    mask = np.array(hat)[:, :, 3]

    ys, xs = np.where(mask > 128)
    hx0, hx1, hy0, hy1 = int(xs.min()), int(xs.max()), int(ys.min()), int(ys.max())

    start = (px + buckle_local[0], py + buckle_local[1] + 1)
    end_x = int(hx0 + (hx1 - hx0) * 0.80)
    col = np.where(mask[:, end_x] > 128)[0]
    end = (end_x, int(col.max() - 4) if len(col) else hy1)
    pts = bezier(start, end, pull=(8, 12))

    band = Image.new("RGBA", char.size, (0, 0, 0, 0))
    dr = ImageDraw.Draw(band)
    dr.line(pts, fill=BAND_DARK + (255,), width=9, joint="curve")
    dr.line(pts, fill=BAND_MID + (255,), width=4, joint="curve")
    ba = np.array(band)
    ba[..., 3] = np.where(mask > 128, ba[..., 3], 0).astype(np.uint8)
    hat = Image.alpha_composite(hat, Image.fromarray(ba))
    mid = pts[int(len(pts) * 0.52)]
    gold_slide(hat, mid[0], mid[1], 10, 9, -36)

    # --- finishing -----------------------------------------------------------
    ha = np.array(hat)
    ka = ha[:, :, 3] > 128

    # drawn contour: without it the clipped silhouette reads as a pasted sticker
    inner = np.array(Image.fromarray((ka * 255).astype(np.uint8)).filter(ImageFilter.MinFilter(3)))
    edge = (np.array(Image.fromarray((ka * 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(0.8))).astype(np.int16)
            - inner.astype(np.int16))
    edge = np.clip(edge, 0, 255).astype(np.uint8)
    edge_img = Image.fromarray(edge).filter(ImageFilter.GaussianBlur(0.4))
    contour = Image.composite(Image.new("RGBA", char.size, (118, 101, 92, 255)),
                              Image.new("RGBA", char.size, (0, 0, 0, 0)),
                              Image.fromarray((np.array(edge_img).astype(np.float32) * 0.55).astype(np.uint8)))
    hat = Image.alpha_composite(hat, contour)

    # a touch of warm white so the crown is not plastic-bright
    ha = np.array(hat).astype(np.float32)
    warm = np.array([244, 240, 234], np.float32)
    body = ka & (ha[:, :, 0] > 150)
    ha[body, :3] = ha[body, :3] * 0.90 + warm * 0.10
    hat = Image.fromarray(np.clip(ha, 0, 255).astype(np.uint8))

    # cast shadow ON the hair, outside the cap: this is what seats the hat on the head
    grown = np.array(Image.fromarray((ka * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(13)))
    drop = np.zeros_like(grown)
    drop[9:, :] = grown[:-9, :]
    drop = np.array(Image.fromarray(drop).filter(ImageFilter.GaussianBlur(4)))
    drop = np.where(ka, 0, drop)
    surface = np.array(char)[:, :, 3] > 40          # shadow only lands on the figure
    drop = drop * surface
    sa = np.clip(drop.astype(np.int16) * 0.34, 0, 255).astype(np.uint8)
    shadow = Image.composite(Image.new("RGBA", char.size, (108, 84, 68, 255)),
                             Image.new("RGBA", char.size, (0, 0, 0, 0)),
                             Image.fromarray(sa))

    out = Image.alpha_composite(Image.alpha_composite(char, shadow), hat)
    out.save(D + "p1b-part-rebuild/" + args.out)
    print("%s hat=%dx%d at %d,%d buckle=%s band %s->%s" %
          (args.out, disc.width, disc.height, px, py, buckle_local, start, end))


if __name__ == "__main__":
    main()
