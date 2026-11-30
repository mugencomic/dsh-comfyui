"""Convert the delivered glass card PNGs (ai_logo_box, 1280x640) into the
plugin's bundled card art: 640x320 WebP with alpha, one file per brand family.

Usage:
  python tests/prep_cards_webp.py <src-dir> <dst-dir>

<src-dir> holds cards/<brand>.png + blank/glass_card_blank.png (see the zip's
README.txt). Output names are the family keys the client uses:
qwen, flux, krea2, zimage, anima, minimax-h3, ltx2-3, index-tts, blank.
"""

import sys
from pathlib import Path

from PIL import Image

SIZE = (640, 320)
QUALITY = 82

BLOBS = {
    "qwen": "cards/qwen.png",
    "flux": "cards/flux.png",
    "krea2": "cards/krea2.png",
    "zimage": "cards/zimage.png",
    "anima": "cards/anima.png",
    "minimax-h3": "cards/minimax-h3.png",
    "ltx2-3": "cards/ltx2-3.png",
    "index-tts": "cards/indexTTS.png",
    "blank": "blank/glass_card_blank.png",
}


def main() -> int:
    if len(sys.argv) != 3:
        print(__doc__)
        return 2
    src = Path(sys.argv[1])
    dst = Path(sys.argv[2])
    dst.mkdir(parents=True, exist_ok=True)
    total = 0
    for name, rel in BLOBS.items():
        path = src / rel
        if not path.is_file():
            print(f"missing: {path}")
            return 1
        with Image.open(path) as image:
            ico = image.convert("RGBA").resize(SIZE, Image.LANCZOS)
            out = dst / f"{name}.webp"
            ico.save(out, "WEBP", quality=QUALITY, method=6, alpha_quality=90)
        size = out.stat().st_size
        total += size
        print(f"{out.name}: {size / 1024:.1f} KiB")
    print(f"total: {total / 1024:.1f} KiB")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
