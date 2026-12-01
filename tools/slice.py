"""生成した画像（マゼンタ背景のシート）から背景を抜き、部品ごとに切り分けて public/img に保存する。
使い方: python tools/slice.py
"""
from pathlib import Path
import numpy as np
from PIL import Image
from scipy import ndimage

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "assets" / "raw"
OUT = ROOT / "public" / "img"
OUT.mkdir(parents=True, exist_ok=True)


def key_magenta(img: Image.Image) -> Image.Image:
    a = np.asarray(img.convert("RGB")).astype(np.int32)
    r, g, b = a[..., 0], a[..., 1], a[..., 2]
    # マゼンタらしさ: 赤と青が強く、緑が弱い
    mag = np.minimum(r, b) - g
    alpha = np.clip(255 - (mag - 60) * 255 / 80, 0, 255)  # mag>=140 で完全に透明
    alpha[mag < 60] = 255
    out = np.dstack([a, alpha]).astype(np.float32)
    # 縁のピンクのにじみを取る（半透明部分は緑に寄せる）
    edge = (alpha < 255) & (alpha > 0)
    m = np.minimum(r, b)
    out[..., 0] = np.where(edge, np.minimum(r, g + 40), r)
    out[..., 2] = np.where(edge, np.minimum(b, g + 40), b)
    _ = m
    return Image.fromarray(out.clip(0, 255).astype(np.uint8), "RGBA")


def components(rgba: Image.Image, min_area=3000, grow=12):
    al = np.asarray(rgba)[..., 3] > 40
    grown = ndimage.binary_dilation(al, iterations=grow)
    lab, n = ndimage.label(grown)
    boxes = []
    for sl in ndimage.find_objects(lab):
        ys, xs = sl
        area = al[ys, xs].sum()
        if area < min_area:
            continue
        boxes.append((xs.start, ys.start, xs.stop, ys.stop))
    return boxes


def order_grid(boxes, rows):
    boxes = sorted(boxes, key=lambda b: (b[1] + b[3]) / 2)
    per = len(boxes) // rows if rows else len(boxes)
    out = []
    for i in range(rows):
        row = boxes[i * per:(i + 1) * per]
        out += sorted(row, key=lambda b: b[0])
    return out


def crop_save(rgba, box, name, pad=4, max_side=None):
    x0, y0, x1, y1 = box
    al = np.asarray(rgba)[..., 3]
    sub = al[y0:y1, x0:x1] > 40
    ys, xs = np.where(sub)
    x0, x1 = x0 + xs.min() - pad, x0 + xs.max() + 1 + pad
    y0, y1 = y0 + ys.min() - pad, y0 + ys.max() + 1 + pad
    im = rgba.crop((max(0, x0), max(0, y0), x1, y1))
    if max_side and max(im.size) > max_side:
        s = max_side / max(im.size)
        im = im.resize((round(im.width * s), round(im.height * s)), Image.LANCZOS)
    im.save(OUT / f"{name}.png")
    print(name, im.size)


def sheet(file, names, rows, max_side=None):
    rgba = key_magenta(Image.open(RAW / file))
    boxes = components(rgba)
    if len(boxes) != len(names):
        print(f"!! {file}: {len(boxes)} 個見つかった（期待 {len(names)}）", boxes)
        boxes = sorted(boxes, key=lambda b: -(b[2] - b[0]) * (b[3] - b[1]))[:len(names)]
    for box, name in zip(order_grid(boxes, rows), names):
        crop_save(rgba, box, name, max_side=max_side)


def quad(file, names, max_side=None):
    """2x2 に並んだシートを 4 等分して切り出す（キャラ同士がくっついても大丈夫）"""
    rgba = key_magenta(Image.open(RAW / file))
    w, h = rgba.size
    boxes = [(0, 0, w // 2, h // 2), (w // 2, 0, w, h // 2), (0, h // 2, w // 2, h), (w // 2, h // 2, w, h)]
    for box, name in zip(boxes, names):
        # 区画の中で一番大きなかたまりだけ残す（隣のキャラのはみ出しを落とす）
        part = rgba.crop(box)
        al = np.asarray(part)[..., 3] > 40
        lab, n = ndimage.label(ndimage.binary_dilation(al, iterations=6))
        if n > 1:
            sizes = ndimage.sum(al, lab, range(1, n + 1))
            keep = lab == (int(np.argmax(sizes)) + 1)
            arr = np.asarray(part).copy()
            arr[..., 3] = np.where(keep, arr[..., 3], 0)
            part = Image.fromarray(arr, "RGBA")
        crop_save(part, (0, 0, part.width, part.height), name, max_side=max_side)


quad("chars1b.png", ["char-leader", "char-video", "char-writer", "char-research"], max_side=360)
quad("chars2b.png", ["char-account", "char-dev", "char-helper", "char-planner"], max_side=360)
sheet("props1.png", ["prop-desk", "prop-whiteboard", "prop-calendar", "prop-kanban", "prop-plant",
                     "prop-coffee", "prop-shelf", "prop-sofa", "prop-table"], 3, max_side=420)

# 床と壁（4 分割）
t = Image.open(RAW / "tiles.png").convert("RGB")
w, h = t.size
for (name, box) in [("tile-wood", (0, 0, w // 2, h // 2)), ("tile-carpet", (w // 2, 0, w, h // 2)),
                    ("tile-check", (0, h // 2, w // 2, h)), ("tile-wall", (w // 2, h // 2, w, h))]:
    im = t.crop((box[0] + 4, box[1] + 4, box[2] - 4, box[3] - 4)).resize((256, 256), Image.LANCZOS)
    im.save(OUT / f"{name}.png")
    print(name, im.size)
