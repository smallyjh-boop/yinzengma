/**
 * 指纹档位库：UA / UA-CH / JA3 / JA4 / H2 profile 必须同源。
 * 说明：JA3/JA4 为公开可查的浏览器指纹值，随浏览器大版本变化；
 *       生产环境建议用抓包实测数据热更（见 data/fingerprints.json 打包机制）。
 */
import type { FingerprintProfile } from '../core/identity.ts';

export interface BrowserBase {
  browser: FingerprintProfile['browser'];
  version: string;
  ua: string;
  uaCh: { brand: string; version: string; platform: string; mobile: boolean };
  ja3: string;
  ja4: string;
  h2Profile: string;
  platform: string;
  webglVendor: string;
  webglRenderer: string;
}

export const BROWSER_BASES: BrowserBase[] = [
  {
    browser: 'chrome',
    version: '131',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    uaCh: { brand: 'Google Chrome', version: '131', platform: 'Windows', mobile: false },
    ja3: '771,4865-4866-4867-49195-49199-49196-49200-52393-52392-49171-49172-156-157-47-53,0-23-65281-10-11-35-16-5-13-18-51-45-43-27-17513-21,29-23-24,0',
    ja4: 't13d1516h2_8daaf6152771_02713d6af862',
    h2Profile: 'chrome131',
    platform: 'Win32',
    webglVendor: 'Google Inc. (NVIDIA)',
    webglRenderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)',
  },
  {
    browser: 'chrome',
    version: '124',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    uaCh: { brand: 'Google Chrome', version: '124', platform: 'Windows', mobile: false },
    ja3: '771,4865-4866-4867-49195-49199-49196-49200-52393-52392-49171-49172-156-157-47-53,0-23-65281-10-11-35-16-5-13-18-51-45-43-27-17513-21,29-23-24,0',
    ja4: 't13d1516h2_8daaf6152771_02713d6af862',
    h2Profile: 'chrome124',
    platform: 'Win32',
    webglVendor: 'Google Inc. (Intel)',
    webglRenderer: 'ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)',
  },
  {
    browser: 'chrome',
    version: '131',
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    uaCh: { brand: 'Google Chrome', version: '131', platform: 'macOS', mobile: false },
    ja3: '771,4865-4866-4867-49195-49199-49196-49200-52393-52392-49171-49172-156-157-47-53,0-23-65281-10-11-35-16-5-13-18-51-45-43-27-17513-21,29-23-24,0',
    ja4: 't13d1516h2_8daaf6152771_02713d6af862',
    h2Profile: 'chrome131',
    platform: 'MacIntel',
    webglVendor: 'Google Inc. (Apple)',
    webglRenderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)',
  },
  {
    browser: 'safari',
    version: '18',
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
    uaCh: { brand: 'Safari', version: '18', platform: 'macOS', mobile: false },
    ja3: '771,4865-4866-4867-49196-49195-52393-49200-49199-52392-49188-49187-49192-49191-49162-49161-49172-49171-157-156-61-60-53-47-10,0-10-11-13-16-23-43-45-51-65281,29-23-24-25,0',
    ja4: 't13d2014h2_a09f3cb4b1b1_18f0d1e4c6ab',
    h2Profile: 'safari18',
    platform: 'MacIntel',
    webglVendor: 'Apple Inc.',
    webglRenderer: 'Apple GPU',
  },
  {
    browser: 'firefox',
    version: '133',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
    uaCh: { brand: 'Firefox', version: '133', platform: 'Windows', mobile: false },
    ja3: '771,4865-4867-4866-49195-49199-52393-52392-49196-49200-49171-49172-156-157-47-53,0-23-65281-10-11-35-16-5-51-43-13-45-28-27-65037,29-23-24,0',
    ja4: 't13d1715h2_5b57614c22b0_5c2c66bf52b5',
    h2Profile: 'firefox133',
    platform: 'Win32',
    webglVendor: 'Mozilla',
    webglRenderer: 'Mozilla',
  },
  {
    browser: 'edge',
    version: '131',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
    uaCh: { brand: 'Microsoft Edge', version: '131', platform: 'Windows', mobile: false },
    ja3: '771,4865-4866-4867-49195-49199-49196-49200-52393-52392-49171-49172-156-157-47-53,0-23-65281-10-11-35-16-5-13-18-51-45-43-27-17513-21,29-23-24,0',
    ja4: 't13d1516h2_8daaf6152771_02713d6af862',
    h2Profile: 'chrome131',
    platform: 'Win32',
    webglVendor: 'Google Inc. (NVIDIA)',
    webglRenderer: 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1650 Direct3D11 vs_5_0 ps_5_0, D3D11)',
  },
];

export const SCREENS: Array<{ width: number; height: number; dpr: number }> = [
  { width: 1920, height: 1080, dpr: 1 },
  { width: 2560, height: 1440, dpr: 1 },
  { width: 1536, height: 864, dpr: 1.25 },
  { width: 1440, height: 900, dpr: 2 },
  { width: 1680, height: 1050, dpr: 1 },
  { width: 1366, height: 768, dpr: 1 },
  { width: 2880, height: 1800, dpr: 2 },
];

export const HARDWARE: Array<{ cores: number; mem: number }> = [
  { cores: 4, mem: 8 },
  { cores: 8, mem: 8 },
  { cores: 8, mem: 16 },
  { cores: 12, mem: 16 },
  { cores: 16, mem: 32 },
];

export const FONT_HASHES = [
  'win11-a1b2c3',
  'win10-d4e5f6',
  'macos-14-7788aa',
  'macos-15-99ccbb',
  'linux-dejavu-1122',
];
