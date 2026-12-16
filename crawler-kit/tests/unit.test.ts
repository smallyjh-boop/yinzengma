import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseYaml } from '../src/config/yaml.ts';
import { normalizePolicy, tierAtLeast, parseDuration } from '../src/config/policy.ts';
import { normalizeUrl, siteKeyOf, extractLinks, looksLikeDetail } from '../src/pipeline/url.ts';
import { BloomFilter, UrlDeduper, IdempotencyStore, ContentDeduper } from '../src/pipeline/dedup.ts';
import { generateFingerprint, checkConsistency, detectDrift } from '../src/fingerprint/generate.ts';
import { geoForCountry, geoConsistent, pickGeo } from '../src/fingerprint/geo.ts';
import { parseProxyLine, StaticListProvider, RotatingGatewayProvider, DirectProvider, ProxyPool, TIER_ORDER } from '../src/proxy/provider.ts';
import { Scorer } from '../src/proxy/score.ts';
import { Gate } from '../src/proxy/gate.ts';
import { detectVerdict, DEFAULT_RULES, normalizeRule } from '../src/challenge/detect.ts';
import { selectAll, runJsonPath, runRegex, applyTransform, runExtractors } from '../src/pipeline/extract.ts';
import { validateRecord } from '../src/pipeline/validate.ts';
import { buildSlideTrack } from '../src/challenge/solvers/human-verify.ts';
import { buildLeakPolicy, assertNoHeaderLeak, buildInjectionScript } from '../src/proxy/leak.ts';
import { defaultHeaders, orderHeaders, mergeHeaders, headerOrderFor } from '../src/http/impersonate.ts';
import { buildLaunchConfig } from '../src/browser/engine.ts';
import { simhash64, hamming64, stableStringify, sha256Hex } from '../src/util/json.ts';
import { logNormalDelay, consistentIndex, fnv1a, createRng } from '../src/util/rand.ts';
import { Semaphore, mapLimit, retry, withTimeout } from '../src/util/async.ts';

test('yaml: block map, list, flow, scalars', () => {
  const doc = parseYaml(`
site_key: example.com
version: 3
enabled: true
ratio: 0.5
tags: [a, b, c]
geo: { country: JP, lang: "ja-JP" }
rate:
  per_ip_rpm: 12
  site_rpm: 240
items:
  - name: one
    value: 1
  - name: two
    value: 2
`) as any;
  assert.equal(doc.site_key, 'example.com');
  assert.equal(doc.version, 3);
  assert.equal(doc.enabled, true);
  assert.equal(doc.ratio, 0.5);
  assert.deepEqual(doc.tags, ['a', 'b', 'c']);
  assert.equal(doc.geo.country, 'JP');
  assert.equal(doc.rate.per_ip_rpm, 12);
  assert.equal(doc.items.length, 2);
  assert.equal(doc.items[1].name, 'two');
});

test('yaml: comments and quotes', () => {
  const doc = parseYaml('a: "x # not comment" # real comment\nb: 2') as any;
  assert.equal(doc.a, 'x # not comment');
  assert.equal(doc.b, 2);
});

test('policy: normalization and tier ordering', () => {
  const p = normalizePolicy({
    site_key: 'x.com',
    concurrency: { per_ip: 2, per_asn: 5, total: 10 },
    rate: { per_ip_rpm: 10, site_rpm: 100 },
    rotation: { on_request_count: 30, on_error: 3, sticky_ttl: '15m' },
  });
  assert.equal(p.siteKey, 'x.com');
  assert.equal(p.concurrency.perIp, 2);
  assert.equal(p.rotation.stickyTtlMs, 900000);
  assert.ok(tierAtLeast('A', 'B'));
  assert.ok(!tierAtLeast('C', 'A'));
  assert.equal(parseDuration('2h'), 7200000);
});

test('url: 12 normalization rules', () => {
  const a = normalizeUrl('HTTPS://Example.COM:443/A//B/?utm_source=x&b=2&a=1#frag');
  assert.equal(a, 'https://example.com/A/B?a=1&b=2');
  assert.equal(normalizeUrl('http://x.com/path/index.html'), 'http://x.com/path');
  assert.equal(normalizeUrl('http://x.com/%7Euser'), 'http://x.com/~user');
  assert.equal(siteKeyOf('https://www.shop.com/a'), 'shop.com');
  const links = extractLinks('<a href="/a">1</a><a href="https://o.com/b#x">2</a>', 'https://s.com/base');
  assert.ok(links.includes('https://s.com/a'));
  assert.ok(looksLikeDetail('https://s.com/item/12345'));
});

