"""Rebuild every provider logo as an AWS-style inset plate.

Geometry (shared with aws-quick.png):
  canvas 256x256, transparent
  plate  200x200 at (28,28), rounded r=46 (23% == tile border-radius)
  glyph  scaled to fit 152x152 box, centered on the plate
"""
from PIL import Image, ImageDraw
from collections import Counter
import os, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "public", "providers")
OUT = os.environ.get("OUT_DIR", os.path.join(ROOT, "public", "providers"))
OUT = "/tmp/neologos"
CANVAS, PLATE, MARGIN, RADIUS, GLYPH_BOX = 256, 200, 28, 46, 152

os.makedirs(OUT, exist_ok=True)


def plate_color(im):
    w, h = im.size
    px = im.load()
    ring = []
    for x in range(w):
        ring.append(px[x, 0][:3]); ring.append(px[x, h - 1][:3])
    for y in range(h):
        ring.append(px[0, y][:3]); ring.append(px[w - 1, y][:3])
    if not ring:
        return (255, 255, 255)
    return Counter(ring).most_common(1)[0][0]


def diff(a, b):
    return abs(a[0] - b[0]) + abs(a[1] - b[1]) + abs(a[2] - b[2])


def glyph_bbox(im, bg, tol=36):
    w, h = im.size
    px = im.load()
    xs, ys = [], []
    for y in range(h):
        for x in range(w):
            p = px[x, y]
            if p[3] < 24:
                continue
            if diff(p, bg) > tol:
                xs.append(x); ys.append(y)
    if not xs:
        return None
    return (min(xs), min(ys), max(xs) + 1, max(ys) + 1)


def build(src_path, dst_path):
    im = Image.open(src_path).convert("RGBA")
    # normalise source to 256 canvas first (all are already 256)
    if im.size != (CANVAS, CANVAS):
        im = im.resize((CANVAS, CANVAS), Image.LANCZOS)
    bg = plate_color(im)
    bb = glyph_bbox(im, bg)
    if bb is None:
        bb = (0, 0, CANVAS, CANVAS)
    gw, gh = bb[2] - bb[0], bb[3] - bb[1]
    if max(gw, gh) >= CANVAS - 4:          # glyph indistinguishable from bg
        art = im.crop((0, 0, CANVAS, CANVAS))
        scale = GLYPH_BOX / CANVAS
        art = art.resize((GLYPH_BOX, GLYPH_BOX), Image.LANCZOS)
        glyph_w = glyph_h = GLYPH_BOX
    else:
        art = im.crop(bb)
        scale = min(GLYPH_BOX / gw, GLYPH_BOX / gh)
        glyph_w, glyph_h = max(1, round(gw * scale)), max(1, round(gh * scale))
        art = art.resize((glyph_w, glyph_h), Image.LANCZOS)

    canvas = Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 0))
    # plate with rounded corners (supersampled mask for clean AA)
    S = 4
    mask = Image.new("L", (PLATE * S, PLATE * S), 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        (0, 0, PLATE * S - 1, PLATE * S - 1), radius=RADIUS * S, fill=255
    )
    mask = mask.resize((PLATE, PLATE), Image.LANCZOS)
    plate = Image.new("RGBA", (PLATE, PLATE), bg + (255,))
    canvas.paste(plate, (MARGIN, MARGIN), mask)

    # glyph, clipped to the plate rounding
    gx = MARGIN + (PLATE - glyph_w) // 2
    gy = MARGIN + (PLATE - glyph_h) // 2
    canvas.paste(art, (gx, gy), art)
    plate_mask_full = Image.new("L", (CANVAS, CANVAS), 0)
    plate_mask_full.paste(mask, (MARGIN, MARGIN))
    canvas.putalpha(Image.composite(canvas.getchannel("A"), Image.new("L", (CANVAS, CANVAS), 0), plate_mask_full))
    canvas.save(dst_path, optimize=True)
    return bg, (gw, gh), (glyph_w, glyph_h)


if __name__ == "__main__":
    stats = Counter()
    details = []
    for n in sorted(os.listdir(SRC)):
        if not n.endswith(".png"):
            continue
        try:
            bg, g, s = build(os.path.join(SRC, n), os.path.join(OUT, n))
            stats["ok"] += 1
            details.append((n, bg, g, s))
        except Exception as e:
            stats["fail"] += 1
            print("FAIL", n, e)
    print("built", stats["ok"], "failed", stats["fail"])
    for d in details[:6]:
        print(d)
