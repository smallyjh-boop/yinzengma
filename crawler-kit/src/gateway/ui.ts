/**
 * 网关控制台（单文件 HTML，零依赖，挂在 GET /）。
 *
 * 之前这里只有一个 prompt 框 + JSON dump。现在给的是能真正干活的面板：
 *   1. 概览：health / providers / sites / identities / proxies 一屏看完
 *   2. 建任务：tenant + siteKey + URL 列表 + 抽取规则，提交后走 SSE 实时看事件
 *   3. 结果：逐条 verdict / 引擎 / 身份槽 / 代理 / 成本 / 错误
 *   4. 验证码：本次任务触发过几次求解、走的哪个 provider、解出什么动作
 *
 * 浏览器里 EventSource 没法带 Authorization 头，所以先 POST /v1/sse-ticket 领一张
 * 60s 一次性票据，再用 ?ticket= 订阅 —— 不把长期 token 拼进 URL。
 */
export const CONSOLE_HTML = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>CrawlerKit · 采集控制台</title>
<style>
  :root{--bg:#0d1117;--panel:#161b22;--panel2:#1c2430;--line:#30363d;--fg:#c9d1d9;--dim:#8b949e;
        --ok:#3fb950;--warn:#d29922;--err:#f85149;--accent:#58a6ff;--accent2:#a371f7}
  *{box-sizing:border-box}
  body{margin:0;font:14px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--bg);color:var(--fg)}
  header{padding:14px 20px;border-bottom:1px solid var(--line);display:flex;align-items:center;gap:12px;flex-wrap:wrap}
  h1{margin:0;font-size:16px;font-weight:600}
  .badge{font-size:12px;padding:2px 8px;border-radius:99px;border:1px solid var(--line);color:var(--dim)}
  .badge.ok{color:var(--ok);border-color:#238636}.badge.err{color:var(--err);border-color:#8b2c25}
  .badge.warn{color:var(--warn);border-color:#9e6a03}
  main{display:grid;grid-template-columns:minmax(360px,1fr) minmax(480px,1.3fr);gap:16px;padding:16px 20px 40px}
  @media(max-width:1000px){main{grid-template-columns:1fr}}
  section{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:14px}
  section h2{margin:0 0 10px;font-size:13px;font-weight:600;color:var(--dim);text-transform:uppercase;letter-spacing:.6px}
  label{display:block;font-size:12px;color:var(--dim);margin:10px 0 4px}
  input[type=text],input[type=password],textarea,select{width:100%;background:var(--panel2);color:var(--fg);
    border:1px solid var(--line);border-radius:6px;padding:7px 9px;font:inherit;font-size:13px}
  textarea{min-height:84px;resize:vertical;font-family:ui-monospace,Consolas,monospace;font-size:12px}
  .row{display:flex;gap:10px}.row>*{flex:1}
  button{background:#21262d;color:var(--fg);border:1px solid var(--line);border-radius:6px;padding:8px 14px;font:inherit;
    font-size:13px;cursor:pointer}
  button:hover{border-color:#8b949e}
  button.primary{background:#238636;border-color:#2ea043;color:#fff;font-weight:600}
  button.primary:disabled{opacity:.5;cursor:not-allowed}
  pre{margin:0;background:#0b0f14;border:1px solid var(--line);border-radius:8px;padding:10px;overflow:auto;
    font-family:ui-monospace,Consolas,monospace;font-size:12px;max-height:200px}
  table{width:100%;border-collapse:collapse;font-size:12.5px}
  th{text-align:left;color:var(--dim);font-weight:600;font-size:11.5px;text-transform:uppercase;letter-spacing:.4px;
    border-bottom:1px solid var(--line);padding:6px 8px}
  td{padding:6px 8px;border-bottom:1px solid #21262d;vertical-align:top}
  tr:hover td{background:#1a212b}
  .pill{display:inline-block;padding:1px 7px;border-radius:99px;font-size:11px;background:#21262d;border:1px solid var(--line)}
  .pill.ok{color:var(--ok);border-color:#238636}.pill.warn{color:var(--warn);border-color:#9e6a03}
  .pill.err{color:var(--err);border-color:#8b2c25}.pill.info{color:var(--accent);border-color:#1f6feb}
  .pill.cap{color:var(--accent2);border-color:#6e40c9}
  .hint{font-size:11.5px;color:var(--dim);margin-top:6px}
  .sep{height:1px;background:var(--line);margin:12px 0}
  .flexrow{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
  .kv{display:grid;grid-template-columns:auto 1fr;gap:3px 12px;font-size:12.5px}
  .kv span:nth-child(odd){color:var(--dim)}
  #events{max-height:300px;overflow:auto}
  .empty{color:var(--dim);font-size:12.5px;padding:10px 0}
</style>
</head>
<body>
<header>
  <h1>CrawlerKit · 采集控制台</h1>
  <span class="badge" id="bHealth">health…</span>
  <span class="badge" id="bSites">sites</span>
  <span class="badge" id="bSlot">slots</span>
  <span class="badge" id="bProxy">proxies</span>
  <span style="flex:1"></span>
  <span class="badge" id="bUrl"></span>
</header>

<main>
  <section>
    <h2>接入凭据</h2>
    <label>API Token（Bearer）</label>
    <input type="password" id="token" placeholder="dev-token">
    <div class="flexrow" style="margin-top:10px">
      <button id="saveToken">保存</button>
      <button id="refresh">刷新概览</button>
      <span class="hint" id="hintToken">存 localStorage，刷新页面不用重输</span>
    </div>

    <div class="sep"></div>
    <h2>新建采集任务</h2>
    <div class="row">
      <div><label>tenant</label><input type="text" id="tenant" value="demo"></div>
      <div><label>siteKey（留空则按域名推断）</label><input type="text" id="siteKey" placeholder="example.com"></div>
    </div>
    <label>URL 列表（一行一条）</label>
    <textarea id="urls">https://example.com/</textarea>
    <label>抽取规则（JSON 数组，可空）</label>
    <textarea id="extract" placeholder='[{"name":"title","kind":{"type":"css","expr":"h1"},"transform":["trim"]}]'></textarea>
    <div class="row">
      <div><label>最多尝试次数</label><input type="text" id="maxAttempts" value="3"></div>
      <div><label>幂等键前缀（可空）</label><input type="text" id="idem" placeholder="batch-1"></div>
    </div>
    <div class="flexrow" style="margin-top:12px">
      <button class="primary" id="submit">提交任务</button>
      <button id="cancel" disabled>取消</button>
      <span class="hint" id="hintJob"></span>
    </div>
    <div class="sep"></div>
    <div class="kv" id="siteInfo"><span>站点策略</span><span>选择 siteKey 后显示</span></div>
  </section>

  <section>
    <h2>实时事件（SSE）</h2>
    <div id="events"><div class="empty">还没有任务。左侧提交后会在这里逐条滚动。</div></div>
    <div class="sep"></div>
    <h2>结果</h2>
    <table>
      <thead><tr><th>seq</th><th>状态</th><th>HTTP</th><th>引擎</th><th>代理</th><th>耗时</th><th>错误/数据</th></tr></thead>
      <tbody id="results"><tr><td colspan="7" class="empty">暂无结果</td></tr></tbody>
    </table>
  </section>

  <section style="grid-column:1/-1">
    <h2>运行态概览</h2>
    <div class="row" style="align-items:flex-start">
      <div><label>health</label><pre id="pHealth">—</pre></div>
      <div><label>sites（策略）</label><pre id="pSites">—</pre></div>
      <div><label>identities（身份槽）</label><pre id="pIds">—</pre></div>
      <div><label>proxies（代理池）</label><pre id="pProxies">—</pre></div>
    </div>
  </section>
</main>

<script>
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var TOKEN_KEY = 'ck_console_token';
  var token = localStorage.getItem(TOKEN_KEY) || 'dev-token';
  var currentJob = null;
  var es = null;
  $('token').value = token;

  function authHeaders(extra) {
    var h = { authorization: 'Bearer ' + token };
    if (extra) for (var k in extra) h[k] = extra[k];
    return h;
  }
  async function api(path, opts) {
    opts = opts || {};
    var r = await fetch(path, {
      method: opts.method || 'GET',
      headers: authHeaders(opts.body ? { 'content-type': 'application/json' } : undefined),
      body: opts.body ? JSON.stringify(opts.body) : undefined
    });
    var text = await r.text();
    var body;
    try { body = text ? JSON.parse(text) : null; } catch (e) { body = text; }
    if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + (body && body.error ? body.error : text.slice(0, 200)));
    return body;
  }
  function esc(s) {
    return String(s === undefined ? '' : s).replace(/[&<>"]/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c];
    });
  }
  function setBadge(el, text, cls) { el.textContent = text; el.className = 'badge ' + (cls || ''); }

  $('saveToken').onclick = function () {
    token = $('token').value.trim();
    localStorage.setItem(TOKEN_KEY, token);
    $('hintToken').textContent = '已保存 ' + new Date().toLocaleTimeString();
    refresh();
  };

  // ── 概览 ──
  async function refresh() {
    try {
      var h = await (await fetch('/health')).json();
      setBadge($('bHealth'), 'health ' + (h.ok ? 'ok' : 'degraded'), h.ok ? 'ok' : 'err');
      $('pHealth').textContent = JSON.stringify(h, null, 2);
    } catch (e) { setBadge($('bHealth'), 'health 不可达', 'err'); }

    try {
      var s = await api('/v1/sites');
      var sites = (s && s.sites) || [];
      setBadge($('bSites'), 'sites ' + sites.length, '');
      $('pSites').textContent = JSON.stringify(sites.map(function (x) {
        return { siteKey: x.siteKey, tier: x.proxyTier, engine: x.enginePreference, rpm: x.rate };
      }), null, 2);
      var sel = $('siteKey');
      if (sel && !sel.value && sites.length) {
        sel.placeholder = sites.map(function (x) { return x.siteKey; }).join(' / ');
      }
    } catch (e) { setBadge($('bSites'), 'sites 需鉴权', 'warn'); $('pSites').textContent = String(e); }

    try {
      var ids = await api('/v1/identities');
      var stats = (ids && ids.stats) || {};
      setBadge($('bSlot'), 'slots ' + ((ids && ids.slots && ids.slots.length) || 0), '');
      $('pIds').textContent = JSON.stringify(stats, null, 2);
    } catch (e) { $('pIds').textContent = String(e); setBadge($('bSlot'), 'slots ?', 'warn'); }

    try {
      var p = await api('/v1/proxies');
      setBadge($('bProxy'), 'proxies ' + (p.total || 0), '');
      $('pProxies').textContent = JSON.stringify(p, null, 2);
    } catch (e) { $('pProxies').textContent = String(e); setBadge($('bProxy'), 'proxies ?', 'warn'); }

    $('bUrl').textContent = location.origin;
  }
  $('refresh').onclick = refresh;

  // ── 建任务 ──
  $('submit').onclick = async function () {
    var btn = $('submit');
    var urls = $('urls').value.split('\n').map(function (x) { return x.trim(); }).filter(Boolean);
    if (!urls.length) { alert('至少填一条 URL'); return; }
    var spec = {
      tenant: $('tenant').value.trim() || 'demo',
      siteKey: $('siteKey').value.trim() || undefined,
      requests: urls.map(function (u, i) {
        return { seq: i, url: u, idempotencyKey: ($('idem').value.trim() ? $('idem').value.trim() + '-' + i : undefined) };
      }),
      policy: { maxAttempts: Number($('maxAttempts').value) || 3 }
    };
    var ex = $('extract').value.trim();
    if (ex) {
      try { spec.requests[0].extract = JSON.parse(ex); }
      catch (e) { alert('抽取规则不是合法 JSON：' + e.message); return; }
    }
    btn.disabled = true; btn.textContent = '提交中…';
    var jobId = null;
    try {
      var r = await api('/v1/jobs', { method: 'POST', body: spec });
      jobId = r.job_id;
      currentJob = jobId;
      $('hintJob').textContent = 'job ' + jobId + ' 已受理';
      $('cancel').disabled = false;
      clearTables();
    } catch (e) {
      $('hintJob').textContent = '提交失败：' + e.message;
    } finally {
      btn.disabled = false; btn.textContent = '提交任务';
    }
    // 订阅放在 try 外面：领 ticket 失败不该被当成"任务提交失败"
    if (jobId) await subscribe(jobId);
  };

  $('cancel').onclick = async function () {
    if (!currentJob) return;
    try { await api('/v1/jobs/' + currentJob + '/cancel', { method: 'POST', body: {} }); }
    catch (e) { $('hintJob').textContent = '取消失败：' + e.message; }
    $('cancel').disabled = true;
  };

  function clearTables() {
    $('events').innerHTML = '';
    $('results').innerHTML = '';
  }

  // ── SSE：EventSource 不能带 header，先换一张短期一次性 ticket ──
  async function subscribe(jobId) {
    if (es) { es.close(); es = null; }
    let url;
    try {
      // ticket 用正常 Bearer 领取，URL 里只出现这张 60s 一次性票据
      var t = await api('/v1/sse-ticket', { method: 'POST', body: { jobId: jobId } });
      url = '/v1/jobs/' + jobId + '/events?ticket=' + encodeURIComponent(t.ticket);
    } catch (e) {
      $('hintJob').textContent = '事件流订阅失败：' + e.message;
      appendEvent({ status: 'stream_error', ts: Date.now(), error: '领不到 SSE ticket：' + e.message });
      return;
    }
    es = new EventSource(url);
    var done = false;

    es.onmessage = function (ev) {
      var p;
      try { p = JSON.parse(ev.data); } catch (e) { return; }
      appendEvent(p);
      if (p.verdict) appendResult(p);
      if (p.status === 'done' || p.status === 'failed' || p.status === 'blocked' || p.status === 'cancelled') {
        done = true;
        es.close(); es = null;
        $('cancel').disabled = true;
        $('hintJob').textContent = 'job ' + jobId + ' 结束：' + p.status;
        // 拉一次最终结果，补齐 SSE 可能漏掉的行
        api('/v1/jobs/' + jobId).then(function (job) {
          if (!job || !job.results) return;
          $('results').innerHTML = '';
          job.results.forEach(function (r) { appendResult({ seq: r.seq, verdict: r.verdict, http: r.status, engine: r.engine, identity: r.identity, cost: r.cost, error: r.error, data: r.data }); });
        }).catch(function () {});
      }
    };
    es.onerror = function () {
      if (!done) appendEvent({ status: 'stream_error', ts: Date.now(), error: 'SSE 断开（token 不对或网关已重启）' });
      es.close(); es = null;
    };
  }

  function verdictPill(v) {
    var cls = v === 'ok' ? 'ok' : v === 'captcha' ? 'cap' : v === 'challenge' ? 'warn' : v === 'rate_limited' ? 'warn' : v ? 'err' : '';
    return '<span class="pill ' + cls + '">' + esc(v || '—') + '</span>';
  }

  function appendEvent(p) {
    var box = $('events');
    var div = document.createElement('div');
    div.style.cssText = 'padding:5px 0;border-bottom:1px solid #21262d;font-size:12.5px';
    var parts = [];
    parts.push('<span class="pill">' + esc(new Date(p.ts || Date.now()).toLocaleTimeString()) + '</span>');
    if (p.seq !== undefined) parts.push('<span class="pill info">seq ' + p.seq + '</span>');
    parts.push(verdictPill(p.verdict || p.status));
    if (p.http) parts.push('<span class="pill">HTTP ' + p.http + '</span>');
    if (p.identity && p.identity.proxyHost) {
      parts.push('<span class="pill">' + esc(p.identity.proxyTier) + ' · ' + esc(p.identity.proxyHost) + '</span>');
    }
    if (p.cost && p.cost.ms) parts.push('<span class="pill">' + p.cost.ms + 'ms</span>');
    if (p.cost && p.cost.captchaUsd) parts.push('<span class="pill cap">$' + p.cost.captchaUsd.toFixed(4) + '</span>');
    if (p.error) parts.push('<span class="pill err">' + esc(String(p.error).slice(0, 120)) + '</span>');
    div.innerHTML = parts.join(' ');
    box.appendChild(div);
    box.scrollTop = box.scrollHeight;
  }

  function appendResult(p) {
    var tb = $('results');
    if (tb.querySelector('.empty')) tb.innerHTML = '';
    var tr = document.createElement('tr');
    var dataTxt = p.error ? '<span style="color:var(--err)">' + esc(String(p.error).slice(0, 160)) + '</span>'
      : esc(JSON.stringify(p.data || {}).slice(0, 160));
    tr.innerHTML =
      '<td>' + esc(p.seq) + '</td>' +
      '<td>' + verdictPill(p.verdict) + '</td>' +
      '<td>' + esc(p.http || (p.identity ? '' : '—')) + '</td>' +
      '<td>' + esc(p.engine || '—') + '</td>' +
      '<td>' + esc(p.identity && p.identity.proxyHost ? (p.identity.proxyTier + ' · ' + p.identity.proxyHost) : '—') + '</td>' +
      '<td>' + esc(p.cost && p.cost.ms ? p.cost.ms + 'ms' : '—') + '</td>' +
      '<td>' + dataTxt + '</td>';
    tb.appendChild(tr);
  }

  refresh();
  setInterval(function () { if (!currentJob) refresh(); }, 15000);
})();
</script>
</body>
</html>`;
