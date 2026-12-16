/** Geo → 时区/语言 映射（一致性约束 C3：时区语言必须与出口 IP 国家一致）。 */
import { createRng, consistentIndex } from '../util/rand.ts';
import type { GeoProfile } from '../core/identity.ts';

export interface GeoEntry {
  country: string;
  tz: string;
  lang: string;
  acceptLanguage: string;
  weight: number;
}

export const GEO_TABLE: GeoEntry[] = [
  { country: 'JP', tz: 'Asia/Tokyo', lang: 'ja-JP', acceptLanguage: 'ja-JP,ja;q=0.9,en-US;q=0.8,en;q=0.7', weight: 3 },
  { country: 'US', tz: 'America/New_York', lang: 'en-US', acceptLanguage: 'en-US,en;q=0.9', weight: 4 },
  { country: 'US', tz: 'America/Los_Angeles', lang: 'en-US', acceptLanguage: 'en-US,en;q=0.9', weight: 3 },
  { country: 'SG', tz: 'Asia/Singapore', lang: 'en-SG', acceptLanguage: 'en-SG,en;q=0.9', weight: 2 },
  { country: 'DE', tz: 'Europe/Berlin', lang: 'de-DE', acceptLanguage: 'de-DE,de;q=0.9,en;q=0.8', weight: 2 },
  { country: 'GB', tz: 'Europe/London', lang: 'en-GB', acceptLanguage: 'en-GB,en;q=0.9', weight: 2 },
  { country: 'HK', tz: 'Asia/Hong_Kong', lang: 'zh-HK', acceptLanguage: 'zh-HK,zh;q=0.9,en;q=0.8', weight: 2 },
  { country: 'TW', tz: 'Asia/Taipei', lang: 'zh-TW', acceptLanguage: 'zh-TW,zh;q=0.9,en;q=0.8', weight: 1 },
  { country: 'KR', tz: 'Asia/Seoul', lang: 'ko-KR', acceptLanguage: 'ko-KR,ko;q=0.9,en;q=0.8', weight: 1 },
  { country: 'CN', tz: 'Asia/Shanghai', lang: 'zh-CN', acceptLanguage: 'zh-CN,zh;q=0.9,en;q=0.8', weight: 3 },
];

export function geoForCountry(country: string): GeoProfile {
  const list = GEO_TABLE.filter((g) => g.country.toUpperCase() === country.toUpperCase());
  const g = list[0] ?? GEO_TABLE[0];
  return { country: g.country, tz: g.tz, lang: g.lang, acceptLanguage: g.acceptLanguage };
}

/** 一致性约束 C3 的校验器：不通过即为指纹泄漏风险。 */
export function geoConsistent(geo: GeoProfile, country: string): boolean {
  if (!country) return true;
  if (geo.country.toUpperCase() !== country.toUpperCase()) return false;
  const expected = geoForCountry(country);
  return geo.tz === expected.tz && geo.lang === expected.lang;
}

/** 在 geo 边界内挑一个稳定的"语言方言"（同国家多时区时用一致哈希固定）。 */
export function pickGeo(country: string, slotKey: string): GeoProfile {
  const list = GEO_TABLE.filter((g) => g.country.toUpperCase() === country.toUpperCase());
  if (list.length === 0) return geoForCountry(country);
  const g = list[consistentIndex(slotKey, list.length)];
  return { country: g.country, tz: g.tz, lang: g.lang, acceptLanguage: g.acceptLanguage };
}

export function rngFor(seed: number): () => number {
  return createRng(seed >>> 0);
}
