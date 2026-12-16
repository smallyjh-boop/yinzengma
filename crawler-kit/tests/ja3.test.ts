import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseJa3, stringifyJa3, parseJa4, hasGrease, stripGrease, verifyJa3, looksLikeBrowserJa3, buildCurlArgs } from '../src/http/ja3.ts';
import { BROWSER_BASES } from '../src/fingerprint/profiles.ts';

test('ja3: parse/stringify roundtrip', () => {
  const raw = '771,4865-4866-4867-49195,0-23-65281,29-23-24,0';
  const p = parseJa3(raw);
  assert.equal(p.tlsVersion, 771);
  assert.deepEqual(p.ciphers, [4865, 4866, 4867, 49195]);
  assert.equal(stringifyJa3(p), raw);
});

test('ja3: grease detection', () => {
  assert.ok(hasGrease([0x0a0a, 4865]));
  assert.ok(!hasGrease([4865, 4866]));
  assert.deepEqual(stripGrease([0x0a0a, 4865]), [4865]);
});

test('ja4: parse components', () => {
  const p = parseJa4('t13d1516h2_8daaf6152771_02713d6af862');
  assert.ok(p);
  assert.equal(p!.tlsVersion, '13');
  assert.equal(p!.sni, true);
  assert.equal(p!.cipherCount, 15);
  assert.equal(p!.extensionCount, 16);
  assert.equal(p!.alpn, 'h2');
});

test('verify: declared matches actual', () => {
  const ja3 = '771,4865-4866-4867,0-23-65281,29-23-24,0';
  const r = verifyJa3({ ja3 }, ja3);
  assert.equal(r.ok, true, r.issues.join(';'));
});

test('verify: mismatch detected', () => {
  const declared = '771,4865-4866-4867,0-23-65281,29-23-24,0';
  const actual = '771,4865-4866,0-23,29-24,0';
  const r = verifyJa3({ ja3: declared }, actual);
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((i) => i.includes('cipher')));
  assert.ok(r.issues.some((i) => i.includes('extension')));
});

test('verify: grease in declared is flagged', () => {
  const r = verifyJa3({ ja3: '771,2570-4865,0-23,29,0' });
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((i) => i.includes('GREASE')));
});

test('verify: ja4 mismatch flagged', () => {
  const r = verifyJa3({ ja3: '771,4865,0,29,0', ja4: 't13d1516h2_aaa_bbb' }, '771,4865,0,29,0', 't13d1516h2_ccc_ddd');
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((i) => i.includes('JA4')));
});

test('profiles: all declared browser ja3 look like real browsers', () => {
  for (const b of BROWSER_BASES) {
    assert.ok(looksLikeBrowserJa3(b.ja3, b.browser), b.browser + b.version + ' ja3 shape looks wrong');
  }
});

test('profiles: no grease in any declared ja3', () => {
  for (const b of BROWSER_BASES) {
    const p = parseJa3(b.ja3);
    assert.ok(!hasGrease(p.ciphers), b.browser + ' ciphers contain grease');
    assert.ok(!hasGrease(p.extensions), b.browser + ' extensions contain grease');
  }
});

test('curl args builder', () => {
  const args = buildCurlArgs({
    url: 'https://x.com/', method: 'GET', headers: [['user-agent', 'UA'], ['content-length', '99']],
    impersonate: 'chrome131', timeoutMs: 10_000,
    proxy: { scheme: 'socks5', host: '1.1.1.1', port: 1080, username: 'u', password: 'p' },
  });
  assert.ok(args.includes('--impersonate'));
  assert.ok(args.includes('chrome131'));
  assert.ok(args.some((a) => a.startsWith('socks5://u:p@1.1.1.1:1080')));
  assert.ok(!args.some((a) => a.toLowerCase().includes('content-length')), 'content-length must be dropped');
});
