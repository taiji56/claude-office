"""RPG 版の絵を切り分けて public/img/rpg/ に置き、人物の一覧（catalog.json）を作る。
使い方: python tools/slice_rpg.py
元の絵は assets/rpg/（OpenAI で作ったもの。作り方の指示は assets/rpg/prompts.tsv）
"""
import json, sys
from pathlib import Path
import numpy as np
from PIL import Image
sys.path.insert(0, str(Path(__file__).resolve().parent))
from rpg_cut import sheet

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / 'assets' / 'rpg'
OUT = ROOT / 'public' / 'img' / 'rpg'
OUT.mkdir(parents=True, exist_ok=True)

def save(im, name, h=300):
    if im.height > h: im = im.resize((round(im.width * h / im.height), h), Image.LANCZOS)
    im.save(OUT / f'{name}.png')

def key_magenta_parts(file, n_expect):
    a = np.asarray(Image.open(RAW / file).convert('RGB')).astype(int)
    r, g, b = a[..., 0], a[..., 1], a[..., 2]
    bg = (r > 170) & (b > 170) & (g < 120)
    al = np.where(bg, 0, 255).astype(np.uint8)
    im = Image.fromarray(np.dstack([a.astype(np.uint8), al]), 'RGBA')
    import cv2
    m = cv2.dilate((al > 0).astype(np.uint8), np.ones((15, 15), np.uint8))
    n, lab, st, _ = cv2.connectedComponentsWithStats(m)
    comps = sorted([i for i in range(1, n)], key=lambda i: -st[i, cv2.CC_STAT_AREA])[:n_expect]
    comps.sort(key=lambda i: (st[i, 1] // 200, st[i, 0]))  # 上から、左から
    out = []
    for i in comps:
        x, y, w, h = st[i, :4]
        part = np.asarray(im).copy(); part[lab != i, 3] = 0
        p = Image.fromarray(part, 'RGBA').crop((x, y, x + w, y + h))
        out.append(p.crop(p.getbbox()))
    return out

# 人材（職業ごとに 4 人。m=男性 f=女性。並びは 左上・右上・左下・右下）
JOBS = {
    'warrior':   ('戦士風',       'mfmf'),
    'knight':    ('騎士風',       'mmff'),
    'mage':      ('魔法使い風',   'mfmf'),
    'priest':    ('僧侶風',       'mfmf'),
    'martial':   ('格闘家風',     'mmff'),
    'sage':      ('賢者・有識者風', 'mmff'),
    'thief':     ('盗賊・斥候風', 'mmff'),
    'archer':    ('狩人風',       'mfmf'),
    'bard':      ('吟遊詩人・商人風', 'mffm'),
    'alchemist': ('錬金術師風',   'mmff'),
}
catalog = {'jobs': [], 'heroes': [], 'commanders': [], 'cats': [], 'monsters': [], 'bosses': []}
for job, (label, sexes) in JOBS.items():
    ims = sheet(str(RAW / f'job_{job}.png'))
    chars = []
    for i, im in enumerate(ims):
        name = f'{job}_{i}'; save(im, name); chars.append({'id': name, 'sex': sexes[i]})
    catalog['jobs'].append({'id': job, 'label': label, 'chars': chars})
    print(job)
for i, im in enumerate(sheet(str(RAW / 'heroes.png'))): save(im, f'hero_{i}'); catalog['heroes'].append({'id': f'hero_{i}', 'sex': 'mfmf'[i]})
for i, im in enumerate(sheet(str(RAW / 'commanders.png'))): save(im, f'commander_{i}'); catalog['commanders'].append({'id': f'commander_{i}', 'sex': 'mfmm'[i]})
for k, f in enumerate(['mon_a', 'mon_b', 'mon_c']):
    for i, im in enumerate(sheet(str(RAW / f'{f}.png'))): save(im, f'monster_{k * 4 + i}', 220); catalog['monsters'].append(f'monster_{k * 4 + i}')
for i, im in enumerate(key_magenta_parts('bosses.png', 4)): save(im, f'boss_{i}', 360); catalog['bosses'].append(f'boss_{i}')
CATS = [('cat_0', 'チャチャ', '茶トラ・青いベスト'), ('cat_1', 'シロ', '白猫・赤いマフラー'), ('cat_2', 'ハチ', 'ハチワレ・緑のマント')]
for (cid, nm, desc), im in zip(CATS, key_magenta_parts('cats.png', 3)): save(im, cid); catalog['cats'].append({'id': cid, 'name': nm, 'desc': desc})
PROPS = ['calendar', 'board', 'map', 'book', 'chest', 'campfire']
for n, im in zip(PROPS, sheet(str(RAW / 'props.png'), cols=3, rows=2)): save(im, 'prop_' + n, 240)
# 部屋の背景
for n in ['hq', 'tavern', 'lamp']:
    Image.open(RAW / f'room_{n}.png').convert('RGB').resize((1200, 800), Image.LANCZOS).save(OUT / f'room_{n}.jpg', quality=86)
# 知恵の塔（外から見た塔と、塔の中の書庫）
for a, b in [('tower_a', 'room_tower'), ('tower_b', 'tower_in')]:
    Image.open(RAW / f'{a}.png').convert('RGB').resize((1200, 800), Image.LANCZOS).save(OUT / f'{b}.jpg', quality=86)
# ダンジョンの背景: 左右反転をつなげて、切れ目なく流せる帯にする
for n in ['forest', 'cave', 'castle', 'snow']:
    im = Image.open(RAW / f'bg_{n}.png').convert('RGB').resize((768, 512), Image.LANCZOS)
    strip = Image.new('RGB', (1536, 512)); strip.paste(im, (0, 0)); strip.paste(im.transpose(Image.FLIP_LEFT_RIGHT), (768, 0))
    strip.save(OUT / f'bg_{n}.jpg', quality=84)
(OUT / 'catalog.json').write_text(json.dumps(catalog, ensure_ascii=False, indent=1), encoding='utf-8')
print('done')
