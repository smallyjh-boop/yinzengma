/**
 * 泄漏防护构建器：把"防泄漏"从口头约定变成可断言的配置对象。
 * - DNS 远端解析（SOCKS5h / HTTP CONNECT 不做本地解析）
 * - WebRTC 禁用非代理 UDP
 * - IPv6 关闭（代理无 v6 时）
 * - 时区/语言/Geolocation 与出口 IP 国家对齐
 * - 请求头不得泄漏内网/宿主域名
 */
import type { FingerprintProfile, ProxyEndpoint } from '../core/identity.ts';

export interface LeakPolicy {
  hostResolverRules: string;
  disableWebrtc: boolean;
  forceIpv6Off: boolean;
  dnsOverProxy: boolean;
}

export function buildLeakPolicy(proxy: ProxyEndpoint): LeakPolicy {
  const isProxy = proxy.scheme !== 'direct';
  return {
    // 只允许解析代理主机名，其余一律拒绝（防 DNS 泄漏 + 防本地解析获得真实出口）
    hostResolverRules: isProxy ? 'MAP * ~NOTFOUND, EXCLUDE ' + proxy.host : '',
    disableWebrtc: true,
    forceIpv6Off: true,
    dnsOverProxy: isProxy,
  };
}

export function cssLeakGuardArgs(policy: LeakPolicy): string[] {
  const args: string[] = [];
  if (policy.hostResolverRules) args.push('--host-resolver-rules=' + policy.hostResolverRules);
  if (policy.disableWebrtc) {
    args.push('--force-webrtc-ip-handling-policy=disable_non_proxied_udp');
    args.push('--enforce-webrtc-ip-permission-check');
    args.push('--disable-webrtc-encryption');
  }
  if (policy.forceIpv6Off) args.push('--disable-ipv6');
  return args;
}

/** 浏览器侧注入脚本：WebRTC / 字体 / 时区 / 硬件 一致性。 */
export function buildInjectionScript(fp: FingerprintProfile, geo: { tz: string; lang: string; lat?: number; lon?: number }): string {
  return [
    '(() => {',
    '  const seed = ' + fp.canvasSeed + ';',
    '  // 1) WebRTC 屏蔽',
    '  try {',
    '    const noop = () => {};',
    '    if (window.RTCPeerConnection) {',
    '      window.RTCPeerConnection = function(){ throw new Error("blocked"); };',
    '      window.webkitRTCPeerConnection = window.RTCPeerConnection;',
    '    }',
    '  } catch (e) { noop(); }',
    '  // 2) 时区/语言一致性',
    '  try {',
    '    Intl.DateTimeFormat.prototype.resolvedOptions = function(){',
    '      return { locale: ' + JSON.stringify(geo.lang) + ', timeZone: ' + JSON.stringify(geo.tz) + ', calendar: "gregory", numberingSystem: "latn" };',
    '    };',
    '  } catch (e) {}',
    '  // 3) 硬件一致性',
    '  try {',
    '    Object.defineProperty(navigator, "hardwareConcurrency", { get: () => ' + fp.hwConcurrency + ' });',
    '    Object.defineProperty(navigator, "deviceMemory", { get: () => ' + fp.deviceMemory + ' });',
    '    Object.defineProperty(navigator, "platform", { get: () => ' + JSON.stringify(fp.platform) + ' });',
    '    Object.defineProperty(navigator, "languages", { get: () => ' + JSON.stringify([fp.lang, fp.lang.split("-")[0], "en"]) + ' });',
    '  } catch (e) {}',
    '  // 4) WebGL vendor/renderer 与 UA 自洽',
    '  try {',
    '    const patch = (proto) => {',
    '      if (!proto) return;',
    '      const orig = proto.getParameter;',
    '      proto.getParameter = function(p) {',
    '        if (p === 37445) return ' + JSON.stringify(fp.webglVendor) + ';',
    '        if (p === 37446) return ' + JSON.stringify(fp.webglRenderer) + ';',
    '        return orig.call(this, p);',
    '      };',
    '    };',
    '    patch(window.WebGLRenderingContext && WebGLRenderingContext.prototype);',
    '    patch(window.WebGL2RenderingContext && WebGL2RenderingContext.prototype);',
    '  } catch (e) {}',
    '  // 5) 反 CDP 探测：隐藏 webdriver 与自动化痕迹',
    '  try {',
    '    Object.defineProperty(navigator, "webdriver", { get: () => undefined });',
    '    delete window.cdc_adoQpoasnfa76pfcZLmcfl_Array;',
    '    delete window.cdc_adoQpoasnfa76pfcZLmcfl_Promise;',
    '    delete window.cdc_adoQpoasnfa76pfcZLmcfl_Symbol;',
    '  } catch (e) {}',
    '  // 6) Canvas 噪声（同 slot 恒定 seed -> 同指纹）',
    '  try {',
    '    const toDataURL = HTMLCanvasElement.prototype.toDataURL;',
    '    HTMLCanvasElement.prototype.toDataURL = function() {',
    '      const ctx = this.getContext("2d");',
    '      if (ctx && this.width > 16 && this.height > 16) {',
    '        const img = ctx.getImageData(0, 0, 1, 1);',
    '        img.data[0] = (img.data[0] + (seed % 7)) % 256;',
    '        ctx.putImageData(img, 0, 0);',
    '      }',
    '      return toDataURL.apply(this, arguments);',
    '    };',
    '  } catch (e) {}',
    '})();',
  ].join('\n');
}

/** 请求头泄漏检查：Referer/Origin 不得带内网或宿主域名。 */
export function assertNoHeaderLeak(headers: Record<string, string>, forbiddenHosts: string[] = []): string[] {
  const leaks: string[] = [];
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (lower === 'referer' || lower === 'origin') {
      for (const h of forbiddenHosts) if (v.includes(h)) leaks.push(lower + ' leaks ' + h);
    }
    if (lower === 'via' || lower === 'x-forwarded-for' || lower === 'forwarded') leaks.push(lower + ' must not be sent');
  }
  return leaks;
}
