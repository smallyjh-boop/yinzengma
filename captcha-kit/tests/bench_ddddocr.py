"""实测 ddddocr 在本地测试集上的表现，决定是否值得集成。"""
import json
import os
import sys
import time

GEN = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'fixtures', 'gen')

import ddddocr

ocr = ddddocr.DdddOcr(show_ad=False)

print('== 文字码识别 ==')
truth = json.load(open(os.path.join(GEN, 'text_truth.json')))
ok = 0
for t in truth:
    for variant in [t['file'], t['file'].replace('.png', '.jpg')]:
        p = os.path.join(GEN, variant)
        with open(p, 'rb') as f:
            r = ocr.classification(f.read())
        hit = r.lower() == t['text'].lower()
        ok += hit
        print(f"  {'ok  ' if hit else 'FAIL'} {variant:<14} 真值={t['text']:<6} ddddocr={r}")
print(f'  文字码准确率: {ok}/{len(truth) * 2}')

print('\n== 滑块缺口（slide_match） ==')
slide = ddddocr.DdddOcr(det=False, ocr=False, show_ad=False)
truth_s = json.load(open(os.path.join(GEN, 'slide_truth.json')))
ok_s = 0
for t in truth_s:
    with open(os.path.join(GEN, t['piece']), 'rb') as f:
        pb = f.read()
    with open(os.path.join(GEN, t['bg']), 'rb') as f:
        bb = f.read()
    try:
        res = slide.slide_match(pb, bb, simple_target=True)
        x1 = res['target'][0]
        err = abs(x1 - t['gap_x'])
        hit = err <= 6
        ok_s += hit
        print(f"  {'ok  ' if hit else 'FAIL'} {t['bg']:<16} 真值={t['gap_x']} ddddocr={x1} 误差={err}px")
    except Exception as e:
        print(f'  ERR {t["bg"]}: {e}')
print(f'  滑块准确率: {ok_s}/{len(truth_s)}')

print('\n== 单字符切分图识别 ==')
seg_dir = os.path.join(GEN, 'seg')
if os.path.isdir(seg_dir):
    segs = sorted(x for x in os.listdir(seg_dir) if x.endswith('.strip.png'))
    print(f'  找到 {len(segs)} 张拼接条')
    for s in segs[:4]:
        with open(os.path.join(seg_dir, s), 'rb') as f:
            r = ocr.classification(f.read())
        print(f'    {s}: {r}')
