/**
 * 识别控制台（单文件 HTML，零依赖，由桌面宿主挂在 GET /ui）。
 *
 * 做什么：
 *   1. 传图（拖拽 / 选择 / 粘贴 base64）→ 选题型 → 调 /v1/solve*
 *   2. 在 canvas 上把 captcha-kit 返回的 plan 画出来：
 *      滑块看拖动轨迹与缺口位置，点选看落点，旋转看弧线 —— 一眼判断"解得对不对"
 *   3. 面板显示 Provider 能力、key 用量、统计报告
 *
 * 全部内联，不引外部 CDN，断网也能用。
 */
export const CONSOLE_HTML = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>captcha-kit · 识别控制台</title>
<style>
  :root{--bg:#0d1117;--panel:#161b22;--panel2:#1c2430;--line:#30363d;--fg:#c9d1d9;--dim:#8b949e;
        --ok:#3fb950;--warn:#d29922;--err:#f85149;--accent:#58a6ff;--accent2:#a371f7}
  *{box-sizing:border-box}
  body{margin:0;font:14px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--bg);color:var(--fg)}
  header{padding:14px 20px;border-bottom:1px solid var(--line);display:flex;align-items:center;gap:14px;flex-wrap:wrap}
  h1{margin:0;font-size:16px;font-weight:600;letter-spacing:.2px}
  .badge{font-size:12px;padding:2px 8px;border-radius:99px;border:1px solid var(--line);color:var(--dim)}
  .badge.ok{color:var(--ok);border-color:#238636}
  .badge.err{color:var(--err);border-color:#8b2c25}
  main{display:grid;grid-template-columns:minmax(340px,1fr) minmax(420px,1.2fr);gap:16px;padding:16px 20px 40px}
  @media(max-width:900px){main{grid-template-columns:1fr}}
  section{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:14px}
  section h2{margin:0 0 10px;font-size:13px;font-weight:600;color:var(--dim);text-transform:uppercase;letter-spacing:.6px}
  label{display:block;font-size:12px;color:var(--dim);margin:10px 0 4px}
  input[type=text],input[type=number],select,textarea{width:100%;background:var(--panel2);color:var(--fg);
    border:1px solid var(--line);border-radius:6px;padding:7px 9px;font:inherit;font-size:13px}
  textarea{min-height:70px;resize:vertical;font-family:ui-monospace,Consolas,monospace;font-size:12px}
  .row{display:flex;gap:10px}.row>*{flex:1}
  button{background:#21262d;color:var(--fg);border:1px solid var(--line);border-radius:6px;padding:8px 14px;
    font:inherit;font-size:13px;cursor:pointer}
  button:hover{border-color:#8b949e}
  button.primary{background:#238636;border-color:#2ea043;color:#fff;font-weight:600}
  button.primary:disabled{opacity:.5;cursor:not-allowed}
  .drop{border:1.5px dashed var(--line);border-radius:8px;padding:16px;text-align:center;color:var(--dim);
    font-size:12px;cursor:pointer;transition:.15s}
  .drop:hover,.drop.on{border-color:var(--accent);color:var(--accent)}
  .kinds{display:flex;gap:6px;flex-wrap:wrap;margin-top:6px}
  .kinds button{padding:6px 10px;font-size:12px}
  .kinds button.on{background:#1f6feb;border-color:#388bfd;color:#fff}
  canvas{width:100%;background:#0b0f14;border:1px solid var(--line);border-radius:8px;display:block}
  pre{margin:0;background:#0b0f14;border:1px solid var(--line);border-radius:8px;padding:10px;overflow:auto;
    font-family:ui-monospace,Consolas,monospace;font-size:12px;max-height:260px}
  .kv{display:grid;grid-template-columns:auto 1fr;gap:4px 12px;font-size:13px;margin:8px 0 0}
  .kv span:nth-child(odd){color:var(--dim)}
  .pill{display:inline-block;padding:1px 7px;border-radius:99px;font-size:11px;background:#21262d;border:1px solid var(--line)}
  .pill.ok{color:var(--ok);border-color:#238636}.pill.warn{color:var(--warn);border-color:#9e6a03}
  .pill.err{color:var(--err);border-color:#8b2c25}
  .hint{font-size:11.5px;color:var(--dim);margin-top:6px}
  .flexrow{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
  .sep{height:1px;background:var(--line);margin:12px 0}
</style>
</head>
<body>
<header>
  <h1>captcha-kit · 识别控制台</h1>
  <span class="badge" id="ver">连接中…</span>
  <span class="badge" id="prov">providers</span>
  <span style="flex:1"></span>
  <span class="badge" id="ep"></span>
</header>

<main>
  <section>
    <h2>1 · 选择题型与素材</h2>
    <div class="kinds" id="kinds"></div>

    <label id="lbBg">图片（拖拽到下面，或点选）</label>
    <div class="drop" id="dropBg">点这里选图 · 也可直接 Ctrl+V 粘贴</div>
    <input type="file" id="fileBg" accept="image/*" hidden>

    <div id="pieceWrap" style="display:none">
      <label>拼图块（可选，给了精度更高）</label>
      <div class="drop" id="dropPiece">点这里选拼图块</div>
      <input type="file" id="filePiece" accept="image/*" hidden>
    </div>

    <div class="row">
      <div><label>字符数（文字码，可空）</label><input type="number" id="length" min="1" max="12" placeholder="自动"></div>
      <div><label>字符集限定（可空）</label><input type="text" id="charset" placeholder="如 ABC123"></div>
    </div>
    <div class="row">
      <div><label>随机种子 seed</label><input type="number" id="seed" value="7"></div>
      <div><label>检测最大边 maxSide</label><input type="number" id="maxSide" value="340"></div>
    </div>
    <label class="flexrow"><input type="checkbox" id="withPlan" checked style="width:auto"> 返回可回放动作（withPlan）</label>

    <div class="sep"></div>
    <div class="flexrow">
      <button class="primary" id="go">开始识别</button>
      <button id="clear">清空</button>
    </div>
    <div class="hint" id="sizeHint"></div>
  </section>

  <section>
    <h2>2 · 结果与动作回放</h2>
    <canvas id="cv" height="220"></canvas>
    <div class="kv" id="sum"><span>状态</span><span>等待识别</span></div>
    <div class="sep"></div>
    <h2>3 · 原始响应</h2>
    <pre id="json">（空）</pre>
  </section>

  <section style="grid-column:1/-1">
    <h2>服务面板</h2>
    <div class="flexrow">
      <button id="refresh">刷新 Provider / 用量 / 统计</button>
      <span class="hint" id="panelHint"></span>
    </div>
    <div class="sep"></div>
    <div class="row" style="align-items:flex-start">
      <div><label>Providers</label><pre id="pProviders" style="max-height:150px">—</pre></div>
      <div><label>用量 usage</label><pre id="pUsage" style="max-height:150px">—</pre></div>
      <div><label>统计 stats</label><pre id="pStats" style="max-height:150px">—</pre></div>
    </div>
  </section>
</main>

<script>
(function () {
  'use strict';
  var EP = location.origin;
  var KINDS = [
    { id: 'image_text', label: '文字码' },
    { id: 'slide_gap',  label: '滑块缺口' },
    { id: 'rotate',     label: '旋转角度' },
    { id: 'click_text', label: '点选' }
  ];
  var state = { kind: 'image_text', bg: null, piece: null, bgW: 0, bgH: 0, bgImg: null, last: null };
  var $ = function (id) { return document.getElementById(id); };

  // ── 题型切换 ──
  var kindsBox = $('kinds');
  KINDS.forEach(function (k) {
    var b = document.createElement('button');
    b.textContent = k.label;
    b.dataset.kind = k.id;
    if (k.id === state.kind) b.className = 'on';
    b.onclick = function () { setKind(k.id); };
    kindsBox.appendChild(b);
  });
  function setKind(id) {
    state.kind = id;
    Array.prototype.forEach.call(kindsBox.children, function (b) {
      b.className = b.dataset.kind === id ? 'on' : '';
    });
    $('pieceWrap').style.display = id === 'slide_gap' ? '' : 'none';
    $('lbBg').textContent = id === 'slide_gap' ? '背景图（含缺口）' : '图片';
    $('length').disabled = id !== 'image_text';
    $('charset').disabled = id !== 'image_text';
    draw();
  }

  // ── 读文件 ──
  function readFile(file, which) {
    var fr = new FileReader();
    fr.onload = function () {
      var b64 = String(fr.result).split(',')[1];
      setImage(which, b64);
    };
    fr.readAsDataURL(file);
  }
  function setImage(which, b64) {
    var img = new Image();
    img.onload = function () {
      if (which === 'bg') { state.bg = b64; state.bgImg = img; state.bgW = img.width; state.bgH = img.height; }
      else { state.piece = b64; }
      $('sizeHint').textContent = '已载入 ' + (which === 'bg' ? '主图' : '拼图块') + '：' +
        (which === 'bg' ? state.bgW + '×' + state.bgH : '尺寸 ' + img.width + '×' + img.height) +
        '  base64 ' + Math.round(b64.length / 1024) + 'KB';
      draw();
    };
    img.onerror = function () { $('sizeHint').textContent = '这个文件不是浏览器能解码的图片'; };
    img.src = 'data:image/png;base64,' + b64;
  }

  function wireDrop(zoneId, fileId, which) {
    var z = $(zoneId), f = $(fileId);
    z.onclick = function () { f.click(); };
    f.onchange = function () { if (f.files && f.files[0]) readFile(f.files[0], which); };
    ['dragenter', 'dragover'].forEach(function (ev) {
      z.addEventListener(ev, function (e) { e.preventDefault(); z.classList.add('on'); });
    });
    ['dragleave', 'drop'].forEach(function (ev) {
      z.addEventListener(ev, function (e) { e.preventDefault(); z.classList.remove('on'); });
    });
    z.addEventListener('drop', function (e) {
      var t = e.dataTransfer;
      if (t && t.files && t.files[0]) readFile(t.files[0], which);
    });
  }
  wireDrop('dropBg', 'fileBg', 'bg');
  wireDrop('dropPiece', 'filePiece', 'piece');

  window.addEventListener('paste', function (e) {
    var items = (e.clipboardData && e.clipboardData.items) || [];
    for (var i = 0; i < items.length; i++) {
      if (items[i].type.indexOf('image') === 0) {
        readFile(items[i].getAsFile(), 'bg');
        e.preventDefault();
        return;
      }
    }
    var text = e.clipboardData && e.clipboardData.getData('text');
    if (text && text.length > 200 && /^[A-Za-z0-9+/=\s]+$/.test(text.slice(0, 200))) {
      setImage('bg', text.replace(/\s+/g, ''));
      e.preventDefault();
    }
  });

  // ── 请求 ──
  function route() {
    if (state.kind === 'slide_gap') return '/v1/solve/slide_gap';
    if (state.kind === 'rotate') return '/v1/solve/rotate';
    if (state.kind === 'click_text') return '/v1/solve/click';
    return '/v1/solve';
  }
  function buildBody() {
    var b = { withPlan: $('withPlan').checked, seed: Number($('seed').value) || 7 };
    if (state.kind === 'slide_gap') {
      b.bg = state.bg;
      if (state.piece) b.piece = state.piece;
      b.maxSide = Number($('maxSide').value) || 340;
    } else {
      b.image = state.bg;
      if (state.kind === 'image_text') {
        var len = Number($('length').value); if (len > 0) b.length = len;
        var cs = $('charset').value.trim(); if (cs) b.charset = cs;
      }
    }
    return b;
  }

  $('go').onclick = async function () {
    if (!state.bg) { alert('先选一张图'); return; }
    var btn = $('go');
    btn.disabled = true; btn.textContent = '识别中…';
    var t0 = performance.now();
    try {
      var r = await fetch(EP + route(), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(buildBody())
      });
      var j = await r.json();
      state.last = j;
      $('json').textContent = JSON.stringify(j, null, 2);
      renderSummary(r.status, j, Math.round(performance.now() - t0));
      draw();
    } catch (e) {
      $('json').textContent = String(e);
      $('sum').innerHTML = '<span>错误</span><span style="color:var(--err)">' + String(e) + '</span>';
    } finally {
      btn.disabled = false; btn.textContent = '开始识别';
    }
  };

  $('clear').onclick = function () {
    state.bg = null; state.piece = null; state.bgImg = null; state.last = null;
    $('json').textContent = '（空）';
    $('sizeHint').textContent = '';
    $('sum').innerHTML = '<span>状态</span><span>等待识别</span>';
    draw();
  };

  function renderSummary(status, j, ms) {
    var err = j && j.error;
    if (err) {
      $('sum').innerHTML = '<span>HTTP</span><span style="color:var(--err)">' + status + ' · ' +
        esc(err.code) + '</span><span>原因</span><span>' + esc(err.message) + '</span>';
      return;
    }
    var rows = [];
    rows.push(['HTTP', String(status) + ' <span class="pill ok">ok</span>']);
    if (j.text !== undefined) rows.push(['识别文本', '<b style="font-size:16px;letter-spacing:2px">' + esc(j.text) + '</b>' +
      (j.caseInsensitive ? ' <span class="pill warn">大小写不敏感（模型输出小写）</span>' : '')]);
    if (j.angle !== undefined) rows.push(['角度', j.angle + '°']);
    if (j.distance !== undefined) {
      var d = '检测像素 ' + j.distance;
      if (j.distanceOriginal !== undefined) d += ' · 原图像素 ' + j.distanceOriginal;
      if (j.scale !== undefined && j.scale !== 1) d += ' · scale ' + j.scale.toFixed(3);
      rows.push(['拖动距离', d]);
    }
    if (j.points) rows.push(['候选点', String(j.points.length) + ' 个']);
    rows.push(['置信度', j.confidence !== undefined ? Number(j.confidence).toFixed(3) : '—']);
    rows.push(['Provider', esc(j.provider || '(本地算法)')]);
    if (j.source) rows.push(['来源', esc(j.source)]);
    if (j.elapsedMs !== undefined) rows.push(['服务端耗时', j.elapsedMs + 'ms']);
    rows.push(['往返耗时', ms + 'ms']);
    var step = j.plan && j.plan.steps && j.plan.steps[0];
    if (step) {
      if (step.action === 'drag') rows.push(['动作', 'drag · ' + step.track.length + ' 点 · ' + step.durationMs + 'ms · dx=' + step.totalDx]);
      if (step.action === 'click_sequence') rows.push(['动作', 'click_sequence · ' + step.clicks.length + ' 击']);
      if (step.action === 'rotate') rows.push(['动作', 'rotate · ' + step.direction + ' · 弧长 ' + step.dragDistance + 'px']);
      if (step.action === 'type') rows.push(['动作', 'type · 逐字延迟 ' + ((step.keystrokeDelayMs || []).length) + ' 项']);
    }
    $('sum').innerHTML = rows.map(function (r) {
      return '<span>' + r[0] + '</span><span>' + r[1] + '</span>';
    }).join('');
  }

  // ── canvas：画图 + 画 plan ──
  function draw() {
    var cv = $('cv');
    var dpr = window.devicePixelRatio || 1;
    var cssW = cv.clientWidth || 600;
    var cssH = 220;
    cv.width = Math.round(cssW * dpr);
    cv.height = Math.round(cssH * dpr);
    var g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, cssW, cssH);
    if (!state.bgImg) {
      g.fillStyle = '#8b949e';
      g.font = '13px system-ui';
      g.textAlign = 'center';
      g.fillText('载入图片后在这里显示识别位置与回放轨迹', cssW / 2, cssH / 2);
      return;
    }
    var pad = 10;
    var availW = cssW - pad * 2, availH = cssH - pad * 2;
    var s = Math.min(availW / state.bgW, availH / state.bgH);
    var dw = state.bgW * s, dh = state.bgH * s;
    var ox = pad + (availW - dw) / 2, oy = pad + (availH - dh) / 2;
    g.drawImage(state.bgImg, ox, oy, dw, dh);
    g.strokeStyle = '#30363d';
    g.lineWidth = 1;
    g.strokeRect(ox + .5, oy + .5, dw, dh);

    var j = state.last;
    if (!j) { overlayText(g, cssW, cssH, '识别后在此显示轨迹'); return; }
    if (j.error) { overlayText(g, cssW, cssH, j.error.code + ': ' + j.error.message, '#f85149'); return; }

    var step = j.plan && j.plan.steps && j.plan.steps[0];
    // 检测坐标 → 画布坐标：优先用原图尺寸（plan 就在原图空间）
    var ow = j.originalWidth || j.imageWidth || state.bgW;
    var oh = j.originalHeight || j.imageHeight || state.bgH;
    function px(x, y) { return { x: ox + (x / ow) * dw, y: oy + (y / oh) * dh }; }

    if (step && step.action === 'drag') {
      // 缺口框
      if (j.x !== undefined && j.scale) {
        var gx = j.x / j.scale, gy = j.y / j.scale, gw = j.w / j.scale, gh = j.h / j.scale;
        g.strokeStyle = '#3fb950'; g.lineWidth = 2;
        var p0 = px(gx, gy);
        g.strokeRect(p0.x, p0.y, (gw / ow) * dw, (gh / oh) * dh);
      }
      // 轨迹
      g.strokeStyle = '#58a6ff'; g.lineWidth = 1.6; g.beginPath();
      step.track.forEach(function (p, i) {
        var q = px(p.x, p.y);
        if (i === 0) g.moveTo(q.x, q.y); else g.lineTo(q.x, q.y);
      });
      g.stroke();
      var a = px(step.startPoint.px || 0, step.startPoint.py || 0);
      var b = px(step.targetPoint.px || ow, step.targetPoint.py || 0);
      dot(g, a.x, a.y, '#58a6ff');
      dot(g, b.x, b.y, '#3fb950');
      label(g, b.x, b.y, 'target dx=' + step.totalDx);
    } else if (step && step.action === 'click_sequence') {
      if (step.track) {
        g.strokeStyle = 'rgba(88,166,255,.55)'; g.lineWidth = 1.2; g.beginPath();
        step.track.forEach(function (p, i) {
          var q = px(p.x, p.y);
          if (i === 0) g.moveTo(q.x, q.y); else g.lineTo(q.x, q.y);
        });
        g.stroke();
      }
      step.clicks.forEach(function (c, i) {
        var q = px(c.point.px !== undefined ? c.point.px : c.point.nx * ow,
                   c.point.py !== undefined ? c.point.py : c.point.ny * oh);
        ring(g, q.x, q.y, '#a371f7');
        label(g, q.x, q.y, String(i + 1) + (c.label ? ' ' + c.label : ''));
      });
    } else if (step && step.action === 'rotate') {
      if (step.track) {
        g.strokeStyle = '#a371f7'; g.lineWidth = 1.6; g.beginPath();
        step.track.forEach(function (p, i) {
          var q = px(p.x, p.y);
          if (i === 0) g.moveTo(q.x, q.y); else g.lineTo(q.x, q.y);
        });
        g.stroke();
      }
      if (step.center) {
        var cc = px(step.center.px !== undefined ? step.center.px : step.center.nx * ow,
                    step.center.py !== undefined ? step.center.py : step.center.ny * oh);
        ring(g, cc.x, cc.y, '#8b949e');
        label(g, cc.x, cc.y, step.angle + '° ' + step.direction);
      }
    } else if (j.points && j.points.length) {
      j.points.forEach(function (p, i) {
        var q = px(p.x * ow, p.y * oh);
        ring(g, q.x, q.y, '#d29922');
        label(g, q.x, q.y, p.label || String(i + 1));
      });
    } else if (j.text !== undefined) {
      overlayText(g, cssW, cssH, j.text, '#3fb950', 22);
    }
  }

  function dot(g, x, y, c) { g.fillStyle = c; g.beginPath(); g.arc(x, y, 4, 0, 6.284); g.fill(); }
  function ring(g, x, y, c) {
    g.strokeStyle = c; g.lineWidth = 2;
    g.beginPath(); g.arc(x, y, 9, 0, 6.284); g.stroke();
    g.beginPath(); g.moveTo(x - 13, y); g.lineTo(x + 13, y); g.moveTo(x, y - 13); g.lineTo(x, y + 13); g.stroke();
  }
  function label(g, x, y, text) {
    g.font = '11px ui-monospace,Consolas,monospace';
    var w = g.measureText(text).width + 8;
    g.fillStyle = 'rgba(13,17,23,.82)';
    g.fillRect(x + 8, y - 18, w, 15);
    g.fillStyle = '#c9d1d9';
    g.fillText(text, x + 12, y - 7);
  }
  function overlayText(g, w, h, text, color, size) {
    g.fillStyle = color || '#8b949e';
    g.font = (size || 13) + 'px system-ui';
    g.textAlign = 'center';
    g.fillText(String(text), w / 2, h / 2);
    g.textAlign = 'left';
  }
  function esc(s) {
    return String(s === undefined ? '' : s).replace(/[&<>"]/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c];
    });
  }

  // ── 面板 ──
  async function getJson(p) {
    var r = await fetch(EP + p);
    return { status: r.status, body: await r.json().catch(function () { return null; }) };
  }
  async function loadPanels() {
    $('panelHint').textContent = '刷新中…';
    try {
      var h = await getJson('/health');
      var b = h.body || {};
      $('ver').textContent = 'v' + (b.version || '?');
      $('ver').className = 'badge ' + (b.status === 'ok' ? 'ok' : 'err');
      $('prov').textContent = 'providers ' + ((b.providers || []).length);
      $('ep').textContent = EP + ' · auth=' + (b.authEnabled ? 'on' : 'off');
      $('pProviders').textContent = JSON.stringify(b.providers || [], null, 2);
      var u = await getJson('/v1/usage');
      $('pUsage').textContent = u.status === 200 ? JSON.stringify(u.body, null, 2) : 'HTTP ' + u.status + '（未启用 API key 时无用量）';
      var s = await getJson('/v1/stats');
      $('pStats').textContent = s.status === 200 ? JSON.stringify(s.body, null, 2) : 'HTTP ' + s.status;
      $('panelHint').textContent = '已更新 ' + new Date().toLocaleTimeString();
    } catch (e) {
      $('panelHint').textContent = '刷新失败：' + e;
    }
  }
  $('refresh').onclick = loadPanels;
  window.addEventListener('resize', draw);

  setKind('image_text');
  draw();
  loadPanels();
})();
</script>
</body>
</html>`;
