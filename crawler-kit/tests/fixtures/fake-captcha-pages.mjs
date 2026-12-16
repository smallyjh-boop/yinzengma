/**
 * 四类验证码的假页面服务（联合实战测试用）。
 *
 * 每个页面都是"自己能判定过没过"的：
 *   用户/机器人的操作 → 页面自己算结果 → 写进 #status[data-ok]
 * 所以校验不依赖我们自己的求解器，避免"自己判自己"。
 *
 *   GET /slide   滑块：把手拖到缺口（180px）
 *   GET /rotate  旋转：把转盘上的标记拖回正上方
 *   GET /click   点选：点中图里的 4 个字形
 *   GET /text    文字码：输入图里的 4 个字符（大小写不敏感）
 *
 * 启动：node tests/fixtures/fake-captcha-pages.mjs [--port=18888]
 */
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodePng } from '../../../captcha-kit/core/image/png.ts';

const PORT = Number((process.argv.find((a) => a.startsWith('--port=')) ?? '').split('=')[1] ?? 18888);
const W = 320;
const H = 160;

// ── 图像工具 ─────────────────────────────────────────────────────────────
function blank(w = W, h = H, bg = [250, 250, 248]) {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = bg[0];
    data[i * 4 + 1] = bg[1];
    data[i * 4 + 2] = bg[2];
    data[i * 4 + 3] = 255;
  }
  return { width: w, height: h, data, hasAlpha: true };
}

function put(img, x, y, c) {
  x = Math.round(x);
  y = Math.round(y);
  if (x < 0 || y < 0 || x >= img.width || y >= img.height) return;
  const i = (y * img.width + x) * 4;
  img.data[i] = c[0];
  img.data[i + 1] = c[1];
  img.data[i + 2] = c[2];
  img.data[i + 3] = 255;
}

async function dataUri(img) {
  const png = await encodePng(img.data, img.width, img.height, { alpha: true });
  return 'data:image/png;base64,' + Buffer.from(png).toString('base64');
}

// ── 1) 滑块 ──────────────────────────────────────────────────────────────
const GAP_X = 180;
const GAP_Y = 52;
const PIECE = 52;

function slideImages() {
  const bg = blank();
  for (let y = 0; y < H; y++) {
    const t = y / (H - 1);
    for (let x = 0; x < W; x++) put(bg, x, y, [Math.round(40 + t * 110), Math.round(90 + t * 80), Math.round(150 + t * 40)]);
  }
  for (let i = 0; i < 60; i++) {
    const cx = (i * 53) % W;
    const cy = (i * 37) % H;
    for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
      if (dx * dx + dy * dy <= 9) put(bg, cx + dx, cy + dy, [30, 70, 120]);
    }
  }
  // 缺口：深色方块
  for (let y = GAP_Y; y < GAP_Y + PIECE; y++) for (let x = GAP_X; x < GAP_X + PIECE; x++) put(bg, x, y, [18, 18, 18]);

  const piece = blank(PIECE, PIECE, [0, 0, 0]);
  for (let y = 0; y < PIECE; y++) for (let x = 0; x < PIECE; x++) put(piece, x, y, [220, 90, 70]);
  return { bg, piece };
}

// ── 2) 旋转 ──────────────────────────────────────────────────────────────
const ROT_SIZE = 180;
const ROT_CENTER = ROT_SIZE / 2;
const ROT_RADIUS = 62;
/** 标记初始角度（度，从 12 点顺时针为正） */
const MARKER_ANGLE = 35;

function rotateImage() {
  const img = blank(ROT_SIZE, ROT_SIZE, [245, 245, 242]);
  // 圆盘
  for (let y = 0; y < ROT_SIZE; y++) {
    for (let x = 0; x < ROT_SIZE; x++) {
      const d = Math.hypot(x - ROT_CENTER, y - ROT_CENTER);
      if (d <= ROT_RADIUS + 10 && d >= 4) put(img, x, y, [70, 110, 180]);
    }
  }
  // 注意：这里刻意不画"正上方参考刻度"。
  // 真实旋转验证码只有一个朝向标记；画了参考刻度后，0° 的刻度会比
  // 35° 的标记更强，检测器会把主导峰认成刻度，报出"不需要旋转"。
  // 标记：当前在 MARKER_ANGLE 处的亮色楔形，半径落在检测的环形带内（0.5~0.95R）
  const rad = (MARKER_ANGLE * Math.PI) / 180;
  for (let d = 30; d <= ROT_RADIUS - 2; d++) {
    for (let w = -5; w <= 5; w++) {
      const a = rad + w / d;
      put(img, ROT_CENTER + d * Math.sin(a), ROT_CENTER - d * Math.cos(a), [250, 220, 60]);
    }
  }
  // 中心把手
  for (let dy = -6; dy <= 6; dy++) for (let dx = -6; dx <= 6; dx++) {
    if (dx * dx + dy * dy <= 36) put(img, ROT_CENTER + dx, ROT_CENTER + dy, [250, 250, 250]);
  }
  return img;
}

