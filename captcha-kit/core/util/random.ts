/** 可种子 PRNG（mulberry32），用于行为轨迹回归：同种子同输出 */
export class Rng {
  private s: number;

  constructor(seed?: number) {
    this.s = (seed === undefined ? Math.floor(Math.random() * 0xffffffff) : seed) >>> 0;
  }

  /** [0,1) */
  next(): number {
    this.s = (this.s + 0x6d2b79f5) >>> 0;
    let t = this.s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** [min,max) */
  range(min: number, max: number): number {
    return min + this.next() * (max - min);
  }

  /** [min,max] 整数 */
  int(min: number, max: number): number {
    return Math.floor(this.range(min, max + 1));
  }

  /** 以 p 概率返回 true */
  chance(p: number): boolean {
    return this.next() < p;
  }

  /** 近似正态，均值 0 方差 1（Box-Muller） */
  gauss(): number {
    let u = 0;
    let v = 0;
    while (u === 0) u = this.next();
    while (v === 0) v = this.next();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  pick<T>(arr: readonly T[]): T {
    return arr[this.int(0, arr.length - 1)];
  }
}
