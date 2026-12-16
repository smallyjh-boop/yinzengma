"""
抽取 ddddocr 模型并打印 ONNX 签名。
用途：确认预处理（输入尺寸/归一化）与后处理（输出形状/字符集）怎么写。
输出：把模型和字符集复制到 captcha-kit/models/
"""
import json
import os
import shutil
import zipfile

OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'models')
os.makedirs(OUT, exist_ok=True)

WHL = os.path.expandvars(r'%TEMP%\dddd\ddddocr-1.6.1-py3-none-any.whl')
z = zipfile.ZipFile(WHL)

# 1. 抽模型（小模型优先，先验证链路）
wanted = {
    'ddddocr/common_old.onnx': 'text_old.onnx',
    'ddddocr/common.onnx': 'text_beta.onnx',
    'ddddocr/common_det.onnx': 'det.onnx',
}
for src, dst in wanted.items():
    target = os.path.join(OUT, dst)
    if os.path.exists(target):
        print(f'已存在，跳过 {dst}')
        continue
    with z.open(src) as f, open(target, 'wb') as o:
        shutil.copyfileobj(f, o)
    print(f'抽取 {dst} ({os.path.getsize(target):,} bytes)')

# 2. 抽字符集：ddddocr 用 base64 存了一个 charset json
#    从 common_old 的 metadata 或独立 charset 文件里找
charset_names = [n for n in z.namelist() if 'charset' in n.lower() or n.endswith('.json')]
print('\n候选字符集文件:')
for n in charset_names:
    print(f'  {n} ({z.getinfo(n).file_size} bytes)')

# ddddocr 1.x 把字符集 base64 后内嵌在代码里，尝试解码
import base64
import re

for code_name in ['ddddocr/model_loader.py', 'ddddocr/models/model_loader.py']:
    if code_name in z.namelist():
        code = z.read(code_name).decode('utf-8', 'ignore')
        # 找形如 charset = base64.b64decode("....").decode()
        m = re.search(r'b64decode\(\s*["\']([^"\']+)["\']', code)
        if m:
            try:
                decoded = base64.b64decode(m.group(1)).decode('utf-8')
                cs = os.path.join(OUT, 'charset_old.json')
                open(cs, 'w', encoding='utf-8').write(decoded)
                print(f'\n解码字符集 → {cs}')
                obj = json.loads(decoded)
                print(f'  字符数: {len(obj["word"])} word, {len(obj["image"])} image, channel={obj.get("channel")}')
                print(f'  前 20 个字符: {obj["word"][:20]}')
                print(f'  blank/特殊: {obj["word"][:2]}')
            except Exception as e:
                print(f'  解码失败: {e}')
        break
