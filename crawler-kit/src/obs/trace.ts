/** 轻量 trace：一次任务一条 trace，span 串联 job → request → identity → proxy → engine → solve。 */
import { ulid } from '../util/rand.ts';

export interface Span {
  spanId: string;
  name: string;
  traceId: string;
  parentId?: string;
  startedAt: number;
  endedAt?: number;
  attrs: Record<string, unknown>;
  children: Span[];
}

export class Tracer {
  private spans = new Map<string, Span>();
  private maxSpans: number;

  constructor(maxSpans = 5000) {
    this.maxSpans = maxSpans;
  }

  start(name: string, traceId?: string, parentId?: string, attrs: Record<string, unknown> = {}): Span {
    const span: Span = {
      spanId: ulid(),
      name,
      traceId: traceId ?? ulid(),
      parentId,
      startedAt: Date.now(),
      attrs,
      children: [],
    };
    this.spans.set(span.spanId, span);
    if (parentId) {
      const parent = this.spans.get(parentId);
      if (parent) parent.children.push(span);
    }
    if (this.spans.size > this.maxSpans) {
      const oldest = this.spans.keys().next().value;
      if (oldest) this.spans.delete(oldest);
    }
    return span;
  }

  end(span: Span, attrs: Record<string, unknown> = {}): void {
    span.endedAt = Date.now();
    Object.assign(span.attrs, attrs);
  }

  get(spanId: string): Span | undefined {
    return this.spans.get(spanId);
  }

  /** 树形结构导出（排障用） */
  export(traceId: string): Span | undefined {
    const roots = [...this.spans.values()].filter((s) => s.traceId === traceId && !s.parentId);
    return roots[0];
  }

  /** 扁平导出（进 ClickHouse / 日志） */
  flat(span: Span): Array<{ spanId: string; name: string; durMs: number; attrs: Record<string, unknown> }> {
    const out: Array<{ spanId: string; name: string; durMs: number; attrs: Record<string, unknown> }> = [];
    const walk = (s: Span) => {
      out.push({ spanId: s.spanId, name: s.name, durMs: (s.endedAt ?? Date.now()) - s.startedAt, attrs: s.attrs });
      for (const c of s.children) walk(c);
    };
    walk(span);
    return out;
  }

  get size(): number {
    return this.spans.size;
  }
}
