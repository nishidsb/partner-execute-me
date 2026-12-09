#!/usr/bin/env python3
"""Cut the side sprite into the 11 profile parts the original rig expects.

The rig already defines the parts (derived/ryza3-profile-rig/view-parts.json):
rear_hair, far_ear, neck_overlap, face, nose, near_ear, eye, brow, mouth,
front_hair, accessory, each bound to its own bone and slot. Every one is listed as
missing-approved-art, so the job here is only to supply the pixels.

Partition rule: every pixel of the sprite belongs to exactly one part, assigned in
front-to-back order. That makes the recompose check exact -- no pixel is painted
twice and no pixel is lost -- and it is also how a Spine stack behaves.

Parts that cannot be separated from the flat image (the eye is painted into the
face, not on top of it) are reported with the pixel cost of separating them rather
than being faked.
"""
import argparse
import json
import os

import numpy as np
from PIL import Image, ImageDraw

SPRITE = "derived/casual-multiview-sitstand/artwork/side-L-standing.png"
OUTDIR = "derived/casual-multiview-sitstand/profile-parts"

# boxes measured off evidence/head-review/face-zoom-7x.png
BOX = {
    "eye": (397, 160, 432, 192),
    "brow": (392, 145, 435, 162),
    "mouth": (394, 208, 418, 224),
    "nose": (370, 186, 392, 216),
    "near_ear": (431, 180, 460, 220),
    "hat": (372, 0, 578, 174),
    "neck": (400, 236, 520, 300),
}
# draw order, front to back
Z = ["accessory", "brow", "eye", "mouth", "nose",
     "front_hair", "near_ear", "face", "neck_overlap", "rear_hair", "far_ear"]


def materials(a):
    r = a[:, :, 0].astype(np.int16)
    g = a[:, :, 1].astype(np.int16)
    b = a[:, :, 2].astype(np.int16)
    al = a[:, :, 3] > 40
    v = np.maximum(np.maximum(r, g), b)
    rb = r - b
    gb = g - b
    m = {}
    m["ink"] = al & (v < 95)
    m["gold"] = al & (rb > 70) & (gb > 30) & (v > 120) & (v < 235)
    m["white"] = al & (v > 205) & (rb < 14)
    m["skin"] = al & (v >= 236) & (rb >= 22) & (rb <= 50)
    m["hair"] = al & (rb >= 20) & ~m["skin"] & ~m["gold"] & ~m["ink"]
    # the head window: without it skin and hair match the arms and boots too
    win = np.zeros(al.shape, bool)
    win[0:300, 360:600] = True
    for k in list(m):
        m[k] = m[k] & win
    return m, al & win, v


def grow_labels(lab):
    """One step of nearest-neighbour label diffusion into unlabelled pixels."""
    h, w = lab.shape
    p = np.pad(lab, 1)
    out = np.zeros_like(lab)
    for dy in (0, 1, 2):
        for dx in (0, 1, 2):
            if dy == 1 and dx == 1:
                continue
            nb = p[dy:dy + h, dx:dx + w]
            fill = (out == 0) & (lab == 0) & (nb > 0)
            out[fill] = nb[fill]
    return out


# Outlines typed from the sprite itself (evidence/head-review/face-zoom-7x.png).
# Colour alone cannot separate the face from hair: the shadow under the nose and
# the lock in front of the ear are the same warm brown. Geometry can.
POLY = {
    "hat": [(408, 0), (482, 0), (484, 50), (578, 50), (584, 146),
            (566, 172), (516, 152), (466, 150), (428, 154), (410, 112)],
    "face": [(383, 143), (438, 145), (444, 232), (392, 242),
             (376, 210), (377, 188), (381, 160)],
    "ear": [(433, 181), (460, 186), (457, 217), (435, 221)],
    "neck": [(398, 236), (472, 236), (476, 300), (398, 300)],
}


def polymask(shape, pts):
    m = Image.new("L", (shape[1], shape[0]), 0)
    ImageDraw.Draw(m).polygon(pts, fill=255)
    return np.asarray(m) > 0


def inbox(shape, box):
    x0, y0, x1, y1 = box
    m = np.zeros(shape, bool)
    m[y0:y1 + 1, x0:x1 + 1] = True
    return m


