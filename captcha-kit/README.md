# captcha-kit

通用人机验证核对模块，一核三端（桌面/Web/App），纯 TypeScript 零依赖核心。

## 设计原则

- **零依赖核心**：所有纯算法（图像解码/预处理/求解）不引入任何第三方运行时依赖，Node 22.6+ 原生执行 TypeScript。
- **推理后端可插拔**：`ddddocr` 模型推理通过 `InferenceBackend` 接口注入 onnxruntime（node/wasm/webgpu），核心不直接依赖它。
- **坐标归一化**：所有跨端传递的坐标一律 `0~1`，配合原图宽高换算像素，屏蔽桌面/手机/网页分辨率差异。
- **多级降级**：本地小模型 → 远程大模型 → 纯算法兜底，由 `ProviderChain` 统一调度。

## 目录结构

```
core/
  types.ts              统一类型（TaskKind / SolveResult / 归一化坐标）
  errors.ts             带机器可判别 code 的错误
  image/
    png.ts              PNG 编解码（含 Adam7 隔行、全部 colorType）
    jpeg.ts             JPEG 基线/扩展顺序/渐进解码（4:2:0 上采样）
    gif.ts              GIF 解码（LZW、透明色、局部调色板）
    bmp.ts              BMP 解码（1/4/8/16/24/32bpp、BITFIELDS）
    decode.ts           解码分发 + 缩放/裁切/旋转/灰度
    preprocess.ts       灰度/OTSU二值/去噪/连通域/骨架/切分/Sobel
    slide.ts            滑块缺口检测（矩形周长积分 + NCC 模板匹配）
    text.ts             文字码预处理/字符切分/点选候选
    rotate-detect.ts    旋转角度判定（极坐标主导峰质心）
  behavior/
    track.ts            人机行为轨迹生成（minimum-jerk + 微抖动 + 过冲）
  ai/
    provider.ts         AiProvider 通用接口 + HTTP 重试 + JSON 提取
    openai-compat.ts    OpenAI 兼容 Provider（baseURL 可换）
    anthropic.ts        Anthropic Provider（/v1/messages + tool_use）
    prompts.ts          各任务提示词（系统提示统一"只输出 JSON"）
    cache.ts            内存 LRU + 可选文件持久化缓存
    ddddocr.ts          ddddocr 纯 TS 核心（预处理 + CTC 解码 + 字符集）
    inference-backend.ts 推理后端适配（注入 onnxruntime）
    onnx-local.ts       OnnxLocalProvider（本地模型 → AiProvider）
    provider-chain.ts   ProviderChain 多级降级链调度器
hosts/                  三端宿主（桌面 HTTP / Web / App 桥）
models/                 ddddocr ONNX 模型 + 字符集
tests/                  测试与 fixture 生成
```

## 快速开始

```bash
# 运行全部测试（Node 24 原生执行 TS）
node tests/smoke.ts          # 编解码往返
node tests/conformance.ts    # 解码器与 Pillow 参考逐像素对照
node tests/test-slide.ts     # 滑块缺口检测
node tests/test-text.ts      # 字符切分
node tests/test-rotate-track.ts  # 旋转角度 + 行为轨迹
node tests/test-plan-b.ts    # 方案B 新模块集成

# 点选候选定位精度（先造 fixture 再量）
node tests/gen_click_fixtures.ts   # 生成 fixtures/click/
node tests/test-click.ts --verbose # recall / precision / 中心偏差
```

## 已验证的精度

| 模块 | 测试集 | 结果 |
|------|--------|------|
| 图像解码（PNG/GIF/BMP） | 交叉验证 vs Pillow | MAE = 0.000（无损） |
| 图像解码（JPEG） | 各子采样模式 | MAE < 0.4 |
| 滑块缺口（背景+拼图块） | 6 张 fixture | 6/6，误差 0px |
| 滑块缺口（仅背景） | 6 张 fixture | 6/6，误差 0~1px |
| 文字码字符切分 | 12 张 fixture | 12/12 |
| 旋转角度判定 | 6 张 fixture | 6/6，偏差 0.2~0.8° |
| 方案B 集成 | 单元测试 | 31/31 |
| 点选候选定位 | 14 张 fixture，三档难度 | recall 52/52 = 100%，precision 100%，中心偏差 1.5~1.6px |

## AI Provider 降级链

