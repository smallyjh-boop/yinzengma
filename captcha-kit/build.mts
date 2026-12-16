/**
 * 统一构建脚本 —— 一份 core/ 产出三种部署产物。
 *
 * 用法：
 *   node build.mjs                 # 构建全部
 *   node build.mjs --target=core   # 只构建核心 SDK
 *   node build.mjs --target=server # 只构建后台服务
 *   node build.mjs --target=web    # 只构建 Web 端
 *   node build.mjs --target=app    # 只构建 App 端
 *
 * 产物说明：
 *   dist/core/    纯算法 + 类型，零依赖，Node/浏览器/App 通用
 *   dist/server/  后台服务单文件 bundle（含降级链，模型外置）
 *   dist/web/     浏览器 ESM bundle（onnxruntime-web 走 wasm，按需加载）
 *   dist/app/     WebView bundle + 桥接接口声明
 *
 * 设计原则：
 *   - core 永远不打包 onnxruntime（保持零依赖）
 *   - server 把 onnxruntime-node 作为 external（部署时装，不内联）
 *   - web 把 onnxruntime-web/wasm 作为 external（CDN 加载，不内联 54MB）
 *   - 模型文件（.onnx）永远不内联进 JS，作为独立资源
 */

import { build } from 'esbuild';
import { mkdirSync, cpSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const dist = join(root, 'dist');
const target = process.argv.find((a) => a.startsWith('--target='))?.split('=')[1] ?? 'all';

/** esbuild 公共配置 */
const common = {
  bundle: true,
  sourcemap: true,
  target: ['node20', 'es2022'],
  logLevel: 'info',
  minify: false, // 验证阶段不压缩，方便排查；上线可开
};

/** 确保目录存在 */
function ensure(p: string): void {
  mkdirSync(p, { recursive: true });
}

/** 清理并重建 dist 子目录 */
function clean(sub: string): void {
  const p = join(dist, sub);
  if (existsSync(p)) rmSync(p, { recursive: true, force: true });
  ensure(p);
}

/**
 * 复制模型资源到产物目录。
 *
 * 必须带上 beta 组合：宿主的启动逻辑优先加载 text_beta.onnx + charset_beta.json，
 * 只有它们同时存在时才会命中字符集健康检查。旧产物只带 text_old + charset_old，
 * 而 charset_old.json 是坏数据（8209 项里 3897 项脏字符、缺 A/K/a），
 * 单独部署这份组合会让文字码 100% 输出乱码 —— 之前就是这样。
 */
function copyModels(sub: string): void {
  const src = join(root, 'models');
  const dst = join(dist, sub, 'models');
  if (!existsSync(src)) return;
  ensure(dst);

  // 优先级顺序即宿主加载顺序：beta 在前
  const wanted = [
    ['text_beta.onnx', 'charset_beta.json'],
    ['text_old.onnx', 'charset_old.json'],
  ];
  let copiedBeta = false;
  for (const [model, charset] of wanted) {
    const m = join(src, model);
    const c = join(src, charset);
    if (!existsSync(m) || !existsSync(c)) continue;
    cpSync(m, join(dst, model));
    cpSync(c, join(dst, charset));
    if (model === 'text_beta.onnx') copiedBeta = true;
    console.log('    models: ' + model + ' + ' + charset);
  }
  if (!copiedBeta) {
    console.warn('    ⚠ 未复制 text_beta.onnx/charset_beta.json：产物只能退到 old 组合，文字码会乱码');
  }
  // 检测模型体积大（20MB），默认不复制，部署时按需
}

// ── ① Core SDK（纯算法，三端通用） ────────────────────────────────────────
async function buildCore(): Promise<void> {
  console.log('\n[1/4] 构建 core SDK（零依赖）...');
  clean('core');
  ensure(join(dist, 'core'));

  // ESM（现代环境）
  await build({
    ...common,
    entryPoints: [
      join(root, 'core/image/decode.ts'),
      join(root, 'core/image/text.ts'),
      join(root, 'core/image/slide.ts'),
      join(root, 'core/image/rotate-detect.ts'),
      join(root, 'core/behavior/track.ts'),
      join(root, 'core/ai/provider.ts'),
    ],
    outdir: join(dist, 'core'),
    format: 'esm',
    platform: 'neutral',
    external: ['onnxruntime-node', 'onnxruntime-web'],
  });

  // 类型声明（纯 TS，直接复制源文件作为 .d.ts 替代）
  cpSync(join(root, 'core'), join(dist, 'core', 'src'), { recursive: true });

  // package.json
  writeFileSync(
    join(dist, 'core', 'package.json'),
    JSON.stringify(
      {
        name: '@captcha-kit/core',
        version: '1.0.0',
        description: '通用人机验证核对模块 - 纯算法核心（零依赖）',
        type: 'module',
        main: 'decode.js',
        exports: {
          './image': './decode.js',
          './text': './text.js',
          './slide': './slide.js',
          './rotate': './rotate-detect.js',
          './track': './track.js',
          './ai': './provider.js',
          './types': './src/types.ts',
        },
        files: ['*.js', '*.js.map', 'src'],
        license: 'MIT',
      },
      null,
      2,
    ),
  );
  console.log('  ✓ dist/core/');
}

// ── ② 后台服务（含降级链，模型外置） ──────────────────────────────────────
async function buildServer(): Promise<void> {
  console.log('\n[2/4] 构建后台服务 bundle...');
  clean('server');
  ensure(join(dist, 'server'));

  // 检查宿主是否存在
  const entry = join(root, 'hosts/desktop/main.ts');
  if (!existsSync(entry)) {
    console.log('  ✗ hosts/desktop/main.ts 不存在，无法构建后台服务');
    writeFileSync(
      join(dist, 'server', 'README.txt'),
      '构建失败：找不到 hosts/desktop/main.ts。\n请在 captcha-kit 仓库根目录执行 node build.mts --target=server。\n',
    );
    process.exitCode = 1;
    return;
  }

  await build({
    ...common,
    entryPoints: [entry],
    outfile: join(dist, 'server', 'server.js'),
    format: 'esm',
    platform: 'node',
    // onnxruntime-node 有原生 .node 文件，不能内联
    external: ['onnxruntime-node', 'onnxruntime-web'],
    banner: {
      js:
        '// captcha-kit 后台服务 - 单文件 bundle\n' +
        '// 模型文件需与 server.js 同级 models/ 目录（必须含 text_beta.onnx + charset_beta.json）\n' +
        '// 推理后端必须装固定版本：npm i onnxruntime-node@1.19.2 onnxruntime-common@1.19.2\n' +
        '// 不要用 1.31.x —— win32 预编译在本机加载即崩（0xC0000005）\n' +
        '// 部署前自检：node scripts/doctor.mjs',
    },
  });

  copyModels('server');

  // 把自检脚本一起打进产物：否则部署完 `node scripts/doctor.mjs` 不存在，
  // 而 banner 里写着让人去跑它 —— 文档和产物必须一致。
  // doctor.mjs 用相对路径 import ../hosts/desktop/doctor.ts，所以保持同样的目录层级。
  try {
    const doctorScript = join(root, 'scripts', 'doctor.mjs');
    const doctorModule = join(root, 'hosts', 'desktop', 'doctor.ts');
    if (existsSync(doctorScript) && existsSync(doctorModule)) {
      ensure(join(dist, 'server', 'scripts'));
      ensure(join(dist, 'server', 'hosts', 'desktop'));
      cpSync(doctorScript, join(dist, 'server', 'scripts', 'doctor.mjs'));
      cpSync(doctorModule, join(dist, 'server', 'hosts', 'desktop', 'doctor.ts'));
      console.log('    doctor: scripts/doctor.mjs + hosts/desktop/doctor.ts');
    } else {
      console.warn('    ⚠ 未找到 doctor 脚本，部署后无法自检');
    }
  } catch (e) {
    console.warn('    ⚠ 复制 doctor 失败：' + (e as Error).message);
  }

  writeFileSync(
    join(dist, 'server', 'package.json'),
    JSON.stringify(
      {
        name: '@captcha-kit/server',
        version: '1.0.0',
        description: '通用人机验证核对模块 - 后台服务',
        type: 'module',
        main: 'server.js',
        scripts: {
          start: 'node server.js',
        },
        // 精确锁定，不用 ^：1.31.x 的 win32 预编译在本机加载即崩（0xC0000005），
        // 而 ^1.31.1 会让 npm 一路升到更新的坏版本。1.19.2 已实测可用。
        dependencies: {
          'onnxruntime-node': '1.19.2',
          'onnxruntime-common': '1.19.2',
        },
        files: ['server.js', 'models'],
        license: 'MIT',
      },
      null,
      2,
    ),
  );
  console.log('  ✓ dist/server/');
}

// ── ③ Web 端（浏览器 ESM，onnxruntime-web 走 wasm） ──────────────────────
async function buildWeb(): Promise<void> {
  console.log('\n[3/4] 构建 Web 端 bundle...');
  clean('web');
  ensure(join(dist, 'web'));

  // 浏览器入口（纯算法 + 可选 onnxruntime-web）
  const webEntry = join(root, 'hosts/web/entry.ts');
  if (!existsSync(webEntry)) {
    console.log('  ⚠ hosts/web/entry.ts 不存在，构建纯算法核心供浏览器使用');
  }

  await build({
    ...common,
    entryPoints: [
      join(root, 'core/image/decode.ts'),
      join(root, 'core/image/text.ts'),
      join(root, 'core/image/slide.ts'),
      join(root, 'core/image/rotate-detect.ts'),
      join(root, 'core/behavior/track.ts'),
    ],
    outdir: join(dist, 'web'),
    format: 'esm',
    platform: 'browser',
    target: ['es2022'],
    external: ['onnxruntime-web'], // CDN 加载，不内联
  });

  // Web 端不需要模型文件（走后台 API 或 CDN 按需加载）
  writeFileSync(
    join(dist, 'web', 'README.txt'),
    'Web 端产物说明\n' +
      '================\n\n' +
      '这些是浏览器可用的 ESM 模块（纯算法部分，零依赖）。\n\n' +
      '使用方式：\n' +
      '  1. 本地 import（推荐，网站客户端调后台 API 时只需这些）\n' +
      '     import { decodeImage } from "./decode.js"\n' +
      '     import { segmentChars } from "./text.js"\n\n' +
      '  2. 本地跑 ONNX 模型（不推荐，54MB 模型对网页是灾难）\n' +
      '     如确需端内推理，需额外加载 onnxruntime-web（CDN）+ 模型文件\n\n' +
      '推荐架构：网站客户端只做图像预处理（端内），识别请求发给后台服务。\n',
  );
  console.log('  ✓ dist/web/');
}

// ── ④ App 端（WebView bundle + 桥接声明） ─────────────────────────────────
async function buildApp(): Promise<void> {
  console.log('\n[4/4] 构建 App 端 bundle...');
  clean('app');
  ensure(join(dist, 'app'));

  // App 端用 WebView 加载，需要 IIFE 格式挂到 window
  await build({
    ...common,
    entryPoints: [
      join(root, 'core/image/decode.ts'),
      join(root, 'core/image/text.ts'),
      join(root, 'core/image/slide.ts'),
      join(root, 'core/image/rotate-detect.ts'),
      join(root, 'core/behavior/track.ts'),
    ],
    outdir: join(dist, 'app'),
    format: 'iife',
    globalName: 'CaptchaKit',
    platform: 'browser',
    target: ['es2020'], // WebView 兼容性
    external: ['onnxruntime-web'],
  });

  // 桥接接口声明（RN/Flutter/原生调用用）
  writeFileSync(
    join(dist, 'app', 'bridge.d.ts'),
    `// captcha-kit App 桥接接口声明
// RN/Flutter/原生通过 WebView 调用 window.CaptchaKit

declare global {
  interface Window {
    CaptchaKit: {
      /** 解码图片（base64 → 内部格式） */
      decode: (base64: string) => Promise<{ width: number; height: number }>;
      /** 文字码切分 */
      segmentChars: (base64: string, expectedCount?: number) => Promise<Array<{ x: number; y: number; w: number; h: number }>>;
      /** 滑块缺口检测 */
      detectSlideGap: (bgBase64: string, pieceBase64?: string) => Promise<{ x: number; y: number; w: number; h: number; confidence: number }>;
      /** 旋转角度判定 */
      detectRotation: (base64: string) => Promise<{ angle: number; confidence: number }>;
      /** 行为轨迹生成 */
      generateTrack: (distance: number, opts?: { style?: string; seed?: number; durationMs?: number }) => Promise<{ points: Array<{ dx: number; t: number }>; totalDx: number; durationMs: number }>;
    };
  }
}

export {};
`,
  );

  console.log('  ✓ dist/app/');
}

// ── 执行 ─────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  if (!existsSync(dist)) ensure(dist);

  switch (target) {
    case 'core':
      await buildCore();
      break;
    case 'server':
      await buildServer();
      break;
    case 'web':
      await buildWeb();
      break;
    case 'app':
      await buildApp();
      break;
    default:
      await buildCore();
      await buildServer();
      await buildWeb();
      await buildApp();
  }

  console.log('\n✓ 构建完成');
  console.log('\n产物目录：');
  console.log('  dist/core/    纯算法 SDK（三端通用，零依赖）');
  console.log('  dist/server/  后台服务（含降级链，模型外置，需 onnxruntime-node）');
  console.log('  dist/web/     网站客户端 ESM（纯算法，识别走后台 API）');
  console.log('  dist/app/     App WebView bundle（IIFE + 桥接声明）');
}

main().catch((e) => {
  console.error('构建失败:', e);
  process.exit(1);
});
