/**
 * App：把各层装配成一个可运行实例（SDK / Sidecar / 网关三种形态共用）。
 */
import { loadSettings, type Settings } from './config/settings.ts';
import { PolicyStore } from './config/policy.ts';
import { ProxyPool, DirectProvider, StaticListProvider, FileListProvider, RotatingGatewayProvider, type ProxyProvider } from './proxy/provider.ts';
import { Scorer } from './proxy/score.ts';
import { Gate } from './proxy/gate.ts';
import { SessionBroker } from './identity/broker.ts';
import { HttpEngine } from './http/engine.ts';
import { CookieJar } from './http/cookie.ts';
import { BrowserEngine } from './browser/engine.ts';
import { EngineRouter } from './router/engine-select.ts';
import { JobExecutor } from './scheduler/executor.ts';
import { Metrics } from './obs/metrics.ts';
import { Logger } from './obs/logger.ts';
import { Tracer } from './obs/trace.ts';
import { EventBus, RawStore, JsonlSink, MemorySink, type Sink } from './pipeline/sink.ts';
import { UrlDeduper, IdempotencyStore, ContentDeduper } from './pipeline/dedup.ts';
import { HumanVerify } from './challenge/solvers/human-verify.ts';
import { DEFAULT_RULES, type DetectRule } from './challenge/detect.ts';
import { HealthReport } from './gateway/health.ts';
import { ulid } from './util/rand.ts';
import { join } from 'node:path';
import { Db } from './persist/db.ts';
import { SqliteCookieStore, SqliteIdempotency, SqliteSink, TeeSink } from './persist/stores.ts';

export interface AppOptions extends Partial<Settings> {
  policyDir?: string;
  sink?: 'memory' | 'jsonl' | 'sqlite' | 'tee';
  logLevel?: 'debug' | 'info' | 'warn' | 'error';
  autoSolve?: boolean;
  onLog?: (rec: unknown) => void;
  /** SQLite 落盘路径；传 ':memory:' 用内存库 */
  sqlitePath?: string;
  /** 是否持久化（身份槽 / Cookie / 幂等键 / 结果） */
  persist?: boolean;
}

export interface AppComponents {
  settings: Settings;
  policies: PolicyStore;
  pool: ProxyPool;
  scorer: Scorer;
  gate: Gate;
  broker: SessionBroker;
  router: EngineRouter;
  executor: JobExecutor;
  metrics: Metrics;
  log: Logger;
  tracer: Tracer;
  bus: EventBus;
  raw?: RawStore;
  sink: Sink;
  dedup: UrlDeduper;
  idempotency: IdempotencyStore;
  contentDedup: ContentDeduper;
  humanVerify: HumanVerify;
  health: HealthReport;
  workerId: string;
  db?: Db;
  cookieStore?: SqliteCookieStore;
  memory: MemorySink;
  persistEnabled: boolean;
  jobSinkFactory?: (ctx: { jobId: string; tenant: string; siteKey: string }) => Sink;
}

export function buildProviders(settings: Settings, log: Logger): ProxyProvider[] {
  const out: ProxyProvider[] = [];
  for (const src of settings.proxySources) {
    try {
      switch (src.type) {
        case 'direct':
          out.push(new DirectProvider());
          break;
        case 'static':
          out.push(
            new StaticListProvider({
              name: src.name,
              tier: src.tier as any,
              country: src.country,
              entries: src.entries,
              isDatacenter: src.isDatacenter ?? true,
              risk: src.risk ?? 0.2,
            }),
          );
          break;
        case 'file':
          out.push(
            new FileListProvider({
              name: src.name,
              tier: src.tier as any,
              country: src.country,
              path: src.path,
              isDatacenter: src.isDatacenter ?? true,
              risk: src.risk ?? 0.2,
            }),
          );
          break;
        case 'gateway':
          out.push(
            new RotatingGatewayProvider({
              name: src.name,
              tier: src.tier as any,
              country: src.country,
              endpoint: src.endpoint,
              sessionParam: src.sessionParam,
              ttlMs: src.ttlMs,
            }),
          );
          break;
      }
    } catch (e) {
      log.warn('proxy provider failed to init', { type: src.type, error: (e as Error).message });
    }
  }
  if (out.length === 0) out.push(new DirectProvider());
  return out;
}