// ── 3) 点选 ──────────────────────────────────────────────────────────────
const CLICK_TARGETS = [
  { x: 60, y: 50, shape: 'circle' },
  { x: 150, y: 105, shape: 'square' },
  { x: 235, y: 55, shape: 'triangle' },
  { x: 270, y: 120, shape: 'diamond' },
];
const CLICK_TOL_PX = 16;

function clickImage() {
  const img = blank();
  for (const t of CLICK_TARGETS) {
    const r = 15;
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        const ax = Math.abs(dx);
        const ay = Math.abs(dy);
        let inside = false;
        if (t.shape === 'circle') inside = dx * dx + dy * dy <= r * r;
        else if (t.shape === 'square') inside = ax <= r * 0.8 && ay <= r * 0.8;
        else if (t.shape === 'triangle') inside = dy <= r * 0.8 && dy >= -r * 0.8 && ax <= (r * 0.85 * (dy + r * 0.8)) / (r * 1.6);
        else inside = ax + ay <= r;
        if (inside) put(img, t.x + dx, t.y + dy, [35, 60, 110]);
      }
    }
  }
  return img;
}

// ── 4) 文字码：用真实字体渲染好的 fixture ────────────────────────────────
const TEXT_TRUTH = 'A7K9';
const TEXT_PNG = readFileSync(
  join(import.meta.dirname, '..', '..', '..', 'captcha-kit', 'fixtures', 'gen', 'text_0.png'),
);
// ── 页面模板 ─────────────────────────────────────────────────────────────
const CSS = `
  body { font-family: system-ui, sans-serif; background:#f4f5f7; padding:24px; margin:0 }
  .box { background:#fff; border-radius:10px; padding:16px; max-width:420px; box-shadow:0 1px 4px rgba(0,0,0,.1) }
  .cap { position:relative; display:block; user-select:none }
  .status { margin-top:10px; font-size:14px; color:#555 }
  .status[data-ok="1"] { color:#137333; font-weight:600 }
  .status[data-ok="0"] { color:#c5221f; font-weight:600 }
  .track { width:320px; height:44px; background:#e8eaed; border-radius:4px; margin-top:8px; position:relative }
  .slider-handle { position:absolute; left:0; top:0; width:44px; height:44px; background:#fff; border:1px solid #cbd5e1;
                   border-radius:4px; cursor:grab; display:flex; align-items:center; justify-content:center }
  .rot-handle { position:absolute; left:50%; top:50%; width:20px; height:20px; margin:-10px 0 0 -10px;
                background:#fff; border:2px solid #94a3b8; border-radius:50%; cursor:grab }
  input { width:100%; box-sizing:border-box; font-size:18px; padding:8px; letter-spacing:4px; text-align:center; margin-top:8px }
  h3 { margin:0 0 10px; font-size:15px }
`;

