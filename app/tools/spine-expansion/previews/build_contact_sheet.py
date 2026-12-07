import json
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

root = Path(__file__).resolve().parents[1]
report_path = root / "render" / "output" / "report.json"
out_path = root / "previews" / "setup-contact-sheet.png"
report = json.loads(report_path.read_text(encoding="utf-8"))
assets = []
for asset in report["assets"]:
    capture = next((item for item in asset["captures"] if item["tag"] == "setup"), None)
    if capture:
        assets.append((Path(capture["file"]), asset, capture))
if len(assets) != 7:
    raise SystemExit(f"Expected 7 setup captures; found {len(assets)}")

cols, rows = 3, 3
cell_w, image_h, label_h = 400, 420, 70
margin, gap = 24, 18
sheet = Image.new("RGB", (margin * 2 + cols * cell_w + (cols - 1) * gap,
                           margin * 2 + rows * (image_h + label_h) + (rows - 1) * gap), "#f2f3f4")
draw = ImageDraw.Draw(sheet)
font = ImageFont.truetype("C:/Windows/Fonts/arial.ttf", 17)
small = ImageFont.truetype("C:/Windows/Fonts/arial.ttf", 13)
for index, (path, asset, capture) in enumerate(assets):
    col, row = index % cols, index // cols
    x = margin + col * (cell_w + gap)
    y = margin + row * (image_h + label_h + gap)
    im = Image.open(path).convert("RGBA")
    im.thumbnail((cell_w - 20, image_h - 20), Image.Resampling.LANCZOS)
    bg = Image.new("RGBA", (cell_w, image_h), "white")
    bg.alpha_composite(im, ((cell_w - im.width) // 2, (image_h - im.height) // 2))
    sheet.paste(bg.convert("RGB"), (x, y))
    asset_id = path.stem.removesuffix("-setup")
    draw.text((x + 5, y + image_h + 7), asset_id, fill="#17212b", font=font)
    status = f"setup | glError={capture.get('glError', 'n/a')} | sourceUnchanged={asset.get('sourceUnchanged', 'n/a')}"
    draw.text((x + 5, y + image_h + 34), status, fill="#414b55", font=small)
sheet.save(out_path, optimize=True)
print(f"Created {out_path} ({sheet.width}x{sheet.height}), {len(assets)} captures")
