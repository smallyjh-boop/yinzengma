/**
 * Prometheus 指标（零依赖，纯文本渲染）。
 *
 * 为什么 captcha-kit 自己要有 /metrics：
 *   爬虫侧的 `ck_captcha_solve_ms` 记的是"从调用方视角看一次求解花多久"，
 *   包含网络往返、队列等待。要看"服务端自己算得慢不慢"，必须由服务端自己量。
 *   两者一起看才能区分"服务慢"和"网络/排队慢"。
 *
 * 暴露的指标：
 *   captcha_solve_seconds{kind,source,ok}   histogram，求解耗时（服务端视角）
 *   captcha_solves_total{kind,ok}           counter，按题型
 *   captcha_gate_running / _queued          gauge，并发闸门实时状态
 *   captcha_gate_rejected_total{reason}     counter，过载拒绝
 *   captcha_charset_ok / backend_ok         gauge，后端自检结果（0/1）
 */

const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];

interface HistSeries {
  counts: number[];
  sum: number;
  total: number;
}

function keyOf(labels: Record<string, string>): string {
  const keys = Object.keys(labels).sort();
  if (keys.length === 0) return '';
  return '{' + keys.map((k) => k + '="' + escapeLabel(labels[k]) + '"').join(',') + '}';
}

function escapeLabel(v: string): string {
  return String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

export class SolveMetrics {
  private hist = new Map<string, HistSeries>();
  private counters = new Map<string, number>();
  private gauges = new Map<string, number>();

  /** 记一次求解耗时；ok 表示是否解出结果 */
  observeSolve(kind: string, seconds: number, opts: { source?: string; ok: boolean }): void {
    const k = keyOf({ kind, source: opts.source ?? 'unknown', ok: String(opts.ok) });
    let s = this.hist.get(k);
    if (!s) {
      s = { counts: new Array(BUCKETS.length + 1).fill(0), sum: 0, total: 0 };
      this.hist.set(k, s);
    }
    let idx = BUCKETS.findIndex((b) => seconds <= b);
    if (idx < 0) idx = BUCKETS.length;
    s.counts[idx]++;
    s.sum += seconds;
    s.total++;

    const ck = keyOf({ kind, ok: String(opts.ok) });
    this.counters.set('captcha_solves_total' + ck, (this.counters.get('captcha_solves_total' + ck) ?? 0) + 1);
  }

  /** 过载拒绝 */
  reject(reason: string): void {
    const k = 'captcha_gate_rejected_total' + keyOf({ reason });
    this.counters.set(k, (this.counters.get(k) ?? 0) + 1);
  }

  /** 闸门/后端状态快照（每次渲染前刷新） */
  setGauge(name: string, value: number): void {
    this.gauges.set(name, value);
  }

  render(): string {
    const out: string[] = [];

    out.push('# HELP captcha_solve_seconds solve duration, server-side');
    out.push('# TYPE captcha_solve_seconds histogram');
    for (const [k, s] of this.hist) {
      // k 形如 {kind="slide_gap",ok="true",source="algorithm"}
      let acc = 0;
      for (let i = 0; i < BUCKETS.length; i++) {
        acc += s.counts[i];
        out.push('captcha_solve_seconds_bucket' + injectLe(k, String(BUCKETS[i])) + ' ' + acc);
      }
      acc += s.counts[BUCKETS.length];
      out.push('captcha_solve_seconds_bucket' + injectLe(k, '+Inf') + ' ' + acc);
      out.push('captcha_solve_seconds_sum' + k + ' ' + s.sum.toFixed(6));
      out.push('captcha_solve_seconds_count' + k + ' ' + s.total);
    }

    // 计数按指标名分组输出
    const byName = new Map<string, Array<[string, number]>>();
    for (const [k, v] of this.counters) {
      const name = k.slice(0, k.indexOf('{') >= 0 ? k.indexOf('{') : k.length);
      const list = byName.get(name) ?? [];
      list.push([k, v]);
      byName.set(name, list);
    }
    for (const [name, list] of byName) {
      out.push('# TYPE ' + name + ' counter');
      for (const [k, v] of list) out.push(k + ' ' + v);
    }

    for (const [name, v] of this.gauges) {
      out.push('# TYPE ' + name + ' gauge');
      out.push(name + ' ' + v);
    }

    return out.join('\n') + '\n';
  }
}

/** 往标签集里插入 le（没有标签集就新建一个） */
function injectLe(k: string, le: string): string {
  if (!k) return '{le="' + le + '"}';
  return '{le="' + le + '",' + k.slice(1);
}