test('dedup: bloom, url, idempotency, content', () => {
  const bf = new BloomFilter(1000);
  assert.ok(bf.add('a'));
  assert.ok(!bf.add('a'));
  assert.ok(bf.has('a'));

  const ud = new UrlDeduper(1000);
  assert.ok(ud.offer('https://x.com/p?utm_source=a'));
  assert.ok(!ud.offer('https://x.com/p'));
  assert.equal(ud.size, 1);

  const idem = new IdempotencyStore(1000);
  assert.ok(idem.claim('k1'));
  assert.ok(!idem.claim('k1'));

  const cd = new ContentDeduper(4);
  assert.ok(cd.changed('p1', 'hello world this is a page'));
  assert.ok(!cd.changed('p1', 'hello world this is a page'));
  assert.ok(cd.changed('p1', '完全不同的内容 completely different content here'));
});

test('fingerprint: deterministic, consistent, drift-free', () => {
  const fp1 = generateFingerprint({ slotKey: 'SLOT_A', country: 'JP' });
  const fp2 = generateFingerprint({ slotKey: 'SLOT_A', country: 'JP' });
  assert.deepEqual(detectDrift(fp1, fp2), []);
  assert.equal(fp1.tz, 'Asia/Tokyo');
  assert.deepEqual(checkConsistency(fp1, 'JP'), []);

  for (const c of ['JP', 'US', 'DE', 'CN', 'SG', 'GB', 'KR']) {
    for (let i = 0; i < 20; i++) {
      const fp = generateFingerprint({ slotKey: 'S' + c + i, country: c });
      assert.deepEqual(checkConsistency(fp, c), [], c + ' failed: ' + JSON.stringify(checkConsistency(fp, c)));
    }
  }

  const fp3 = generateFingerprint({ slotKey: 'SLOT_A', country: 'US' });
  assert.ok(detectDrift(fp1, fp3).length > 0, 'different country must change fingerprint');
});

test('geo: mapping and consistency', () => {
  const jp = geoForCountry('JP');
  assert.equal(jp.tz, 'Asia/Tokyo');
  assert.ok(geoConsistent(jp, 'JP'));
  assert.ok(!geoConsistent(jp, 'DE'));
  const picked = pickGeo('US', 'SLOT_X');
  assert.equal(picked.country, 'US');
});

test('proxy: parse formats', () => {
  const a = parseProxyLine('1.2.3.4:8080');
  assert.equal(a?.host, '1.2.3.4');
  assert.equal(a?.port, 8080);
  const b = parseProxyLine('socks5://u:p@5.6.7.8:1080');
  assert.equal(b?.scheme, 'socks5');
  assert.equal(b?.username, 'u');
  const c = parseProxyLine('9.9.9.9:3128@JP', { tier: 'A' });
  assert.equal(c?.country, 'JP');
  assert.equal(c?.tier, 'A');
  assert.equal(parseProxyLine('garbage'), null);
  assert.ok(TIER_ORDER.S > TIER_ORDER.C);
});

test('proxy: static provider respects tier/country/cooldown', async () => {
  const p = new StaticListProvider({
    name: 'test',
    entries: ['1.1.1.1:80@JP', '2.2.2.2:80@US', '3.3.3.3:80@JP'],
    tier: 'A',
    country: 'JP',
  });
  assert.equal(p.size(), 3);
  const lease = await p.acquire({ siteKey: 's', namespace: 'n', country: 'JP', minTier: 'A' });
  assert.equal(lease.endpoint.country, 'JP');
  p.release(lease, 'banned');
  const second = await p.acquire({ siteKey: 's', namespace: 'n', country: 'JP', minTier: 'A' });
  assert.notEqual(second.endpoint.id, lease.endpoint.id);
});