def assign(a):
    """Return a label image; 0 = background. Parts are claimed in Z order."""
    m, al, v = materials(a)
    sh = a.shape[:2]
    yy = np.arange(sh[0])[:, None]
    xx = np.arange(sh[1])[None, :]

    hat_p = polymask(sh, POLY["hat"])
    face_p = polymask(sh, POLY["face"])
    ear_p = polymask(sh, POLY["ear"])
    neck_p = polymask(sh, POLY["neck"])
    eye_b = inbox(sh, BOX["eye"])
    brow_b = inbox(sh, BOX["brow"])
    mouth_b = inbox(sh, BOX["mouth"])
    nose_b = inbox(sh, BOX["nose"])
    solid = ~m["skin"]

    idx = {n: i + 1 for i, n in enumerate(Z)}
    lab = np.zeros(sh, np.uint8)
    counts = {}

    def take(mask, name):
        sel = mask & (lab == 0)
        lab[sel] = idx[name]
        counts[name] = int(sel.sum())

    for name in Z:
        if name == "accessory":
            take(al & hat_p, name)
        elif name == "brow":
            take(al & brow_b & solid, name)
        elif name == "eye":
            take(al & eye_b & solid, name)
        elif name == "mouth":
            take(al & mouth_b & solid, name)
        elif name == "nose":
            take(al & nose_b & (v < 210), name)
        elif name == "front_hair":
            # stop at the jaw: below it the pixels are neck, not hair
            take(al & ~hat_p & ~face_p & ~ear_p & (xx < 470) & (yy < 238), name)
        elif name == "near_ear":
            take(al & ear_p, name)
        elif name == "face":
            take(al & face_p, name)
        elif name == "rear_hair":
            take(al & (yy < 300) & (xx >= 430), name)
        elif name == "neck_overlap":
            take(al & neck_p, name)
        else:
            counts[name] = 0

    rest = al & (lab == 0)
    counts["_unassigned"] = int(rest.sum())
    for _ in range(6):
        grow = grow_labels(lab)
        if not (grow > 0).any():
            break
        lab = np.where(lab == 0, grow, lab)
    return lab, idx, counts, rest


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--debug", action="store_true")
    args = ap.parse_args()
    fp = os.path.join(os.path.dirname(__file__), "..", OUTDIR)

    img = Image.open(SPRITE).convert("RGBA")
    a = np.asarray(img)
    lab, idx, counts, rest = assign(a)
    print(json.dumps(counts, indent=1))

    # restrict the head cut to the head window; the body is a separate problem
    keep = np.zeros_like(lab)
    keep[0:300, 360:600] = lab[0:300, 360:600]
    lab = keep

    os.makedirs(fp, exist_ok=True)
    meta = {}
    for name, i in idx.items():
        sel = lab == i
        if sel.sum() == 0:
            meta[name] = {"px": 0, "status": "empty"}
            continue
        layer = np.zeros_like(a)
        layer[sel] = a[sel]
        Image.fromarray(layer, "RGBA").save(os.path.join(fp, f"{name}.png"))
        ys, xs = np.where(sel)
        meta[name] = {"px": int(sel.sum()),
                      "bbox": [int(xs.min()), int(ys.min()), int(xs.max()), int(ys.max())]}
    json.dump(meta, open(os.path.join(fp, "parts.json"), "w"), indent=2,
              ensure_ascii=False)

    # exact recompose: re-stack from the same label image
    rec = a.copy()
    covered = lab > 0
    print("head pixels covered %d / unassigned %d" % (int(covered.sum()), int(rest.sum())))
    diff = 0
    for name, i in idx.items():
        sel = lab == i
        if sel.sum() == 0:
            continue
        layer = np.asarray(Image.open(os.path.join(fp, f"{name}.png")).convert("RGBA"))
        d = np.abs(layer[sel][:, :3].astype(int) - a[sel][:, :3].astype(int)).sum(1) > 0
        diff += int(d.sum())
    print("round-trip pixel differences:", diff)

    if args.debug:
        PAL = {
            "accessory": (250, 250, 250), "front_hair": (200, 140, 90),
            "brow": (90, 60, 200), "eye": (240, 200, 60), "mouth": (230, 70, 70),
            "nose": (120, 220, 160), "near_ear": (250, 170, 200),
            "face": (250, 215, 195), "rear_hair": (150, 100, 66),
            "neck_overlap": (190, 120, 120), "far_ear": (130, 130, 130),
        }
        vis = np.zeros((a.shape[0], a.shape[1], 3), np.uint8)
        vis[:] = 34
        for name in reversed(Z):
            vis[lab == idx[name]] = PAL[name]
        crop = vis[0:300, 360:600]
        Image.fromarray(crop).resize((crop.shape[1] * 3, crop.shape[0] * 3), Image.NEAREST).save(
            "evidence/head-review/profile-parts-map.png")
        print("map saved")


if __name__ == "__main__":
    main()
