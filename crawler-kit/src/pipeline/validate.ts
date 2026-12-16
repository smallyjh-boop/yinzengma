/** 数据校验：把"字段对不对"变成声明式规则。 */
import type { ValidateRule } from '../core/types.ts';

export interface ValidationIssue {
  rule: string;
  field: string;
  message: string;
  onFail: 'retry' | 'drop' | 'escalate';
}

/** 支持：field>n / field>=n / field<'x' / field != '' / field exists / len(field)>n / regex:field:/pat/ */
export function validateRecord(record: Record<string, unknown>, rules: ValidateRule[]): { ok: boolean; issues: ValidationIssue[] } {
  const issues: ValidationIssue[] = [];
  for (const rule of rules) {
    const r = evaluate(rule.rule, record);
    if (!r.ok) {
      issues.push({ rule: rule.rule, field: r.field, message: r.message, onFail: rule.onFail ?? 'drop' });
    }
  }
  return { ok: issues.length === 0, issues };
}

function evaluate(expr: string, rec: Record<string, unknown>): { ok: boolean; field: string; message: string } {
  const e = expr.trim();

  const exists = /^exists\(([\w.$]+)\)$/.exec(e);
  if (exists) {
    const v = get(rec, exists[1]);
    return { ok: v !== undefined && v !== null, field: exists[1], message: 'missing field' };
  }

  const len = /^len\(([\w.$]+)\)\s*(>=|<=|>|<|==)\s*(\d+)$/.exec(e);
  if (len) {
    const v = get(rec, len[1]);
    const n = String(v ?? '').length;
    const target = Number(len[3]);
    return { ok: compare(n, len[2], target), field: len[1], message: 'length ' + n + ' ' + len[2] + ' ' + target };
  }

  const re = /^regex:([\w.$]+):\/(.+)\/$/.exec(e);
  if (re) {
    const v = String(get(rec, re[1]) ?? '');
    const ok = new RegExp(re[2]).test(v);
    return { ok, field: re[1], message: 'value does not match /' + re[2] + '/' };
  }

  const cmp = /^([\w.$]+)\s*(>=|<=|!=|==|>|<)\s*(.+)$/.exec(e);
  if (cmp) {
    const field = cmp[1];
    const raw = cmp[3].trim();
    const v = get(rec, field);
    const expected = /^["'].*["']$/.test(raw) ? raw.slice(1, -1) : Number(raw);
    if (typeof expected === 'number' && !Number.isFinite(expected)) {
      return { ok: String(v) === raw, field, message: 'value ' + String(v) + ' != ' + raw };
    }
    if (typeof expected === 'number') {
      const num = typeof v === 'number' ? v : Number(v);
      if (!Number.isFinite(num)) return { ok: false, field, message: 'not a number: ' + String(v) };
      return { ok: compare(num, cmp[2], expected), field, message: 'value ' + num + ' ' + cmp[2] + ' ' + expected };
    }
    return { ok: String(v) === String(expected), field, message: 'value mismatch' };
  }

  return { ok: true, field: '', message: 'skipped unknown rule: ' + expr };
}

function compare(a: number, op: string, b: number): boolean {
  switch (op) {
    case '>':
      return a > b;
    case '>=':
      return a >= b;
    case '<':
      return a < b;
    case '<=':
      return a <= b;
    case '==':
      return a === b;
    case '!=':
      return a !== b;
    default:
      return false;
  }
}

function get(obj: Record<string, unknown>, path: string): unknown {
  const parts = path.split('.');
  let cur: any = obj;
  for (const p of parts) {
    if (cur === undefined || cur === null) return undefined;
    cur = cur[p];
  }
  return cur;
}
