// 本地伪造的滑块验证码页：滑块拖到位 = 校验通过（显示 PASS）。
// 仅用于验证 crawler-kit × captcha-kit 的全链路，不连任何真实站点。
import http from 'node:http';
import { deflateSync } from 'node:zlib';

const PORT = Number(process.env.PORT ?? 18888);
// 缺口在 x=180（图片 320 宽），滑块把手要拖 180px
const GAP_X = 180;
const GAP_Y = 60;
const PIECE_W = 52;

const BG_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="160">
  <rect width="320" height="160" fill="#3d6ea5"/>
  <g fill="#2a5080">${Array.from({ length: 40 }, (_, i) => `<circle cx="${(i * 47) % 320}" cy="${(i * 31) % 160}" r="4"/>`).join('')}</g>
  <rect x="${GAP_X}" y="${GAP_Y}" width="${PIECE_W}" height="${PIECE_W}" fill="#111" opacity="0.55"/>
</svg>`;
const PIECE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="${PIECE_W}" height="${PIECE_W}">
  <rect width="${PIECE_W}" height="${PIECE_W}" fill="#c33" opacity="0.9"/>
</svg>`;

// 把 SVG 编码成 PNG data URI（captcha-kit 只认 PNG/JPEG/GIF/BMP 魔数）
function svgToPngDataUri(svg, w, h) {
  return (async () => {
    const png = await svgToPng(svg, w, h);
    return 'data:image/png;base64,' + png.toString('base64');
  })();
}

// 极简 SVG -> PNG：用 zlib 手工拼 PNG（纯色块图，够用）
function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
async function svgToPng(svg, w, h) {
  // 简单解析 fill + opacity 的 <rect> 与 <circle>，够画这个假页
  void svg;
  // 背景 #3d6ea5，缺口块 #111@0.55 叠加
  const pixels = Buffer.alloc(w * h * 3);
  const putPixel = (x, y, r, g, b, a = 1) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    const i = (y * w + x) * 3;
    pixels[i] = Math.round(pixels[i] * (1 - a) + r * a);
    pixels[i + 1] = Math.round(pixels[i + 1] * (1 - a) + g * a);
    pixels[i + 2] = Math.round(pixels[i + 2] * (1 - a) + b * a);
  };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) putPixel(x, y, 0x3d, 0x6e, 0xa5);
  // 装饰圆点 #2a5080
  for (let i = 0; i < 40; i++) {
    const cx = (i * 47) % w, cy = (i * 31) % h;
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      if (dx * dx + dy * dy <= 16) putPixel(cx + dx, cy + dy, 0x2a, 0x50, 0x80);
    }
  }
  // 缺口 #111 @ 0.55
  for (let y = GAP_Y; y < GAP_Y + PIECE_W; y++) for (let x = GAP_X; x < GAP_X + PIECE_W; x++) putPixel(x, y, 0x11, 0x11, 0x11, 0.55);
  // 拼图块单独出图 #c33 @ 0.9
  if (w === PIECE_W && h === PIECE_W) {
    pixels.fill(0);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) putPixel(x, y, 0xcc, 0x33, 0x33, 0.9);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0; // filter none
    pixels.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3);
  }
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const BG_DATA_URI = await svgToPngDataUri(BG_SVG, 320, 160);
const PIECE_DATA_URI = await svgToPngDataUri(PIECE_SVG, PIECE_W, PIECE_W);

const PAGE = `<!doctype html>
<html lang="zh"><head><meta charset="utf-8">
<style>
  body { font-family: system-ui; background: #f3f4f6; padding: 40px; }
  .captcha-box { width: 320px; position: relative; user-select: none; }
  .captcha-bg { display: block; }
  .piece { position: absolute; left: 0; top: ${GAP_Y}px; pointer-events: none; }
  .track { width: 320px; height: 44px; background: #e5e7eb; margin-top: 8px; position: relative; border-radius: 4px; }
  .handle { position: absolute; left: 0; top: 0; width: 44px; height: 44px; background: #fff; border: 1px solid #cbd5e1;
            border-radius: 4px; cursor: grab; display: flex; align-items: center; justify-content: center; }
  .status { margin-top: 12px; font-size: 14px; }
</style></head>
<body>
  <div class="captcha-box" id="box">
    <img class="captcha-bg slide-bg" src="${BG_DATA_URI}">
    <img class="piece slide-piece" id="piece" src="${PIECE_DATA_URI}">
  </div>
  <div class="track" id="track"><div class="slider-handle handle" id="handle">»</div></div>
  <div class="status" id="status">状态：等待拖动</div>
<script>
  const handle = document.getElementById('handle');
  const piece = document.getElementById('piece');
  const status = document.getElementById('status');
  const track = document.getElementById('track');
  const GAP = ${GAP_X};
  const SCALE = 320 / track.clientWidth; // 页面渲染宽 -> 图像素
  let dragging = false, startX = 0, current = 0;

  function setX(px) {
    current = Math.max(0, Math.min(px, track.clientWidth - handle.clientWidth));
    handle.style.left = current + 'px';
    piece.style.left = current + 'px';
  }

  handle.addEventListener('mousedown', (e) => {
    dragging = true; startX = e.clientX - current; e.preventDefault();
    status.textContent = '状态：拖动中';
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    setX(e.clientX - startX);
  });
  window.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    const moved = current * SCALE;
    const ok = Math.abs(moved - GAP) <= 4;
    status.textContent = ok
      ? 'PASS 拖动 ' + moved.toFixed(1) + 'px'
      : 'FAIL 拖动 ' + moved.toFixed(1) + 'px，需要 ' + GAP;
    status.dataset.ok = ok ? '1' : '0';
  });
  window.__state = () => ({ moved: current * (320 / track.clientWidth), gap: GAP });
</script>
</body></html>`;

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(PAGE);
});

await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
console.log('fake slide captcha page: http://127.0.0.1:' + PORT + '/  gap=' + GAP_X);
process.on('SIGTERM', () => server.close(() => process.exit(0)));