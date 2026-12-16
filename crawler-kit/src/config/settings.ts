/** 全局运行时配置：环境变量 + 默认值 + 校验。 */
import { parseDuration } from './policy.ts';

export interface Settings {
  host: string;
  port: number;
  nodeEnv: 'dev' | 'prod' | 'test';
  dataDir: string;
  apiToken: string;
  hmacSecret: string;
  maxJobRequests: number;
  defaultTimeoutMs: number;
  workerConcurrency: number;
  proxySources: ProxySourceSetting[];
  captcha: {
    enabled: boolean;
    provider: 'http' | 'none';
    endpoint?: string;
    apiKey?: string;
    timeoutMs: number;
    budgetUsdPerDay: number;
    costPerSolve: number;
  };
  browser: {
    /** 浏览器调试地址（Chrome --remote-debugging-port），如 http://127.0.0.1:9222 */
    endpoint?: string;
    /** cdp-bridge 服务地址（推荐，CrawlerKit 调它而不是直连 CDP），如 http://127.0.0.1:9223 */
    bridge?: string;
    timeoutMs: number;
    blockResources: boolean;
  };
  rate: { globalRpm: number; tenantRpm: number };
  storage: { rawDir: string; keepRawDays: number; sqlite?: string };
  callbacks: { retries: number; timeoutMs: number };
  observability: { metrics: boolean; logLevel: 'debug' | 'info' | 'warn' | 'error' };
}

export type ProxySourceSetting =
  | { type: 'static'; name: string; tier: string; country: string; entries: string[]; isDatacenter?: boolean; risk?: number }
  | { type: 'file'; name: string; tier: string; country: string; path: string; isDatacenter?: boolean; risk?: number }
  | { type: 'gateway'; name: string; tier: string; country: string; endpoint: string; sessionParam?: string; ttlMs?: number }
  | { type: 'direct'; name?: string };

const env = (k: string): string | undefined => {
  const v = process.env[k];
  return v === undefined || v === '' ? undefined : v;
};

function parseProxySources(raw: string | undefined): ProxySourceSetting[] {
  if (!raw) return [{ type: 'direct' }];
  const list = JSON.parse(raw);
  if (!Array.isArray(list)) throw new Error('CK_PROXY_SOURCES 必须是数组');
  return list as ProxySourceSetting[];
}

export function loadSettings(overrides: Partial<Settings> = {}): Settings {
  const dataDir = env('CK_DATA_DIR') ?? './.ck-data';
  const base: Settings = {
    host: env('CK_HOST') ?? '127.0.0.1',
    port: Number(env('CK_PORT') ?? 7788),
    nodeEnv: (env('CK_ENV') as Settings['nodeEnv']) ?? 'dev',
    dataDir,
    apiToken: env('CK_API_TOKEN') ?? 'dev-token',
    hmacSecret: env('CK_HMAC_SECRET') ?? 'dev-secret',
    maxJobRequests: Number(env('CK_MAX_JOB_REQUESTS') ?? 1000),
    defaultTimeoutMs: Number(env('CK_TIMEOUT_MS') ?? 20_000),
    workerConcurrency: Number(env('CK_WORKER_CONCURRENCY') ?? 8),
    proxySources: parseProxySources(env('CK_PROXY_SOURCES')),
    captcha: {
      enabled: (env('CK_CAPTCHA_ENABLED') ?? 'false') === 'true',
      provider: (env('CK_CAPTCHA_PROVIDER') as 'http' | 'none') ?? 'http',
      endpoint: env('CK_CAPTCHA_ENDPOINT'),
      apiKey: env('CK_CAPTCHA_API_KEY'),
      timeoutMs: Number(env('CK_CAPTCHA_TIMEOUT_MS') ?? 15_000),
      budgetUsdPerDay: Number(env('CK_CAPTCHA_BUDGET_USD') ?? 0),
      costPerSolve: Number(env('CK_CAPTCHA_COST_USD') ?? 0.001),
    },
    browser: {
      endpoint: env('CK_BROWSER_ENDPOINT'),
      bridge: env('CK_BROWSER_BRIDGE') ?? env('CK_BROWSER_ENDPOINT')?.replace(/:(\d+)$/, (_m: string, p: string) => ':' + (Number(p) + 1)) ?? undefined,
      timeoutMs: Number(env('CK_BROWSER_TIMEOUT_MS') ?? 30_000),
      blockResources: (env('CK_BROWSER_BLOCK_RESOURCES') ?? 'true') === 'true',
    },
    rate: {
      globalRpm: Number(env('CK_GLOBAL_RPM') ?? 6000),
      tenantRpm: Number(env('CK_TENANT_RPM') ?? 1200),
    },
    storage: {
      rawDir: env('CK_RAW_DIR') ?? dataDir + '/raw',
      keepRawDays: Number(env('CK_RAW_KEEP_DAYS') ?? 7),
      sqlite: env('CK_SQLITE'),
    },
    callbacks: { retries: Number(env('CK_CALLBACK_RETRIES') ?? 2), timeoutMs: Number(env('CK_CALLBACK_TIMEOUT_MS') ?? 5_000) },
    observability: {
      metrics: (env('CK_METRICS') ?? 'true') === 'true',
      logLevel: (env('CK_LOG_LEVEL') as Settings['observability']['logLevel']) ?? 'info',
    },
    ...overrides,
  };
  return base;
}

export const settingsHelpers = { parseDuration };