```ts
import { ProviderChain, chainFrom, isLocalFriendly } from './core/ai/provider-chain.ts';
import { OpenAICompatProvider } from './core/ai/openai-compat.ts';
import { AnthropicProvider } from './core/ai/anthropic.ts';
import { OnnxLocalProvider } from './core/ai/onnx-local.ts';
import { createBackend } from './core/ai/inference-backend.ts';
import { readFileSync } from 'node:fs';

// 本地模型（免费/离线/低延迟/隐私）
const local = new OnnxLocalProvider({
  model: readFileSync('./models/text_beta.onnx'),
  charset: JSON.parse(readFileSync('./models/charset_beta.json', 'utf8')),
  createBackend: (src) => createBackend(src, { kind: 'node' }),
  variant: 'beta',
});

// 远程大模型（复杂图兜底）
const remote = new OpenAICompatProvider({
  baseURL: process.env.OPENAI_BASE_URL!,
  apiKey: process.env.OPENAI_API_KEY!,
  model: process.env.OPENAI_MODEL!,
});

// 降级链：本地优先（只接单图纯文字），其余交给远程
const chain = new ProviderChain({
  entries: [
    { provider: local, priority: 0, accepts: isLocalFriendly },
    { provider: remote, priority: 1 },
  ],
});

const result = await chain.solve({
  system: '只输出 JSON',
  prompt: '识别图片中的验证码字符',
  images: [{ base64: '...', mime: 'image/png' }],
});
console.log(result.text, result.usedProviderId);
```

### 降级策略

`ProviderChain` 按以下顺序尝试：

1. **本地小模型**（`OnnxLocalProvider`）— 只接单图纯文字，快/免费/离线
2. **OpenAI 兼容**（`OpenAICompatProvider`）— 多图/JSON/点选/滑块/旋转
3. **Anthropic**（`AnthropicProvider`）— 备选大模型
4. **纯算法兜底** — 滑块缺口检测/旋转角度判定（无 AI 时可用）

每次尝试记录 `attempts`，全链失败时抛 `CaptchaError` 带 `detail`（每个 Provider 的失败原因）。

## ddddocr 模型规格

逆向自 ddddocr 1.6 的 `ocr_engine.py`，纯 TS 实现见 `core/ai/ddddocr.ts`。

- **预处理**：高 64、宽按比例 → 灰度 → `/255` → `[1,1,64,W]`
- **推理**：输入 `input1`，输出 `387`，dtype FLOAT，形状 `[S,B,C]`
- **后处理**：`argmax` → CTC 去重去 blank(0) → 查 8209 字符集

字符集限制（提升准确率）：

```ts
local.restrictToPreset('digits');    // 纯数字
local.restrictToPreset('alnum');     // 大小写字母 + 数字
local.restrictCharset('ABC123');     // 自定义
```

## 借用的开源项目

