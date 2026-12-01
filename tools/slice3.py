"""v0.10: かわいくした秘書（ポワン）の絵を切り出す。使い方: python tools/slice3.py"""
from pathlib import Path
src = (Path(__file__).resolve().parent / "slice.py").read_text(encoding="utf-8").split("\nquad(\"chars1b")[0]
exec(src)
from PIL import Image
rgba = key_magenta(Image.open(RAW / "secretary2.png"))
crop_save(rgba, (0, 0, rgba.width, rgba.height), "char-secretary", max_side=360)
