#!/usr/bin/env node
/** CLI：serve / worker / doctor / bench / policy-lint */
import { createApp } from '../app.ts';
import { startGateway } from '../gateway/server.ts';
import { tokenBookFromEnv } from '../gateway/auth.ts';
import { loadSettings } from '../config/settings.ts';
import { PolicyStore } from '../config/policy.ts';
import { checkConsistency, generateFingerprint } from '../fingerprint/generate.ts';
import { parseProxyLine } from '../proxy/provider.ts';
import { normalizeUrl } from '../pipeline/url.ts';
import { Client } from '../sdk/client.ts';

const argv = process.argv.slice(2);
const cmd = argv[0] ?? 'doctor';
const flags = new Map<string, string>();
for (let i = 1; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--')) {
    const [k, v] = a.slice(2).split('=');
    flags.set(k, v ?? argv[++i] ?? 'true');
  }
}

async function main(): Promise<void> {
  switch (cmd) {
    case 'serve':
      return serve();
    case 'worker':
      return worker();
    case 'doctor':
      return doctor();
    case 'bench':
      return bench();
    case 'policy-lint':
      return policyLint();
    case 'fingerprint':
      return fingerprintCheck();
    default:
      console.log('usage: ck <serve|worker|doctor|bench|policy-lint|fingerprint> [--flags]');
  }
}