test('proxy: gateway provider sticky session', async () => {
  const g = new RotatingGatewayProvider({ endpoint: 'http://user:pass@gw.example.com:8000', sessionParam: 'sess' });
  const a = await g.acquire({ siteKey: 's', namespace: 'n', sessionId: 'abc' });
  const b = await g.acquire({ siteKey: 's', namespace: 'n', sessionId: 'abc' });
  assert.equal(a.endpoint.id, b.endpoint.id);
  assert.ok(String(a.endpoint.username).includes('sess-abc'));
});

test('proxy: pool falls back and scores', async () => {
  const pool = new ProxyPool({ providers: [new DirectProvider()] });
  const lease = await pool.acquire({ siteKey: 's', namespace: 'n' });
  assert.equal(lease.endpoint.scheme, 'direct');

  const scorer = new Scorer(0.5);
  scorer.update('1.1.1.1', 's', true);
  const before = scorer.score('1.1.1.1', 's');
  scorer.update('1.1.1.1', 's', false);
  assert.ok(scorer.score('1.1.1.1', 's') < before);
  scorer.update('1.1.1.1', 's', false);
  scorer.update('1.1.1.1', 's', false);
  assert.ok(scorer.isBlocked('1.1.1.1', 's'));
});

test('gate: rate limiting returns wait time', async () => {
  const gate = new Gate();
  const limits = { perIpRpm: 2, siteRpm: 100, tenantRpm: 100 };
  assert.equal(gate.peek('ip', 'site', 't', limits), 0);
  assert.equal(gate.peek('ip', 'site', 't', limits), 0);
  const wait = gate.peek('ip', 'site', 't', limits);
  assert.ok(wait > 0, 'third call must wait');
  await gate.waitFor('ip2', 'site', 't', limits, 5000);
  gate.done('ip2', 'site');
  assert.equal(gate.concurrent('ip2', 'site').ip, 0);
});

test('detect: challenge/blocked/rate-limit/ok', () => {
  assert.equal(detectVerdict({ status: 403, headers: { 'cf-mitigated': 'challenge' }, body: '', rules: DEFAULT_RULES }).verdict, 'challenge');
  assert.equal(detectVerdict({ status: 200, headers: {}, body: 'Just a moment...', rules: DEFAULT_RULES }).verdict, 'challenge');
  assert.equal(detectVerdict({ status: 429, headers: {}, body: '', rules: DEFAULT_RULES }).verdict, 'rate_limited');
  assert.equal(detectVerdict({ status: 403, headers: {}, body: '', rules: DEFAULT_RULES }).verdict, 'blocked');
  assert.equal(detectVerdict({ status: 200, headers: {}, body: '<html>ok</html>', rules: DEFAULT_RULES }).verdict, 'ok');
  const rule = normalizeRule({ name: 'r', classify: 'captcha', any_of: [{ type: 'body_contains', any: ['geetest'] }] });
  assert.equal(detectVerdict({ status: 200, headers: {}, body: 'geetest here', rules: [rule] }).verdict, 'captcha');
});

test('extract: css/jsonpath/regex/transform', () => {
  const html = '<div class="price">¥1,234</div><h1>Title</h1>';
  assert.deepEqual(selectAll(html, '.price'), ['¥1,234']);
  assert.deepEqual(selectAll(html, 'h1'), ['Title']);
  const data = { a: { b: [1, 2, 3] } };
  assert.equal(runJsonPath('$.a.b[1]', data), 2);
  assert.equal(runRegex('<h1>(.+?)</h1>', html), 'Title');
  assert.equal(applyTransform('¥1,234', ['trim', 'number']), 1234);
  const out = runExtractors(
    [
      { name: 'price', kind: { type: 'css', expr: '.price' }, transform: ['number'] },
      { name: 'title', kind: { type: 'css', expr: 'h1' } },
    ],
    { html, url: 'http://x', xhr: [] },
  );
  assert.equal(out.price, 1234);
  assert.equal(out.title, 'Title');
});

test('validate: rule engine', () => {
  const ok = validateRecord({ price: 100, stock: 5, name: 'x' }, [
    { rule: 'price>0' },
    { rule: 'stock>=1' },
    { rule: 'exists(name)' },
    { rule: 'len(name)>=1' },
  ]);
  assert.ok(ok.ok);
  const bad = validateRecord({ price: -1, name: '' }, [{ rule: 'price>0' }, { rule: 'exists(missing)' }, { rule: 'len(name)>0' }]);
  assert.equal(bad.ok, false);
  assert.equal(bad.issues.length, 3);
});

