/** 指标：计数器 / 直方图 / 仪表 + Prometheus 文本导出（零依赖）。 */

type Labels = Record<string, string>;

function keyOf(name: string, labels: Labels): string {
  const parts = Object.keys(labels)
    .sort()
    .map((k) => k + '="' + labels[k] + '"');
  return name + '{' + parts.join(',') + '}';
}

function esc(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

export class Counter {
  private values = new Map<string, number>();
  private name: string;
  private help: string;
  constructor(name: string, help = '') {
    this.name = name;
    this.help = help;
  }
  inc(labels: Labels = {}, by = 1): void {
    const k = labels;
    const key = keyOf(this.name, k);
    this.values.set(key, (this.values.get(key) ?? 0) + by);
  }
  get(labels: Labels = {}): number {
    return this.values.get(keyOf(this.name, labels)) ?? 0;
  }
  render(): string[] {
    const out = ['# HELP ' + this.name + ' ' + this.help, '# TYPE ' + this.name + ' counter'];
    for (const [k, v] of this.values) out.push(k + ' ' + v);
    if (this.values.size === 0) out.push(this.name + ' 0');
    return out;
  }
  snapshot(): Record<string, number> {
    return Object.fromEntries(this.values);
  }
}

export class Gauge {
  private values = new Map<string, number>();
  private name: string;
  private help: string;
  constructor(name: string, help = '') {
    this.name = name;
    this.help = help;
  }
  set(value: number, labels: Labels = {}): void {
    this.values.set(keyOf(this.name, labels), value);
  }
  add(delta: number, labels: Labels = {}): void {
    const key = keyOf(this.name, labels);
    this.values.set(key, (this.values.get(key) ?? 0) + delta);
  }
  get(labels: Labels = {}): number {
    return this.values.get(keyOf(this.name, labels)) ?? 0;
  }
  render(): string[] {
    const out = ['# HELP ' + this.name + ' ' + this.help, '# TYPE ' + this.name + ' gauge'];
    for (const [k, v] of this.values) out.push(k + ' ' + v);
    if (this.values.size === 0) out.push(this.name + ' 0');
    return out;
  }
  snapshot(): Record<string, number> {
    return Object.fromEntries(this.values);
  }
}

export class Histogram {
  private buckets: number[];
  private counts: number[];
  private sums = new Map<string, number>();
  private totals = new Map<string, number>();
  private name: string;
  private help: string;

  constructor(name: string, help = '', buckets = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000]) {
    this.name = name;
    this.help = help;
    this.buckets = buckets;
    this.counts = new Array(buckets.length + 1).fill(0);
  }

  observe(value: number, labels: Labels = {}): void {
    const key = keyOf(this.name, labels);
    this.sums.set(key, (this.sums.get(key) ?? 0) + value);
    this.totals.set(key, (this.totals.get(key) ?? 0) + 1);
    let idx = this.buckets.findIndex((b) => value <= b);
    if (idx < 0) idx = this.buckets.length;
    this.counts[idx] = (this.counts[idx] ?? 0) + 1;
  }

  /** 分位（近似，按桶） */
  quantile(q: number, labels: Labels = {}): number {
    const key = keyOf(this.name, labels);
    const total = this.totals.get(key) ?? 0;
    if (total === 0) return 0;
    const target = total * q;
    let acc = 0;
    for (let i = 0; i < this.counts.length; i++) {
      acc += this.counts[i] ?? 0;
      if (acc >= target) return i < this.buckets.length ? this.buckets[i] : Infinity;
    }
    return Infinity;
  }

  mean(labels: Labels = {}): number {
    const key = keyOf(this.name, labels);
    const total = this.totals.get(key) ?? 0;
    return total === 0 ? 0 : (this.sums.get(key) ?? 0) / total;
  }

  count(labels: Labels = {}): number {
    return this.totals.get(keyOf(this.name, labels)) ?? 0;
  }

  render(): string[] {
    const out = ['# HELP ' + this.name + ' ' + this.help, '# TYPE ' + this.name + ' histogram'];
    let acc = 0;
    for (let i = 0; i < this.buckets.length; i++) {
      acc += this.counts[i] ?? 0;
      out.push(this.name + '_bucket{le="' + this.buckets[i] + '"} ' + acc);
    }
    acc += this.counts[this.buckets.length] ?? 0;
    out.push(this.name + '_bucket{le="+Inf"} ' + acc);
    let sum = 0;
    let total = 0;
    for (const v of this.sums.values()) sum += v;
    for (const v of this.totals.values()) total += v;
    out.push(this.name + '_sum ' + sum);
    out.push(this.name + '_count ' + total);
    return out;
  }
}

export class Metrics {
  readonly requestsTotal = new Counter('ck_requests_total', 'total requests by site/engine/verdict');
  readonly banTotal = new Counter('ck_ban_total', 'blocked/challenge responses');
  readonly challengeTotal = new Counter('ck_challenge_total', 'captcha/challenge attempts');
  readonly slotsActive = new Gauge('ck_slots_active', 'active identity slots');
  readonly queueDepth = new Gauge('ck_queue_depth', 'pending jobs');
  readonly proxyLeases = new Counter('ck_proxy_leases_total', 'proxy lease acquisitions');
  readonly latency = new Histogram('ck_request_latency_ms', 'request latency');
  readonly extractHitRate = new Gauge('ck_extract_hit_rate', 'extraction hit rate by field');
  readonly costUsd = new Counter('ck_cost_usd_milli', 'cost in milli-USD');
  readonly fingerprintDrift = new Counter('ck_fingerprint_drift_total', 'fingerprint drift detections');

  // ── 验证码专项 ──
  // 光有 challenge_total 看不出"哪类题慢、哪类题解不出"，所以按 kind 拆开。
  readonly captchaSolves = new Counter('ck_captcha_solves_total', 'captcha solve attempts by kind/provider/ok');
  readonly captchaSolveMs = new Histogram(
    'ck_captcha_solve_ms',
    'captcha solve duration by kind',
    [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000],
  );
  readonly captchaUnsolved = new Counter('ck_captcha_unsolved_total', 'solve attempts that failed, by reason');
  readonly captchaCaseRetries = new Counter('ck_captcha_case_retries_total', 'case-variant resubmits (no re-solve)');
  readonly gateRejected = new Counter('ck_gate_rejected_total', 'requests rejected by rate gate');

  private startedAt = Date.now();

  render(): string {
    const uptime = (Date.now() - this.startedAt) / 1000;
    const up: string[] = [
      '# HELP ck_uptime_seconds process uptime',
      '# TYPE ck_uptime_seconds gauge',
      'ck_uptime_seconds ' + uptime.toFixed(0),
    ];
    return [
      ...up,
      ...this.requestsTotal.render(),
      ...this.banTotal.render(),
      ...this.challengeTotal.render(),
      ...this.slotsActive.render(),
      ...this.queueDepth.render(),
      ...this.proxyLeases.render(),
      ...this.latency.render(),
      ...this.extractHitRate.render(),
      ...this.costUsd.render(),
      ...this.fingerprintDrift.render(),
      ...this.captchaSolves.render(),
      ...this.captchaSolveMs.render(),
      ...this.captchaUnsolved.render(),
      ...this.captchaCaseRetries.render(),
      ...this.gateRejected.render(),
    ].join('\n') + '\n';
  }

  /** 核心两个业务指标 */
  banRate(site: string): number {
    const total = this.requestsTotal.get({ site, engine: 'all' } as any);
    const bans = this.banTotal.get({ site } as any);
    return total === 0 ? 0 : bans / total;
  }
}
