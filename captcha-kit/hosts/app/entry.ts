/**
 * App 端入口 —— WebView 桥接。
 *
 * 打包成 IIFE 挂到 window.CaptchaKit，供 RN/Flutter/原生调用。
 *
 * 三端分工（多 App 复用的关键）：
 *   - 端内：轻量预处理 + 纯算法（滑块/旋转/切分），零延迟零流量
 *   - 后台：本地模型 + 大模型降级链（复杂识别）
 *   - 模型不随 App 分发（54MB 不可接受），App 调后台或端内算法
 *
 * RN 桥接示例：
 *   <WebView
 *     source={{ uri: 'file:///android_asset/captcha/index.html' }}
 *     onMessage={(e) => handleResult(JSON.parse(e.nativeEvent.data))}
 *     injectedJavaScript={bridgeScript}
 *   />
 *
 * Flutter 桥接示例：
 *   webViewController.addJavaScriptChannel('CaptchaBridge', onMessage: ...);
 */

import { decodeImage } from '../../core/image/decode.ts';
import { segmentChars, findClickCandidates } from '../../core/image/text.ts';
import { detectSlideGap } from '../../core/image/slide.ts';
import { detectRotationAngle } from '../../core/image/rotate-detect.ts';
import { generateTrack, toAbsolutePath } from '../../core/behavior/track.ts';

/** 桥接结果统一包装 */
interface BridgeResult<T> {
  ok: boolean;
  data?: T;
  error?: string;
}

/** 异步安全执行 + 结果回传 */
function bridge<T>(name: string, fn: () => Promise<T>): Promise<BridgeResult<T>> {
  return fn()
    .then((data) => ({ ok: true, data }))
    .catch((e) => ({ ok: false, error: `${name}: ${(e as Error).message}` }));
}

/** base64 → Uint8Array（WebView 环境） */
function toBytes(s: string): Uint8Array {
  const comma = s.indexOf(',');
  const raw = s.startsWith('data:') && comma >= 0 ? s.slice(comma + 1) : s.trim();
  const clean = raw.replace(/[\s=]/g, '');
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** 坐标归一化 → 像素（App 端注入事件需要像素坐标） */
function toPixel(norm: { x: number; y: number }, w: number, h: number): { x: number; y: number } {
  return { x: Math.round(norm.x * w), y: Math.round(norm.y * h) };
}

/** 暴露给 WebView 的 API */
const API = {
  /**
   * 文字码切分（端内，返回每个字符的像素框）
   * RN: await CaptchaKitBridge.segment(base64, 4)
   */
  async segment(base64: string, expectedCount?: number) {
    return bridge('segment', async () => {
      const img = await decodeImage(toBytes(base64));
      const segs = segmentChars(img, { expectedCount });
      return segs.map((s) => ({
        x: s.box.x,
        y: s.box.y,
        w: s.box.w,
        h: s.box.h,
        image: s.image, // 单字符小图 base64（可选，供二次识别）
      }));
    });
  },

  /**
   * 滑块缺口检测（端内算法，零延迟）
   * RN: const {data} = await CaptchaKitBridge.slideGap(bg, piece)
   */
  async slideGap(bgBase64: string, pieceBase64?: string) {
    return bridge('slideGap', async () => {
      const bg = await decodeImage(toBytes(bgBase64), { maxSide: 340 });
      const piece = pieceBase64 ? await decodeImage(toBytes(pieceBase64)) : undefined;
      const det = detectSlideGap(bg, { piece });
      return {
        // 归一化坐标（跨分辨率一致）
        x: det.x / bg.width,
        y: det.y / bg.height,
        w: det.w / bg.width,
        h: det.h / bg.height,
        // 像素坐标（直接注入）
        pixel: toPixel({ x: det.x / bg.width, y: det.y / bg.height }, bg.width, bg.height),
        distance: det.distance,
        confidence: det.confidence,
        imageWidth: bg.width,
        imageHeight: bg.height,
      };
    });
  },

  /**
   * 旋转角度判定（端内算法）
   * RN: const {data} = await CaptchaKitBridge.rotate(base64)
   */
  async rotate(base64: string) {
    return bridge('rotate', async () => {
      const img = await decodeImage(toBytes(base64));
      const det = detectRotationAngle(img, { targetAngle: 0 });
      return det;
    });
  },

  /**
   * 行为轨迹生成（模拟人手拖动）
   * RN: const {data} = await CaptchaKitBridge.track(200, {style:'human'})
   */
  async track(distance: number, opts?: { style?: 'human' | 'linear' | 'inertial'; seed?: number; durationMs?: number }) {
    return bridge('track', async () => {
      const tr = generateTrack({
        distance,
        style: opts?.style ?? 'human',
        seed: opts?.seed,
        durationMs: opts?.durationMs,
      });
      return {
        points: tr.points,
        totalDx: tr.totalDx,
        durationMs: tr.durationMs,
        // 绝对路径（起点 0，可直接用于手势）
        absolute: toAbsolutePath(tr, 0, 0),
      };
    });
  },

  /**
   * 点选候选（端内连通域）
   * RN: const {data} = await CaptchaKitBridge.clickCandidates(base64)
   */
  async clickCandidates(base64: string) {
    return bridge('clickCandidates', async () => {
      const img = await decodeImage(toBytes(base64));
      const cands = findClickCandidates(img);
      return cands.map((c) => ({
        x: c.center.x, // 归一化
        y: c.center.y,
        pixel: toPixel(c.center, img.width, img.height),
        area: c.area,
      }));
    });
  },
};

// ── 挂载 + 双向桥 ─────────────────────────────────────────────────────────
declare global {
  interface Window {
    CaptchaKit: typeof API;
    CaptchaBridge?: {
      /** 原生 → JS：原生调这个发结果回 RN/Flutter */
      postMessage?: (msg: string) => void;
    };
    ReactNativeWebView?: { postMessage: (msg: string) => void };
    flutter_inappwebview?: { callHandler: (name: string, ...args: unknown[]) => void };
  }
}

if (typeof window !== 'undefined') {
  window.CaptchaKit = API;

  /**
   * 把结果回传给原生容器（三种容器自动适配）
   * RN 用 window.ReactNativeWebView.postMessage
   * Flutter 用 flutter_inappwebview.callHandler
   * 其他用 window.CaptchaBridge.postMessage
   */
  window.CaptchaKitBridge = {
    /** JS 主动通知原生 */
    notify(event: string, payload: unknown): void {
      const msg = JSON.stringify({ event, payload });
      if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(msg);
      else if (window.flutter_inappwebview) window.flutter_inappwebview.callHandler('CaptchaBridge', msg);
      else if (window.CaptchaBridge?.postMessage) window.CaptchaBridge.postMessage(msg);
    },
  };
}

declare global {
  interface Window {
    CaptchaKitBridge: { notify(event: string, payload: unknown): void };
  }
}

export { API as CaptchaKitAPI };