async function serve(): Promise<void> {
  const policyDir = flags.get('policy-dir') ?? './policies/sites';
  const app = createApp({
    policyDir,
    port: Number(flags.get('port') ?? 7788),
    host: flags.get('host') ?? '127.0.0.1',
    sink: (flags.get('sink') as any) ?? 'jsonl',
    apiToken: flags.get('token') ?? process.env.CK_API_TOKEN ?? 'dev-token',
  });
  const gw = await startGateway({
    host: app.settings.host,
    port: app.settings.port,
    token: app.settings.apiToken,
    // 多租户：CK_TOKENS='{"tokA":"tenantA","tokB":"tenantB"}'，不设则单 token 模式
    tokenBook: tokenBookFromEnv(app.settings.apiToken, process.env.CK_TOKENS),
    hmacSecret: app.settings.hmacSecret,
    maxJobRequests: app.settings.maxJobRequests,
    executor: app.executor,
    policies: app.policies,
    broker: app.broker,
    pool: app.pool,
    metrics: app.metrics,
    bus: app.bus,
    log: app.log,
    health: app.health,
    enableHmac: Boolean(flags.get('hmac')),
    // 默认不允许把长期 token 放进 query；SSE 走 POST /v1/sse-ticket 领的一次性票据
    allowTokenInQuery: process.env.CK_ALLOW_SSE_TOKEN === '1',
    ticketTtlMs: Number(process.env.CK_SSE_TICKET_TTL_MS ?? 60_000),
  });
  console.log('CrawlerKit gateway: ' + gw.url);
  console.log('  policies: ' + app.policies.size + '  proxies: ' + app.pool.providerNames.join(','));
  const shutdown = async () => {
    await gw.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function worker(): Promise<void> {
  const app = createApp({ policyDir: flags.get('policy-dir') ?? './policies/sites' });
  console.log('worker ' + app.workerId + ' up, engines: ' + app.router.list().map((e) => e.name).join(','));
  // 消费模式：等待任务（此处为示例：从 stdin 读 JSONL 任务）
  process.stdin.setEncoding('utf8');
  let buf = '';
  process.stdin.on('data', async (chunk) => {
    buf += chunk;
    let idx: number;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      try {
        const job = JSON.parse(line);
        const site = app.policies.get(job.siteKey ?? '');
        const results = await app.executor.run(job, site);
        console.log(JSON.stringify({ type: 'result', count: results.length }));
      } catch (e) {
        console.log(JSON.stringify({ type: 'error', message: (e as Error).message }));
      }
    }
  });
}

async function doctor(): Promise<void> {
  console.log('CrawlerKit doctor\n===============');
  const settings = loadSettings();
  const checks: Array<[string, boolean, string]> = [];

  checks.push(['node', Number(process.versions.node.split('.')[0]) >= 22, 'node ' + process.versions.node]);
  checks.push(['data dir', true, settings.dataDir]);

  const policies = new PolicyStore(flags.get('policy-dir') ?? './policies/sites');
  checks.push(['policies', policies.size > 0, policies.size + ' site policies loaded']);

  const app = createApp({ policyDir: flags.get('policy-dir') ?? './policies/sites' });
  const ph = await app.pool.health();
  checks.push(['proxy pool', ph.some((h) => h.ok), ph.map((h) => h.name + '=' + (h.ok ? 'ok' : 'fail')).join(',')]);

  const hv = await app.humanVerify.health();
  checks.push(['human verify', hv.length === 0 || hv.some((h) => h.ok), hv.length ? hv.map((h) => h.name + ':' + h.detail).join(';') : 'not configured']);

  const iso = app.broker.assertIsolation();
  checks.push(['slot isolation', iso.length === 0, iso.join('; ') || 'clean']);

  checks.push(['engines', app.router.list().length > 0, app.router.list().map((e) => e.name).join(',')]);

  for (const [name, ok, detail] of checks) {
    console.log((ok ? '  [OK]   ' : '  [WARN] ') + name.padEnd(16) + detail);
  }
  console.log('\nAll core checks ' + (checks.every((c) => c[1]) ? 'passed' : 'have warnings') + '.');
}

async function bench(): Promise<void> {
  const n = Number(flags.get('n') ?? 1000);
  console.log('run in-memory benchmarks (no network)...');
  const { BloomFilter, UrlDeduper } = await import('../pipeline/dedup.ts');
  const t0 = Date.now();
  const bf = new BloomFilter(100_000);
  for (let i = 0; i < n; i++) bf.add('http://example.com/p/' + i);
  const t1 = Date.now();
  console.log('  bloom add   ' + n + ' ops in ' + (t1 - t0) + 'ms  => ' + Math.round(n / ((t1 - t0) / 1000)) + ' ops/s');

  const ud = new UrlDeduper(n * 2);
  const t2 = Date.now();
  for (let i = 0; i < n; i++) ud.offer('https://example.com/item/' + i + '?utm_source=x');
  const t3 = Date.now();
  console.log('  url dedup   ' + n + ' ops in ' + (t3 - t2) + 'ms  => ' + Math.round(n / ((t3 - t2) / 1000)) + ' ops/s, unique=' + ud.size);

  const { generateFingerprint } = await import('../fingerprint/generate.ts');
  const t4 = Date.now();
  for (let i = 0; i < n; i++) generateFingerprint({ slotKey: 'SLOT_' + i, country: 'JP' });
  const t5 = Date.now();
  console.log('  fingerprint ' + n + ' ops in ' + (t5 - t4) + 'ms  => ' + Math.round(n / ((t5 - t4) / 1000)) + ' ops/s');
}

async function policyLint(): Promise<void> {
  const store = new PolicyStore(flags.get('policy-dir') ?? './policies/sites');
  let bad = 0;
  for (const p of store.all()) {
    const issues: string[] = [];
    if (p.rate.perIpRpm <= 0) issues.push('perIpRpm<=0');
    if (p.rate.siteRpm <= 0) issues.push('siteRpm<=0');
    if (p.concurrency.perIp <= 0) issues.push('perIp<=0');
    if (p.rotation.onError <= 0) issues.push('rotation.onError<=0');
    if (!p.enginePreference.length) issues.push('empty enginePreference');
    if (issues.length) {
      bad++;
      console.log('[FAIL] ' + p.siteKey + ': ' + issues.join(', '));
    } else {
      console.log('[ OK ] ' + p.siteKey + '  tier=' + p.requiredTier + ' rpm=' + p.rate.siteRpm);
    }
  }
  console.log(bad === 0 ? '\nall policies ok' : '\n' + bad + ' policies failed');
}

async function fingerprintCheck(): Promise<void> {
  const countries = ['JP', 'US', 'DE', 'CN', 'SG'];
  let bad = 0;
  for (const c of countries) {
    for (let i = 0; i < 50; i++) {
      const fp = generateFingerprint({ slotKey: 'SLOT_' + c + '_' + i, country: c });
      const issues = checkConsistency(fp, c);
      if (issues.length) {
        bad++;
        if (bad <= 5) console.log('[FAIL] ' + c + ' fp=' + fp.fpId + ': ' + issues.map((x) => x.code + ' ' + x.message).join('; '));
      }
    }
  }
  console.log(bad === 0 ? 'fingerprint consistency: 250/250 ok' : 'fingerprint consistency: ' + bad + '/250 failed');
}

main().catch((e) => {
  console.error('fatal: ' + (e as Error).stack);
  process.exit(1);
});
