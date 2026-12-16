/** IdentitySlot：IP × 指纹 × Cookie × Geo 的绑定单位，四重隔离的核心。 */
import type { ProxyTier, SlotState } from './types.ts';
import { ulid } from '../util/rand.ts';

export interface ProxyEndpoint {
  id: string;
  scheme: 'http' | 'https' | 'socks5' | 'socks5h' | 'direct';
  host: string;
  port: number;
  username?: string;
  password?: string;
  country: string;
  region?: string;
  asn?: number;
  isDatacenter: boolean;
  risk: number;
  tier: ProxyTier;
  provider: string;
  stickyTtlMs?: number;
}

export interface FingerprintProfile {
  fpId: string;
  browser: 'chrome' | 'safari' | 'firefox' | 'edge';
  version: string;
  ua: string;
  uaCh: { brand: string; version: string; platform: string; mobile: boolean };
  ja3: string;
  ja4: string;
  h2Profile: string;
  screen: { width: number; height: number };
  devicePixelRatio: number;
  tz: string;
  lang: string;
  acceptLanguage: string;
  hwConcurrency: number;
  deviceMemory: number;
  canvasSeed: number;
  webglVendor: string;
  webglRenderer: string;
  platform: string;
  fontsHash: string;
}

export interface GeoProfile {
  country: string;
  tz: string;
  lang: string;
  acceptLanguage: string;
}

export interface IdentitySlot {
  id: string;
  namespace: string;
  siteKey: string;
  proxy: ProxyEndpoint;
  fingerprint: FingerprintProfile;
  geo: GeoProfile;
  cookieJarId: string;
  cookies: string[];
  state: SlotState;
  requestCount: number;
  errorCount: number;
  createdAt: number;
  lastUsedAt: number;
  cooldownUntil: number;
  coolingLevel: number;
  ownerWorker?: string;
  leaseUntil?: number;
  bannedSites: string[];
}

export interface SlotOutcome {
  verdict: 'ok' | 'blocked' | 'challenge' | 'rate_limited' | 'error';
  solvedChallenge?: boolean;
}

export interface AllocateOptions {
  namespace: string;
  siteKey: string;
  geo?: Partial<GeoProfile>;
  minTier?: ProxyTier;
  workerId?: string;
  forceNew?: boolean;
}

export function newSlotId(): string {
  return 'SLOT_' + ulid();
}

export function slotIsUsable(slot: IdentitySlot, now = Date.now()): boolean {
  if (slot.state === 'retired' || slot.state === 'quarantined') return false;
  if (slot.state === 'cooling' && slot.cooldownUntil > now) return false;
  return true;
}
