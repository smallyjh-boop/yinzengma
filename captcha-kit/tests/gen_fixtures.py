"""
生成测试 fixture：带已知真值的验证码图像。
用于验证滑块缺口检测、文字切分、旋转角度等算法。

输出到 tests/fixtures/gen/
"""
from PIL import Image, ImageDraw, ImageFont, ImageFilter
import os, json, random, math

OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'fixtures', 'gen')
os.makedirs(OUT, exist_ok=True)

def font(size):
    for p in [
        r'C:\Windows\Fonts\arialbd.ttf',
        r'C:\Windows\Fonts\arial.ttf',
        r'C:\Windows\Fonts\segoeui.ttf',
    ]:
        if os.path.exists(p):
            try:
                return ImageFont.truetype(p, size)
            except Exception:
                pass
    return ImageFont.load_default()

def save(im, name, **kw):
    p = os.path.join(OUT, name)
    im.save(p, **kw)
    return p

# ── 1. 文字验证码：4 位数字字母，带干扰线和噪点 ───────────────────────────
def make_text_captcha(seed, text, w=160, h=50):
    random.seed(seed)
    im = Image.new('RGB', (w, h), (250, 250, 248))
    dr = ImageDraw.Draw(im)
    # 背景噪点
    for _ in range(140):
        dr.point((random.randint(0, w - 1), random.randint(0, h - 1)), fill=(random.randint(120, 210),) * 3)
    # 干扰线
    for _ in range(2):
        pts = [(0, random.randint(0, h - 1))]
        for x in range(0, w + 10, 20):
            pts.append((x, random.randint(0, h - 1)))
        dr.line(pts, fill=(random.randint(60, 150),) * 3, width=1)
    f = font(34)
    # 等距排布
    n = len(text)
    step = w // (n + 1)
    for i, ch in enumerate(text):
        x = step * (i + 1) - 10 + random.randint(-3, 3)
        y = random.randint(3, 10)
        dr.text((x, y), ch, font=f, fill=(random.randint(10, 70),) * 3)
    return im

texts = ['A7K9', '3821', 'M4XZ', '7B3Q', '96QD', 'P2W8']
meta_text = []
for i, t in enumerate(texts):
    im = make_text_captcha(100 + i, t)
    name = f'text_{i}.png'
    save(im, name)
    # 同时存 jpg 版本验证压缩鲁棒性
    save(im, f'text_{i}.jpg', quality=88)
    meta_text.append({'file': name, 'text': t})
json.dump(meta_text, open(os.path.join(OUT, 'text_truth.json'), 'w'), indent=2)

# ── 2. 滑块缺口：背景 + 拼图块，已知真值 x ───────────────────────────────
def make_slide(seed, gap_x, w=320, h=160, piece=52):
    random.seed(seed)
    # 背景：渐变 + 随机色块，制造纹理
    im = Image.new('RGB', (w, h), (255, 255, 255))
    dr = ImageDraw.Draw(im)
    for y in range(h):
        r = int(90 + 100 * (y / h))
        g = int(140 + 80 * (y / h))
        b = int(200 - 60 * (y / h))
        dr.line([(0, y), (w, y)], fill=(r, g, b))
    for _ in range(28):
        x0 = random.randint(-20, w)
        y0 = random.randint(-20, h)
        s = random.randint(20, 90)
        dr.ellipse([x0, y0, x0 + s, y0 + s],
                   fill=(random.randint(40, 230), random.randint(40, 230), random.randint(40, 230)))
    im = im.filter(ImageFilter.GaussianBlur(0.4))
    dr = ImageDraw.Draw(im)

    gap_y = (h - piece) // 2 + random.randint(-12, 12)
    # 真实缺口：挖掉一块并加深边缘
    hole = im.crop((gap_x, gap_y, gap_x + piece, gap_y + piece))
    dark = Image.new('RGB', (piece, piece), (30, 30, 30))
    im.paste(Image.blend(hole, dark, 0.62), (gap_x, gap_y))
    dr.rectangle([gap_x, gap_y, gap_x + piece - 1, gap_y + piece - 1],
                 outline=(255, 255, 255), width=2)

    bg = im.copy()
    # 拼图块：从左边缘取一块，加描边
    piece_img = im.crop((0, gap_y, piece, gap_y + piece)).copy()
    pd = ImageDraw.Draw(piece_img)
    pd.rectangle([0, 0, piece - 1, piece - 1], outline=(255, 255, 255), width=2)
    return bg, piece_img, gap_y

meta_slide = []
for i, gx in enumerate([148, 205, 96, 231, 172, 118]):
    bg, pc, gy = make_slide(200 + i, gx)
    save(bg, f'slide_bg_{i}.png')
    save(pc, f'slide_piece_{i}.png')
    meta_slide.append({'bg': f'slide_bg_{i}.png', 'piece': f'slide_piece_{i}.png',
                       'gap_x': gx, 'gap_y': gy, 'piece_w': 52})
json.dump(meta_slide, open(os.path.join(OUT, 'slide_truth.json'), 'w'), indent=2)

# ── 3. 旋转验证码：外圈带标记，已知需要旋转的角度 ────────────────────────
def make_rotate(seed, angle, size=180):
    random.seed(seed)
    im = Image.new('RGB', (size, size), (18, 22, 30))
    dr = ImageDraw.Draw(im)
    cx, cy = size // 2, size // 2
    r = size // 2 - 6
    # 背景环
    dr.ellipse([cx - r, cy - r, cx + r, cy + r], outline=(70, 80, 100), width=2)
    # 中心图
    dr.ellipse([cx - 40, cy - 40, cx + 40, cy + 40], fill=(40, 60, 90))
    # 不对称特征：顶部箭头 + 右上色块，用于判定旋转
    dr.polygon([(cx, cy - r + 6), (cx - 14, cy - r + 30), (cx + 14, cy - r + 30)], fill=(255, 200, 60))
    dr.rectangle([cx + 26, cy - r + 4, cx + 46, cy - r + 24], fill=(255, 80, 80))
    dr.rectangle([cx - 46, cy + r - 24, cx - 26, cy + r - 4], fill=(90, 255, 160))
    return im.rotate(angle, resample=Image.BICUBIC, fillcolor=(18, 22, 30))

meta_rot = []
for i, ang in enumerate([35, -52, 78, 140, -118, 22]):
    im = make_rotate(300 + i, ang)
    save(im, f'rot_{i}.png')
    meta_rot.append({'file': f'rot_{i}.png', 'angle': ang})
json.dump(meta_rot, open(os.path.join(OUT, 'rotate_truth.json'), 'w'), indent=2)

print('generated in', OUT)
for f in sorted(os.listdir(OUT)):
    print(' ', f, os.path.getsize(os.path.join(OUT, f)))