export function createApp(opts: AppOptions = {}): AppComponents {
  const settings = loadSettings(opts);
  const log = new Logger(opts.logLevel ?? settings.observability.logLevel, opts.onLog as any);
  const metrics = new Metrics();
  const bus = new EventBus();
  const tracer = new Tracer();
  const workerId = 'W_' + ulid();

  const policies = new PolicyStore(opts.policyDir);
  const providers = buildProviders(settings, log);
  const pool = new ProxyPool({ providers });
  const scorer = new Scorer(0.9);
  const broker = new SessionBroker({ pool, scorer });
  const gate = new Gate(1, 8);

  // 持久化（node:sqlite 内置，零依赖）：身份槽 / Cookie / 幂等键 / 结果
  const persistEnabled = opts.persist ?? true;
  let db: Db | undefined;
  let cookieStore: SqliteCookieStore | undefined;
  if (persistEnabled) {
    const dbPath = opts.sqlitePath ?? settings.storage.sqlite ?? join(settings.dataDir, 'ck.sqlite');
    db = new Db({ path: dbPath, memory: dbPath === ':memory:' });
    cookieStore = new SqliteCookieStore(db);
    db.recoverJobs();
  }

  const detectRules: DetectRule[] = DEFAULT_RULES;
  const cookieJar = cookieStore ? new CookieJar(cookieStore) : new CookieJar();
  const httpEngine = new HttpEngine({
    timeoutMs: settings.defaultTimeoutMs,
    detectRules,
    sidecar: process.env.CK_HTTP_SIDECAR,
    cookieJar,
  });
  const humanVerify = new HumanVerify({
    endpoint: settings.captcha.endpoint,
    apiKey: settings.captcha.apiKey,
    costPerSolve: settings.captcha.costPerSolve,
    timeoutMs: settings.captcha.timeoutMs,
  });

  const browserOpts = {
    timeoutMs: settings.browser.timeoutMs,
    cdpEndpoint: settings.browser.endpoint,
    bridgeEndpoint: settings.browser.bridge,
    detectRules,
    blockResources: settings.browser.blockResources,
    humanVerify,
  };
  const headless = new BrowserEngine({ ...browserOpts, name: 'headless', tier: 'headless' });
  const hardened = new BrowserEngine({ ...browserOpts, name: 'hardened', tier: 'hardened' });

  const router = new EngineRouter();
  router.register(httpEngine);
  router.register(headless);
  router.register(hardened);

  // persist:false 表示"不落盘"，raw store 也是落盘组件，必须一起关掉。
  // 之前只在 persist:false 时跳过 SQLite，raw 仍按默认 dataDir 往仓库里写，
  // 跑几十轮测试就堆出上百个 .gz 文件（实测 16 目录 / 351 文件）。
  const raw = persistEnabled && settings.storage.rawDir
    ? new RawStore(settings.storage.rawDir, settings.storage.keepRawDays)
    : undefined;

  const memory = new MemorySink();
  const sinkList: Sink[] = [memory];
  if (opts.sink === 'jsonl' || opts.sink === 'tee' || opts.sink === undefined) {
    sinkList.push(new JsonlSink(join(settings.dataDir, 'results.jsonl')));
  }
  // sqlite 结果落盘（需要知道 jobId/tenant/siteKey，交给 executor 的 JobSinkFactory）
  const jobSinkFactory: ((ctx: { jobId: string; tenant: string; siteKey: string }) => Sink) | undefined =
    db && (opts.sink === 'sqlite' || opts.sink === 'tee')
      ? (ctx) => new TeeSink([...sinkList, new SqliteSink(db!, ctx)])
      : undefined;
  const sink: Sink = sinkList.length > 1 ? new TeeSink(sinkList) : (sinkList[0] as Sink);
  const dedup = new UrlDeduper(200_000);
  const idempotency: IdempotencyStore = db ? new SqliteIdempotency(db, 24 * 3600_000) : new IdempotencyStore();
  const contentDedup = new ContentDeduper();

  const executor = new JobExecutor(
    {
      broker,
      gate,
      pool,
      router,
      sink,
      bus,
      metrics,
      log,
      tracer,
      raw,
      humanVerify,
      dedup,
      idempotency,
      workerId,
      maxAttempts: 3,
      solverBudgetUsdPerDay: settings.captcha.budgetUsdPerDay,
      jobSinkFactory,
      // 验证码图必须用当前身份槽去取（同 Cookie/UA/代理），否则 token 绑不上会话
      assetFetcher: (slot, url, referer) => httpEngine.fetchBinary(slot, url, referer),
      // canvas 绘制型验证码：DOM 里没有图，只能让浏览器把元素画出来（bridge /ck/capture）
      elementCapture: settings.browser.bridge
        ? async (selector: string) => {
            try {
              const res = await fetch(settings.browser.bridge!.replace(/\/$/, '') + '/ck/capture', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ selector, maxSide: 640, timeoutMs: 8000 }),
                signal: AbortSignal.timeout(15000),
              });
              if (!res.ok) return undefined;
              const j: any = await res.json();
              return typeof j?.data === 'string' && j.data.length > 0 ? j.data : undefined;
            } catch {
              return undefined;
            }
          }
        : undefined,
    },
    { timeoutMs: settings.defaultTimeoutMs, autoSolve: opts.autoSolve ?? settings.captcha.enabled },
  );

  const health = new HealthReport({ pool, broker, router, humanVerify });

  return {
    settings,
    policies,
    pool,
    scorer,
    gate,
    broker,
    router,
    executor,
    metrics,
    log,
    tracer,
    bus,
    raw,
    sink,
    dedup,
    idempotency,
    contentDedup,
    humanVerify,
    health,
    workerId,
    db,
    cookieStore,
    memory,
    persistEnabled,
    jobSinkFactory,
  };
}
