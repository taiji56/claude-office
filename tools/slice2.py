"""v0.3 の追加の絵を切り分ける（社長・秘書・ディレクター・編集長、会議室の家具、パンクレコーズ）。
使い方: python tools/slice2.py
"""
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
from PIL import Image
import numpy as np
from scipy import ndimage
import importlib.util
spec = importlib.util.spec_from_file_location("s", Path(__file__).resolve().parent / "slice.py")
# slice.py は読み込むと全部切り直すので、必要な関数だけ写す
src = (Path(__file__).resolve().parent / "slice.py").read_text(encoding="utf-8").split("\nquad(\"chars1b")[0]
exec(src)

def quad_keep(file, names, keep_all=(), max_side=None):
    rgba = key_magenta(Image.open(RAW / file))
    w, h = rgba.size
    boxes = [(0, 0, w // 2, h // 2), (w // 2, 0, w, h // 2), (0, h // 2, w // 2, h), (w // 2, h // 2, w, h)]
    for box, name in zip(boxes, names):
        part = rgba.crop(box)
        if name not in keep_all:
            al = np.asarray(part)[..., 3] > 40
            lab, n = ndimage.label(ndimage.binary_dilation(al, iterations=6))
            if n > 1:
                sizes = ndimage.sum(al, lab, range(1, n + 1))
                keep = lab == (int(np.argmax(sizes)) + 1)
                arr = np.asarray(part).copy()
                arr[..., 3] = np.where(keep, arr[..., 3], 0)
                part = Image.fromarray(arr, "RGBA")
        crop_save(part, (0, 0, part.width, part.height), name, max_side=max_side)

quad_keep("chars3.png", ["char-ceo", "char-secretary", "char-director", "char-editor"], keep_all=("char-secretary",), max_side=360)
sheet("props2.png", ["prop-round-table", "prop-boss-desk", "prop-tray", "prop-report", "prop-chair", "prop-rope"], 2, max_side=460)
im = Image.open(RAW / "punk.png").convert("RGB")
im.resize((1152, 768), Image.LANCZOS).save(OUT / "punk-records.jpg", quality=88)
print("punk-records.jpg")