| 项目 | 借用内容 | 许可 |
|------|----------|------|
| [ddddocr](https://github.com/sml2h3/ddddocr) | 三个 ONNX 模型（文字 OCR + 目标检测）+ 字符集 | MIT |
| [dddd_trainer](https://github.com/sml2h3/dddd_trainer) | 训练工具参考（PyTorch CNN/CRNN+CTC） | MIT |
| [onnxruntime-web](https://www.npmjs.com/package/onnxruntime-web) | 推理后端（wasm/webgpu/node 三端统一） | MIT |

## 三端宿主

### 桌面（Node）

启动本地 HTTP 服务，任意桌面程序通过 RESTful API 调用：

```bash
node hosts/desktop/main.ts --port 8080
# 浏览器识别控制台（传图 → 识别 → canvas 上画出轨迹）
open http://127.0.0.1:8080/ui
```

控制台是单文件 HTML（`hosts/desktop/ui.ts`，零依赖、无 CDN），能做到：

- 拖拽 / 选择 / Ctrl+V 粘贴传图，四题型一键切换（文字码 / 滑块 / 旋转 / 点选）
- 结果直接画在 canvas 上：滑块看轨迹与缺口框，点选看落点编号，旋转看弧线
- 面板看 Providers 能力、key 用量、统计报告

### Web（浏览器）

纯 TS 源码直接复用，图像预处理在端内做，只把 base64 上行：

```ts
import { decodeImage } from './core/image/decode.ts';
import { segmentChars } from './core/image/text.ts';
```

### App（RN/Flutter/原生）

WebView 桥接，图像降采样后再上行：

```ts
// RN 示例
import { NativeModules } from 'react-native';
const { CaptchaKit } = NativeModules;
const result = await CaptchaKit.solve(base64, { taskKind: 'image_text' });
```

## 打包与部署

一份核心，三种部署产物。构建：

```bash
pnpm install        # 装 esbuild
pnpm build          # 产出全部四类产物到 dist/
# 或分别构建
pnpm build:core     # dist/core   纯算法 SDK（三端通用，零依赖）
pnpm build:server   # dist/server 后台服务单文件 bundle
pnpm build:web      # dist/web    网站客户端 ESM
pnpm build:app      # dist/app    App WebView bundle（IIFE）
```

### 产物矩阵

| 产物 | 运行环境 | 模型 | 识别方式 | 体积 |
|------|----------|------|----------|------|
| `dist/core` | Node / 浏览器 / WebView | 不含 | 纯算法 + 可选接 AI | ~200KB |
| `dist/server` | Node 后台常驻 | `models/` 外置 | 本地 ONNX → 远程大模型 → 纯算法 | bundle 115KB + 模型 68MB |
| `dist/web` | 用户浏览器 | 不含（调后台） | 端内纯算法 + 后台 API | ~200KB |
| `dist/app` | App WebView | 不含（调后台或端内算法） | 端内纯算法 + 后台 API | ~230KB |

### 部署形态一：后台服务（推荐，多个 app/网站共用一个）

```bash
# 1. 复制产物（dist/server/models 已含 beta 模型与字符集，不要再手动拷 models/）
cp -r dist/server/ /opt/captcha-kit/

# 2. 装运行时依赖：必须精确指定版本
cd /opt/captcha-kit && npm i onnxruntime-node@1.19.2 onnxruntime-common@1.19.2
#    不要用 ^1.31.1 —— win32 预编译在本机加载即崩（0xC0000005），见「故障排查」

# 3. 部署前自检（退出码 0 才能上线）
node scripts/doctor.mjs

# 4. 配环境变量（配了才有远程大模型降级，不配则纯算法+本地模型）
export CAPTCHA_AI_BASE_URL=https://api.openai.com/v1
export CAPTCHA_AI_API_KEY=sk-xxx
export CAPTCHA_AI_MODEL=gpt-4o-mini

# 5. 启动
PORT=8080 node server.js
```

**部署前自检**：`node scripts/doctor.mjs`（源码树）或 `node scripts/doctor.mjs --service=http://127.0.0.1:8080`（查线上）。
它在**子进程**里加载 onnxruntime 并跑一次前向——因为坏版本的崩溃是进程级 abort，try/catch 拦不住，同进程探测会把服务一起带走。检查项：Node 版本、ORT 版本组合、模型加载与前向、模型张量名（input1→387）、字符集健康、dist 是否与源码同步。

**并发保护**：求解是 CPU 密集的同步工作，单进程 QPS 上限约 13（压测实测，并发 1→32 时 QPS 不变、P95 从 242ms 涨到 3971ms）。所以有界队列 + 满则拒绝：

| 环境变量 | 默认 | 含义 |
|---|---|---|
| `CAPTCHA_MAX_CONCURRENT` | 8 | 同时执行数上限，按 CPU 核数调 |
| `CAPTCHA_MAX_QUEUE` | 32 | 等待队列上限；0 表示不排队 |
| `CAPTCHA_MAX_QUEUE_WAIT_MS` | 10000 | 排队最长时间，超时放弃 |

超限返回 **503 + `Retry-After`**，错误码 `OVERLOADED`，`detail.gate` 带实时闸门状态。`GET /health` 的 `gate` 字段可观测（`running` 接近 `maxConcurrent` 就该扩容）。

**多客户端接入**：所有 app / 网站都调这一个服务，模型迭代只改后台一处。

```js
// 网站客户端
import { CaptchaClient } from './dist/web/entry.js';
const client = new CaptchaClient({ baseUrl: 'https://captcha.yourapi.com' });
const r = await client.solveImageText(base64);          // 走后台 AI
const gap = await client.detectSlideGap(bg, piece);     // 端内纯算法，零延迟
```

接口清单：`GET /health`、`GET /v1/doctor`、`POST /solve`、`POST /solve/slide_gap`、`POST /solve/rotate`、`POST /solve/click`、`GET /providers`、`GET /v1/usage`、`GET /v1/stats`。

验证部署：`node tests/test-deploy.ts`（启动服务→调接口→校验真值，16 项）。

### 部署形态二：Docker

```bash
# 仓库根目录已有 Dockerfile（两段式：构建段跑自检当门禁，运行段只带产物）
docker build -t captcha-kit:1.0.0 .
docker run -p 8080:8080 -e CAPTCHA_MAX_CONCURRENT=8 captcha-kit:1.0.0

# 线上复检（镜像内已带自检脚本）
docker exec <container> node scripts/doctor.mjs
```

镜像里的关键约束：`onnxruntime-node` 精确锁 1.19.2；模型必须含 `text_beta.onnx + charset_beta.json`；构建期 `node scripts/doctor.mjs` 不过就让镜像构建失败——不让坏镜像上线。健康检查打 `/health`，`status` 不是 `ok` 就判不健康（`degraded` 意味着后端自检没过，能起服务但不能识别）。

### 部署形态三：App 内嵌（WebView）

`dist/app` 产出 IIFE 挂到 `window.CaptchaKit`，三种原生容器自动适配回传通道（RN / Flutter / 通用）。

```js
// RN: WebView 加载 dist/app 后，端内直接调纯算法
window.CaptchaKit.slideGap(bgBase64, pieceBase64)
  .then(({ data }) => console.log(data.pixel, data.distance));
```

模型不随 App 分发（54MB 不可接受），复杂识别调后台服务。

### 部署形态四：免装 Node（桌面单文件 .exe）

需要时可把后台打成 Node SEA 单文件可执行（实验特性，见 `build.mts` 扩展点）。

## 操作类验证码：返回可执行动作序列

识别只是"看到了什么"，**操作类验证码还需要"怎么做"**。传 `withPlan: true`，API 直接返回客户端可回放的动作序列，不用自己算轨迹。

### 支持的四类操作

| 类型 | 端点 | 返回的操作 |
|------|------|------------|
| 滑块拖动 | `POST /v1/solve/slide_gap` | `drag`：57 点人类轨迹 + 时间戳 + 起点/终点 |
| 点选/图标 | `POST /v1/solve/click` | `click_sequence`：多点移动轨迹 + 停顿 + 按压时长 |
| 旋转 | `POST /v1/solve/rotate` | `rotate`：弧线轨迹 + 方向 + 弧长 + 转盘中心/半径 |
| 文字输入 | `POST /v1/solve` | `type`：文本 + 逐字延迟（模拟人类打字） |

### 示例

```bash
curl -X POST http://localhost:8080/v1/solve/slide_gap \
  -H 'content-type: application/json' \
  -d '{"bg":"<base64>","piece":"<base64>","withPlan":true}'
```

响应（实测）：

```json
{
  "distance": 148,
  "confidence": 0.94,
  "plan": {
    "kind": "slide",
    "steps": [{
      "action": "drag",
      "startPoint": { "nx": 0, "ny": 0.5, "px": 0, "py": 80 },
      "track": [{ "x": 0, "y": 80, "t": 0 }, { "x": 2.3, "y": 80.4, "t": 89 }, ...],
      "totalDx": 148,
      "durationMs": 940,
      "targetPoint": { "nx": 0.435, "ny": 0.5, "px": 148, "py": 80 }
    }]
  }
}
```

旋转类同样（实测 38 点弧线轨迹）：

```json
{
  "angle": 35.6,
  "plan": {
    "kind": "rotate",
    "steps": [{ "action": "rotate", "angle": 35.6, "direction": "clockwise",
                "center": {"px":100,"py":100}, "radius": 80, "dragDistance": 50, "track": [...] }]
  }
}
```

### 客户端回放

```js
// 滑块：按轨迹逐步 dispatch
const { plan } = await client.solveSlideGap(bg, piece);
const { startPoint, track } = plan.steps[0];
await page.mouse.move(startPoint.px, startPoint.py);
await page.mouse.down();
for (const p of track) {
  await page.mouse.move(p.x, p.y);
  await new Promise(r => setTimeout(r, p.t - (prevT ?? 0)));  // 按时间戳节流
}
await page.mouse.up();
```

轨迹已内置人类特征：**minimum-jerk 加减速、微抖动、约 60% 概率过冲回调、起手反应延迟 55~170ms、中段偶发微停**。

## 故障排查

### onnxruntime 在这台机器崩溃（0xC0000005）

Python 侧 `import onnxruntime` 崩溃是环境问题（onnxruntime 1.32.0 DLL 损坏），不影响方案 B 主线——我们的推理走 JS 的 onnxruntime-web，模型文件本身是跨语言标准格式。

### 本地模型不接多图/JSON

`OnnxLocalProvider.solve()` 检查到 `images.length > 1` 或 `req.jsonSchema` 时抛 `BadRequest`，让 `ProviderChain` 自动降级到远程 Provider。

### 缓存键如何计算

`sha256(system + prompt + jsonSchema + 所有图的 sha256 + mime)`，与 Provider 无关，只依赖输入内容。

## License

MIT
