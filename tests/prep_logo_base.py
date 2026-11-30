import sys
from PIL import Image

OUT = r"D:\Documents\deepseek-harness\default-workspace\dsh-comfyui\tmp\session-8921ffa9-e7bd-45a0-879a-3958aa32c563\edit\qwen2.1-edit_00001.png"
REF = r"D:\Documents\deepseek-harness\default-workspace\logo_qwen_ref.jpg"
BASE = r"D:\Documents\deepseek-harness\default-workspace\logo_2x1_base.png"

# 1) inspect first output for real transparency
im = Image.open(OUT)
print("output:", im.size, im.mode)
rgba = im.convert("RGBA")
px = rgba.load()
corners = [px[0, 0], px[rgba.width - 1, 0], px[0, rgba.height - 1], px[rgba.width - 1, rgba.height - 1]]
print("corner RGBA:", corners)
mid = px[rgba.width // 2, rgba.height // 2]
print("center RGBA:", mid)

# 2) build a 2:1 (1408x704) white base carrying the logo bottom-right, partially cropped
ref = Image.open(REF).convert("RGBA")
# trim near-black bars: threshold on per-column mean luminance
import numpy as np
a = np.asarray(ref.convert("RGB")).astype(np.int16)
colmean = a.mean(axis=(0, 2))
rows = a.mean(axis=(1, 2))
print("col mean edges:", colmean[:24].astype(int).tolist(), "...", colmean[-24:].astype(int).tolist())
cols_ok = np.where(colmean > 120)[0]
rows_ok = np.where(rows > 120)[0]
x0, x1 = int(cols_ok[0]), int(cols_ok[-1]) + 1
y0, y1 = int(rows_ok[0]), int(rows_ok[-1]) + 1
logo = ref.crop((x0, y0, x1, y1))
print("logo crop:", logo.size, "from", ref.size)

W, H = 1408, 704
canvas = Image.new("RGBA", (W, H), (255, 255, 255, 255))
scale = 760 / logo.width
lg = logo.resize((int(logo.width * scale), int(logo.height * scale)), Image.LANCZOS)
# anchor so the logo overflows the right and bottom edges -> already cropped in the base
gx = W - int(lg.width * 0.82)
gy = H - int(lg.height * 0.72)
canvas.paste(lg, (gx, gy), lg)
canvas.convert("RGB").save(BASE)
print("base saved:", BASE, canvas.size, "logo at", (gx, gy), "logo size", lg.size)