function page({ title, body, script }) {
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>${title}</title>
<style>${CSS}</style></head><body><div class="box"><h3>${title}</h3>${body}
<div class="status" id="status">状态：等待操作</div></div>
<script>${script}</script></body></html>`;
}

function slidePage(bgUri, pieceUri) {
  return page({
    title: '滑块验证码',
    body: `
      <div class="cap"><img class="captcha-bg slide-bg" src="${bgUri}" style="display:block">
        <img class="piece slide-piece" src="${pieceUri}" style="position:absolute;left:0;top:${GAP_Y}px;pointer-events:none"></div>
      <div class="track" id="track"><div class="slider-handle" id="handle">»</div></div>`,
    script: `
      const GAP = ${GAP_X};
      const track = document.getElementById('track');
      const handle = document.getElementById('handle');
      const piece = document.querySelector('.piece');
      const status = document.getElementById('status');
      let dragging = false, baseX = 0, cur = 0;
      const maxX = 320 - handle.clientWidth;
      function setX(px) {
        cur = Math.max(0, Math.min(px, maxX));
        handle.style.left = cur + 'px';
        piece.style.left = cur + 'px';
      }
      handle.addEventListener('mousedown', (e) => { dragging = true; baseX = e.clientX - cur; e.preventDefault(); });
      window.addEventListener('mousemove', (e) => { if (dragging) setX(e.clientX - baseX); });
      window.addEventListener('mouseup', () => {
        if (!dragging) return;
        dragging = false;
        const moved = Math.round(cur);
        const ok = Math.abs(moved - GAP) <= 4;
        status.textContent = (ok ? 'PASS' : 'FAIL') + ' 拖动 ' + moved + 'px，目标 ' + GAP + 'px';
        status.dataset.ok = ok ? '1' : '0';
      });`,
  });
}

function rotatePage(uri) {
  return page({
    title: '旋转验证码',
    body: `<div class="cap" id="disc" style="width:${ROT_SIZE}px;height:${ROT_SIZE}px;position:relative;margin:0 auto">
             <img id="disc-img" src="${uri}" style="display:block;width:${ROT_SIZE}px;height:${ROT_SIZE}px">
             <div class="rot-handle" id="rot-handle"></div></div>`,
    script: `
      const CENTER = ${ROT_CENTER};
      const MARKER = ${MARKER_ANGLE};
      const disc = document.getElementById('disc-img');
      const status = document.getElementById('status');
      const rectOf = () => document.getElementById('disc').getBoundingClientRect();
      let dragging = false, last = null, applied = 0, moves = 0, skipped = 0;
      const norm = (a) => { while (a > 180) a -= 360; while (a < -180) a += 360; return a; };
      window.addEventListener('mousedown', () => { dragging = true; last = null; });
      window.addEventListener('mousemove', (e) => {
        if (!dragging) return;
        const r = rectOf();
        const dx = e.clientX - (r.left + r.width / 2);
        const dy = e.clientY - (r.top + r.height / 2);
        if (Math.hypot(dx, dy) < 12) { skipped++; return; }   // 太靠近圆心时角度不稳定
        const a = Math.atan2(dx, -dy) * 180 / Math.PI; // 12 点方向为 0，顺时针为正
        moves++;
        if (last === null) { last = a; return; }        // 首帧只定基准，不产生旋转
        applied += norm(a - last);
        last = a;
        disc.style.transform = 'rotate(' + applied + 'deg)';
      });
      window.addEventListener('mouseup', () => {
        if (!dragging) return;
        dragging = false;
        const err = Math.abs(norm(applied + MARKER));
        const ok = err <= 6;
        status.textContent = (ok ? 'PASS' : 'FAIL') + ' 旋转 ' + applied.toFixed(1) + '°，标记偏差 ' + err.toFixed(1) + '°'
          + '（move=' + moves + ' skip=' + skipped + '）';
        status.dataset.ok = ok ? '1' : '0';
      });`,
  });
}

function clickPage(uri) {
  return page({
    title: '点选验证码',
    body: `<div class="cap"><img id="captcha-img" src="${uri}" style="display:block;cursor:crosshair"></div>`,
    script: `
      const TARGETS = ${JSON.stringify(CLICK_TARGETS.map((t) => ({ x: t.x / W, y: t.y / H })))};
      const TOL = ${CLICK_TOL_PX};
      const img = document.getElementById('captcha-img');
      const status = document.getElementById('status');
      const hits = [];
      img.addEventListener('mousedown', (e) => {
        const r = img.getBoundingClientRect();
        const nx = (e.clientX - r.left) / r.width;
        const ny = (e.clientY - r.top) / r.height;
        hits.push({ nx, ny });
        const done = TARGETS.every((t) => hits.some((h) => Math.hypot((h.nx - t.x) * ${W}, (h.ny - t.y) * ${H}) <= TOL));
        status.textContent = (done ? 'PASS' : '已点 ' + hits.length + ' 个') + '（共 ' + TARGETS.length + ' 个目标）';
        status.dataset.ok = done ? '1' : '0';
      });`,
  });
}

function textPage(uri) {
  return page({
    title: '文字验证码',
    body: `<div class="cap"><img id="captcha-img" src="${uri}" style="display:block"></div>
           <input id="captcha-input" type="text" autocomplete="off" placeholder="输入图中字符">`,
    script: `
      const TRUTH = ${JSON.stringify(TEXT_TRUTH)};
      const input = document.getElementById('captcha-input');
      const status = document.getElementById('status');
      input.addEventListener('input', () => {
        const v = input.value.trim();
        if (!v) return;
        const ok = v.toUpperCase() === TRUTH.toUpperCase();   // 大小写不敏感
        status.textContent = (ok ? 'PASS' : 'FAIL') + ' 输入=' + v;
        status.dataset.ok = ok ? '1' : '0';
      });`,
  });
}

// ── 启动 ─────────────────────────────────────────────────────────────────
const { bg, piece } = slideImages();
const slideBgUri = await dataUri(bg);
const slidePieceUri = await dataUri(piece);
const rotateUri = await dataUri(rotateImage());
const clickUri = await dataUri(clickImage());
const textUri = 'data:image/png;base64,' + TEXT_PNG.toString('base64');

/**
 * canvas 绘制的文字码：DOM 里没有 <img>、没有 data URI、没有 background-image。
 * 这是 `page-captcha` 只能返回 needsScreenshot 的那一类，用来验证
 * 「bridge /ck/capture 截元素 → OCR」这条兜底链路。
 */
function canvasPage() {
  return page({
    title: 'Canvas 验证码',
    body: `<canvas id="cap-canvas" class="captcha-canvas" width="320" height="90"
             style="display:block;background:#fafaf8;border-radius:6px"></canvas>
           <input id="captcha-input" type="text" autocomplete="off" placeholder="输入图中字符">`,
    script: `
      const TRUTH = ${JSON.stringify(TEXT_TRUTH)};
      const cv = document.getElementById('cap-canvas');
      const ctx = cv.getContext('2d');
      // 手写字符：不用字体，避免不同机器字体差异导致截图内容不一致
      const GLYPHS = {
        'A': [[0,1],[0.5,0],[1,1]], // 两笔近似
        '7': [[0,0],[1,0],[0.35,1]],
        'K': [[0,0],[0,1]],
        '9': [[0.85,0.15],[0.35,0.2],[0.3,0.55],[0.7,0.6],[0.75,1]],
      };
      function drawGlyph(ch, x, y, w, h) {
        ctx.strokeStyle = '#20304a';
        ctx.lineWidth = 5;
        ctx.lineCap = 'round';
        ctx.beginPath();
        const strokes = GLYPHS[ch] ?? [[0,0],[1,1]];
        // 用折线近似字形，够 OCR 认出轮廓
        if (ch === 'A') {
          ctx.moveTo(x, y + h); ctx.lineTo(x + w / 2, y); ctx.lineTo(x + w, y + h);
          ctx.moveTo(x + w * 0.25, y + h * 0.6); ctx.lineTo(x + w * 0.75, y + h * 0.6);
        } else if (ch === '7') {
          ctx.moveTo(x, y); ctx.lineTo(x + w, y); ctx.lineTo(x + w * 0.4, y + h);
        } else if (ch === 'K') {
          ctx.moveTo(x, y); ctx.lineTo(x, y + h);
          ctx.moveTo(x + w, y); ctx.lineTo(x, y + h * 0.55); ctx.lineTo(x + w, y + h);
        } else if (ch === '9') {
          ctx.arc(x + w / 2, y + h * 0.32, w * 0.42, 0, Math.PI * 2);
          ctx.moveTo(x + w * 0.92, y + h * 0.32); ctx.lineTo(x + w * 0.55, y + h);
        } else {
          for (const [nx, ny] of strokes) {
            if (nx === strokes[0][0] && ny === strokes[0][1]) ctx.moveTo(x + nx * w, y + ny * h);
            else ctx.lineTo(x + nx * w, y + ny * h);
          }
        }
        ctx.stroke();
      }
      // 画在 canvas 上：位置固定，截图后应能被 OCR 认出
      const chars = TRUTH.split('');
      let gx = 24;
      for (const ch of chars) {
        drawGlyph(ch, gx, 18, 46, 54);
        gx += 66;
      }
      // 干扰点
      for (let i = 0; i < 40; i++) {
        ctx.fillStyle = 'rgba(120,130,150,0.5)';
        ctx.fillRect(Math.random() * 320, Math.random() * 90, 1.5, 1.5);
      }

      const input = document.getElementById('captcha-input');
      const status = document.getElementById('status');
      input.addEventListener('input', () => {
        const v = input.value.trim();
        if (!v) return;
        const ok = v.toUpperCase() === TRUTH.toUpperCase();
        status.textContent = (ok ? 'PASS' : 'FAIL') + ' 输入=' + v;
        status.dataset.ok = ok ? '1' : '0';
      });`,
  });
}

const ROUTES = {
  '/slide': slidePage(slideBgUri, slidePieceUri),
  '/rotate': rotatePage(rotateUri),
  '/click': clickPage(clickUri),
  '/text': textPage(textUri),
  '/canvas': canvasPage(),
};

const index = `<!doctype html><html><head><meta charset="utf-8"><title>联合实战测试</title><style>${CSS}</style></head>
<body><div class="box"><h3>四类验证码</h3><ul>
${Object.keys(ROUTES).map((k) => `<li><a href="${k}">${k}</a></li>`).join('\n')}
</ul></div></body></html>`;

const server = http.createServer((req, res) => {
  const path = new URL(req.url ?? '/', 'http://localhost').pathname;
  const body = path === '/' ? index : ROUTES[path];
  if (!body) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found: ' + path);
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(body);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('fake captcha pages: http://127.0.0.1:' + PORT + '/');
  for (const k of Object.keys(ROUTES)) console.log('  ' + k);
});

process.on('SIGTERM', () => server.close(() => process.exit(0)));