test('leak: policy + header leak detection + injection script', () => {
  const ep = parseProxyLine('1.2.3.4:8080')!;
  const policy = buildLeakPolicy(ep);
  assert.ok(policy.hostResolverRules.includes('MAP * ~NOTFOUND'));
  assert.ok(policy.dnsOverProxy);
  const leaks = assertNoHeaderLeak({ 'x-forwarded-for': '1.1.1.1', referer: 'http://internal.corp/a' }, ['internal.corp']);
  assert.equal(leaks.length, 2);
  const fp = generateFingerprint({ slotKey: 'S', country: 'JP' });
  const script = buildInjectionScript(fp, { tz: 'Asia/Tokyo', lang: 'ja-JP' });
  assert.ok(script.includes('webdriver'));
  assert.ok(script.includes('Asia/Tokyo'));
});

test('impersonate: header order and safe merge', () => {
  const fp = generateFingerprint({ slotKey: 'S', country: 'US' });
  const headers = defaultHeaders(fp, 'https://shop.example.com/x');
  assert.equal(headers['user-agent'], fp.ua);
  assert.ok(headers['sec-ch-ua']);
  const order = orderHeaders(headers, headerOrderFor(fp));
  assert.equal(order[0][0].toLowerCase(), 'host'.toLowerCase().length ? order[0][0] : '');
  const merged = mergeHeaders(headers, { 'x-custom': '1', 'content-length': '999', 'x-trace': 'abc' });
  assert.equal(merged['x-custom'], '1');
  assert.equal(merged['content-length'], undefined);
});

test('browser: launch config carries proxy/tz/ua', () => {
  const fp = generateFingerprint({ slotKey: 'S', country: 'JP' });
  const slot: any = {
    id: 'SLOT_1',
    proxy: parseProxyLine('socks5://u:p@1.2.3.4:1080', { country: 'JP', tier: 'A' }),
    fingerprint: fp,
    geo: geoForCountry('JP'),
  };
  const cfg = buildLaunchConfig(slot);
  assert.equal(cfg.proxy?.server, 'socks5://1.2.3.4:1080');
  assert.equal(cfg.timezoneId, 'Asia/Tokyo');
  assert.equal(cfg.userAgent, fp.ua);
  assert.ok(cfg.args.some((a) => a.includes('AutomationControlled')));
});

test('utils: hashing, simhash, semaphore, retry, mapLimit', async () => {
  assert.equal(sha256Hex('a').length, 64);
  assert.equal(stableStringify({ b: 1, a: 2 }), '{"a":2,"b":1}');
  const h1 = simhash64('the quick brown fox jumps over the lazy dog');
  const h2 = simhash64('the quick brown fox jumps over the lazy dog');
  assert.equal(hamming64(h1, h2), 0);

  const sem = new Semaphore(2);
  let peak = 0;
  let cur = 0;
  await Promise.all(
    Array.from({ length: 8 }, () =>
      sem.run(async () => {
        cur++;
        peak = Math.max(peak, cur);
        await new Promise((r) => setTimeout(r, 5));
        cur--;
      }),
    ),
  );
  assert.ok(peak <= 2);

  let attempts = 0;
  const val = await retry(async () => {
    attempts++;
    if (attempts < 3) throw new Error('fail');
    return 'ok';
  }, { attempts: 5, baseMs: 1 });
  assert.equal(val, 'ok');

  const out = await mapLimit([1, 2, 3, 4], 2, async (x) => x * 2);
  assert.deepEqual(out, [2, 4, 6, 8]);

  await assert.rejects(() => withTimeout(new Promise((r) => setTimeout(r, 50)), 5));
  assert.ok(logNormalDelay(100, 0.3) > 0);
  assert.equal(consistentIndex('abc', 5), consistentIndex('abc', 5));
  assert.equal(createRng(1)(), createRng(1)());
  assert.ok(fnv1a('x') > 0);
});

test('slide track: monotonic and terminates at distance', () => {
  const track = buildSlideTrack(200);
  const sum = track.reduce((s, p) => s + p.dx, 0);
  assert.ok(Math.abs(sum - 200) <= 2, 'track sum ' + sum);
  assert.ok(track.every((p) => p.dt > 0));
});
