/** 可复现随机数与 ID 生成（不依赖 ulid 包）。 */

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function ulid(now: number = Date.now()): string {
  let ts = '';
  let t = now;
  for (let i = 0; i < 10; i++) {
    ts = CROCKFORD[t % 32] + ts;
    t = Math.floor(t / 32);
  }
  let rand = '';
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  for (let i = 0; i < 16; i++) rand += CROCKFORD[bytes[i] % 32];
  return ts + rand;
}

/** mulberry32：小而稳的可复现 PRNG。 */
export function createRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function pickOne<T>(arr: readonly T[], rng: () => number = Math.random): T {
  if (arr.length === 0) throw new Error('pickOne: empty array');
  return arr[Math.floor(rng() * arr.length) % arr.length];
}

/** 对数正态间隔：模拟真实人类请求节奏（不是固定 sleep）。 */
export function logNormalDelay(medianMs: number, sigma = 0.45, rng: () => number = Math.random): number {
  let u = 0;
  let v = 0;
  while (u === 0) u = rng();
  while (v === 0) v = rng();
  const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  return Math.max(1, Math.round(medianMs * Math.exp(sigma * z)));
}

/** FNV-1a 32bit，用于一致性哈希。 */
export function fnv1a(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** 一致性选择：同一 key 永远落到同一 index。 */
export function consistentIndex(key: string, buckets: number): number {
  if (buckets <= 0) return 0;
  return fnv1a(key) % buckets;
}
