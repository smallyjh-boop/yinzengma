/**
 * 指纹生成与一致性校验（约束 C1–C8 的落地实现）。
 * 关键：一致性哈希(slotId) → 同一 slot 永远同一指纹。
 */
import { consistentIndex, createRng, fnv1a } from '../util/rand.ts';
import type { FingerprintProfile, GeoProfile } from '../core/identity.ts';
import { BROWSER_BASES, HARDWARE, SCREENS, FONT_HASHES } from './profiles.ts';

/** C6：字体集必须与操作系统一致（Windows 有雅黑，macOS 有苹方，Linux 只有 DejaVu）。 */
export function fontHashFor(platform: string, key: string): string {
  const isMac = platform === 'MacIntel';
  const isWin = platform === 'Win32';
  const pool = FONT_HASHES.filter((f) => (isMac ? f.startsWith('macos') : isWin ? f.startsWith('win') : f.startsWith('linux')));
  const use = pool.length > 0 ? pool : FONT_HASHES;
  return use[consistentIndex(key + ':fonts', use.length)];
}
import { pickGeo, geoForCountry } from './geo.ts';

export interface GenerateOptions {
  slotKey: string;
  country?: string;
  browser?: FingerprintProfile['browser'];
  geo?: GeoProfile;
}

export function generateFingerprint(opts: GenerateOptions): FingerprintProfile {
  const key = opts.slotKey;
  const candidates = opts.browser ? BROWSER_BASES.filter((b) => b.browser === opts.browser) : BROWSER_BASES;
  const base = candidates[consistentIndex(key + ':base', candidates.length)];
  const screen = SCREENS[consistentIndex(key + ':screen', SCREENS.length)];
  const hw = HARDWARE[consistentIndex(key + ':hw', HARDWARE.length)];
  const geo = opts.geo ?? (opts.country ? pickGeo(opts.country, key) : geoForCountry('US'));
  const seed = fnv1a(key + ':canvas');

  return {
    fpId: 'fp-' + base.browser + base.version + '-' + base.platform.toLowerCase() + '-' + geo.country.toLowerCase() + '-' + (seed % 9973),
    browser: base.browser,
    version: base.version,
    ua: base.ua,
    uaCh: base.uaCh,
    ja3: base.ja3,
    ja4: base.ja4,
    h2Profile: base.h2Profile,
    screen: { width: screen.width, height: screen.height },
    devicePixelRatio: screen.dpr,
    tz: geo.tz,
    lang: geo.lang,
    acceptLanguage: geo.acceptLanguage,
    hwConcurrency: hw.cores,
    deviceMemory: hw.mem,
    canvasSeed: seed,
    webglVendor: base.webglVendor,
    webglRenderer: base.webglRenderer,
    platform: base.platform,
    fontsHash: fontHashFor(base.platform, key),
  };
}

export interface ConsistencyIssue {
  code: string;
  message: string;
}

/** C1–C8 全量一致性校验；返回空数组表示自洽。 */
export function checkConsistency(fp: FingerprintProfile, country?: string): ConsistencyIssue[] {
  const issues: ConsistencyIssue[] = [];

  const base = BROWSER_BASES.find((b) => b.ua === fp.ua);
  if (!base) {
    issues.push({ code: 'C1', message: 'UA 不在已知版本表内（UA 与 JA3 无法同源）' });
  } else {
    if (base.ja3 !== fp.ja3) issues.push({ code: 'C1', message: 'JA3 与 UA 版本不一致' });
    if (base.ja4 !== fp.ja4) issues.push({ code: 'C1b', message: 'JA4 与 UA 版本不一致' });
    if (base.uaCh.platform !== fp.uaCh.platform) issues.push({ code: 'C2', message: 'UA-CH platform 与 UA 不一致' });
    if (base.platform !== fp.platform) issues.push({ code: 'C4b', message: 'navigator.platform 与 UA 不一致' });
    if (base.webglVendor !== fp.webglVendor) issues.push({ code: 'C4c', message: 'WebGL vendor 与品牌指纹不一致' });
    if (base.browser !== fp.browser) issues.push({ code: 'C8', message: '内核版本与 UA 品牌不一致' });
  }

  if (country) {
    const expected = geoForCountry(country);
    if (!expected) {
      // 未知国家，跳过
    } else {
      if (fp.tz !== expected.tz && !fp.tz.startsWith(expected.tz.split('/')[0])) {
        issues.push({ code: 'C3', message: '时区与出口 IP 国家不一致：' + fp.tz + ' vs ' + expected.tz });
      }
      if (!fp.acceptLanguage.toLowerCase().startsWith(expected.lang.toLowerCase().slice(0, 2))) {
        issues.push({ code: 'C3b', message: 'Accept-Language 与出口国家不一致' });
      }
    }
  }

  const macPlatform = fp.platform === 'MacIntel';
  if (macPlatform && !/Macintosh/.test(fp.ua)) issues.push({ code: 'C4', message: 'platform=MacIntel 但 UA 不是 macOS' });
  if (!macPlatform && /Macintosh/.test(fp.ua)) issues.push({ code: 'C4d', message: 'UA 是 macOS 但 platform 不是 MacIntel' });

  if (fp.screen.width < 1024 || fp.screen.height < 600) issues.push({ code: 'C5', message: '屏幕分辨率异常' });
  if (fp.hwConcurrency < 2 || fp.hwConcurrency > 32) issues.push({ code: 'C5b', message: 'hardwareConcurrency 超出合理范围' });
  if (fp.deviceMemory < 2 || fp.deviceMemory > 64) issues.push({ code: 'C5c', message: 'deviceMemory 超出合理范围' });

  const winFonts = fp.fontsHash.startsWith('win');
  if (winFonts && !/Windows/.test(fp.ua)) issues.push({ code: 'C6', message: '字体集属于 Windows 但 UA 非 Windows' });

  if (!Number.isFinite(fp.canvasSeed)) issues.push({ code: 'C7', message: 'canvasSeed 非法' });

  return issues;
}

/** 同一 slot 两次生成必须完全一致（指纹漂移检测）。 */
export function detectDrift(a: FingerprintProfile, b: FingerprintProfile): string[] {
  const diffs: string[] = [];
  for (const k of Object.keys(a) as Array<keyof FingerprintProfile>) {
    const av = JSON.stringify(a[k]);
    const bv = JSON.stringify(b[k]);
    if (av !== bv) diffs.push(String(k));
  }
  return diffs;
}

/** HTTP 引擎用的 ClientHello 描述（供 curl-impersonate / 自建 TLS 使用）。 */
export function tlsProfileOf(fp: FingerprintProfile): { ja3: string; ja4: string; h2: string; alpn: string[] } {
  return { ja3: fp.ja3, ja4: fp.ja4, h2: fp.h2Profile, alpn: ['h2', 'http/1.1'] };
}

export function rngFromFingerprint(fp: FingerprintProfile): () => number {
  return createRng(fp.canvasSeed);
}
