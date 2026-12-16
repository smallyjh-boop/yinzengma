/** CrawlerKit 契约层：所有引擎/身份/管道共享的类型定义（JSON 可序列化约束）。 */

export type EngineTier = 'auto' | 'http' | 'headless' | 'hardened' | 'manual';
export type Verdict = 'ok' | 'blocked' | 'challenge' | 'rate_limited' | 'captcha' | 'error';
export type JobStatus = 'queued' | 'running' | 'done' | 'blocked' | 'failed' | 'cancelled';
export type SlotState = 'active' | 'cooling' | 'quarantined' | 'retired';
export type ProxyTier = 'X' | 'C' | 'B' | 'A' | 'S';

export type ExtractKind =
  | { type: 'css'; expr: string }
  | { type: 'xpath'; expr: string }
  | { type: 'regex'; expr: string }
  | { type: 'jsonpath'; expr: string }
  | { type: 'js'; expr: string };

export interface ExtractRule {
  name: string;
  kind: ExtractKind;
  transform?: string[];
  required?: boolean;
}

export type WaitPolicy =
  | { type: 'none' }
  | { type: 'selector'; value: string; timeoutMs?: number }
  | { type: 'network_idle'; timeoutMs?: number }
  | { type: 'delay'; ms: number };

export interface CaptureFlags {
  html?: boolean;
  xhrJson?: boolean;
  screenshot?: boolean;
  cookies?: boolean;
}

export interface RequestSpec {
  seq?: number;
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  tier?: EngineTier;
  wait?: WaitPolicy;
  capture?: CaptureFlags;
  extract?: ExtractRule[];
  validate?: ValidateRule[];
  idempotencyKey?: string;
}

export interface ValidateRule {
  rule: string;
  onFail?: 'retry' | 'drop' | 'escalate';
}

export interface JobPolicy {
  concurrency?: number;
  maxAttempts?: number;
  budget?: { maxCaptcha?: number; maxProxyMb?: number };
  rotateOn?: { requests?: number; errors?: number };
  callback?: { url: string; events?: string[]; secret?: string };
}

export interface JobSpec {
  jobId?: string;
  tenant: string;
  namespace?: string;
  siteKey?: string;
  requests: RequestSpec[];
  policy?: JobPolicy;
}

export interface IdentitySummary {
  slotId: string;
  proxyId: string;
  proxyHost: string;
  proxyTier: ProxyTier;
  proxyCountry: string;
  fpId: string;
  ua: string;
  tz: string;
  lang: string;
}

export interface CostSummary {
  proxyBytes: number;
  captchaUsd: number;
  ms: number;
}

export interface RequestResult {
  seq: number;
  url: string;
  status: number;
  verdict: Verdict;
  data: Record<string, unknown>;
  raw?: { html?: string; xhr?: unknown[]; screenshot?: string; cookies?: string[] };
  identity: IdentitySummary;
  cost: CostSummary;
  attempts: number;
  engine: string;
  traceId: string;
  error?: string;
}

export interface JobEvent {
  jobId: string;
  tenant: string;
  seq: number;
  status: JobStatus;
  http?: number;
  verdict?: Verdict;
  identity?: IdentitySummary;
  data?: Record<string, unknown>;
  cost?: CostSummary;
  traceId: string;
  ts: number;
  error?: string;
}

export interface ResponseEnvelope {
  status: number;
  headers: Record<string, string>;
  body: string;
  url: string;
  bytes: number;
  latencyMs: number;
  xhr: Array<{ url: string; status: number; json?: unknown; text?: string }>;
  cookies: string[];
  screenshot?: string;
}

export interface EngineCaps {
  js: boolean;
  render: boolean;
  fingerprintControl: boolean;
  device: boolean;
  name: string;
}

export class CrawlerError extends Error {
  code: string;
  retryable: boolean;
  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = 'CrawlerError';
    this.code = code;
    this.retryable = retryable;
  }
}

export function err(code: string, message: string, retryable = false): CrawlerError {
  return new CrawlerError(code, message, retryable);
}
