# CrawlerKit（CK）· 防封采集中间件

**零第三方运行时依赖**（Node 22+ 原生跑 TypeScript）的多端防封爬虫模块。
实现 01–09 章方案，接入现成的人机验证模块 captcha-kit，并包含真实浏览器 / 真实 TLS 两条链路。

```text
测试：75 / 75 通过        联合测试（真实 Chrome + CDP 桥 + TLS 侧车）：24 / 24 通过
零依赖：无 node_modules    运行方式：node src/cli/main.ts serve
```

## 1. 30 秒跑起来

```bash
cd crawler-kit
npm run doctor                 # 自检
npm test                       # 75 个测试
node scripts/joint-run.mjs     # 一键联合测试（自动拉起 Chrome/桥/侧车）
npm run serve                  # 网关 http://127.0.0.1:7788
```

## 2. 架构（已全部实现）

```text
   前端(BFF)   后端SDK   服务端网关   App原生桥
        └──────────┴─────┬─────┴────────────┘
                         ▼
              ┌─────────────────────┐
              │  网关 REST + SSE    │  鉴权 / HMAC / 配额 / 指标
              └──────────┬──────────┘
                         ▼
              ┌─────────────────────┐
              │  JobExecutor        │  响应阶梯：重试→换槽→升引擎→求解→换tier
              └──────────┬──────────┘
        ┌────────────────┼────────────────┐
        ▼                ▼                ▼
 ┌────────────┐   ┌────────────┐   ┌──────────────┐
 │ 身份层 ★   │   │ 引擎层     │   │ 人机验证     │
 │IdentitySlot│◀─▶│ L0/L1/L2   │◀─▶│ captcha-kit  │
 └─────┬──────┘   └─────┬──────┘   └──────────────┘
       │                │
       ▼                ▼
 ┌────────────┐   ┌──────────────────────┐
 │ 代理池      │   │ CDP桥(真实Chrome)     │
 │ Tiers S/A/B/C│  │ curl侧车(真实TLS/JA3) │
 └────────────┘   └──────────────────────┘
       ▼
 ┌────────────────────────────────────┐
 │ 管道：抽取 / 校验 / 去重 / Raw+SQLite│
 └────────────────────────────────────┘
```

## 3. 核心能力

| 层 | 能力 | 文件 |
|---|---|---|
| **身份隔离** | IdentitySlot 绑定 IP×指纹×Cookie；四重隔离；rotate 强制换指纹丢 Cookie；lease 防双写 | `src/identity/broker.ts` |
| **指纹一致性** | C1–C8 八约束；一致性哈希保证同槽恒定；漂移检测 | `src/fingerprint/generate.ts` |
| **代理池** | direct/static/file/gateway 四类 Provider；Tier S/A/B/C/X；**tier 不足拒绝发放**；EWMA 评分；站点级黑名单 | `src/proxy/*.ts` |
| **并发闸门** | per-IP / per-site / per-tenant 三级令牌桶 | `src/proxy/gate.ts` |
| **泄漏防护** | DNS 远端解析、WebRTC 禁用、13 个泄漏头拒传 | `src/proxy/leak.ts` `src/http/impersonate.ts` |
| **L0 HTTP** | 自实现 CONNECT/SOCKS5 握手（含认证）、gzip/br/zstd、头序固定 | `src/http/transport.ts` |
| **L1/L2 浏览器** | **真实 Chrome** + CDP 桥：JS 渲染、XHR 拦截、截图、反检测注入 | `services/cdp-bridge/` `src/browser/engine.ts` |
| **TLS 指纹** | **真实握手**回报 JA3/JA4，声明 vs 实测不一致即报漂移 | `services/curl-impersonate/` `src/http/ja3.ts` |
| **人机验证** | captcha-kit 四题型；预算护栏；求解结果转注入动作 | `src/challenge/solvers/human-verify.ts` |
| **管道** | 三级解析、URL 规范化 12 条、三层去重、声明式校验、Raw replay | `src/pipeline/*.ts` |
| **持久化** | **SQLite**（node:sqlite 内置）：槽/Cookie/结果/幂等/封禁账本；崩溃恢复 | `src/persist/*.ts` |
| **可观测** | 计数器/直方图/仪表 + span trace + 结构化日志 | `src/obs/*.ts` |
| **部署** | Dockerfile ×2、compose、K8s、Prometheus | `Dockerfile*` `deploy/` |

## 4. 四种接入方式

**嵌入式**
```ts
import { Client } from './src/sdk/client.ts';
const ck = Client.create({ tenant: 'acme', policyDir: './policies/sites' });
const r = await ck.fetch({
  url: 'https://shop.example.com/item/1',
  siteKey: 'shop.example.com',
  extract: [{ name: 'price', kind: { type: 'css', expr: '.price' }, transform: ['number'] }],
});
```

**网关（REST + SSE）**
```bash
npm run serve
# 浏览器控制台（建任务 / 看 SSE 实时事件 / 结果表 / 身份槽 / 代理池）
open http://127.0.0.1:7788/
curl -s localhost:7788/v1/jobs -H 'Authorization: Bearer dev-token' -H 'Content-Type: application/json' \
  -d '{"tenant":"demo","siteKey":"example.com","requests":[{"url":"https://example.com/"}]}'
```

**控制台**（`GET /` 或 `/ui`）：token 存 localStorage，一屏看 health/sites/slots/proxies；填 URL 列表提交任务后经 SSE 逐条滚动事件；结束时补齐最终结果表。`/openapi.json` 给出完整接口定义，供第三方软件直接对接。

**给第三方软件对接的 API 面**（全部 `Authorization: Bearer <token>`）：

| 端点 | 用途 |
|---|---|
| `POST /v1/jobs` | 提交采集任务，返回 `job_id` |
| `GET /v1/jobs/{id}` | 轮询任务状态与最终结果（含 verdict/data/identity/cost） |
| `POST /v1/sse-ticket` | 领一张 60s 一次性票据，用于订阅事件流 |
| `GET /v1/jobs/{id}/events` | SSE 实时事件流（浏览器 EventSource 无法设头，用 `?ticket=`；未知任务立刻 404） |
| `POST /v1/jobs/{id}/cancel` | 取消 |
| `GET /v1/sites` · `/v1/sites/{site}` | 站点策略 |
| `GET /v1/identities` · `POST /v1/identities:rotate` | 身份槽与轮换 |
| `GET /v1/proxies` | 代理池健康 |
| `GET /health` · `/metrics` · `/openapi.json` | 健康 / Prometheus / 接口定义 |

**SSE 认证**：浏览器 `EventSource` 无法自定义请求头，所以不让客户端把长期 token 拼进 URL（会落进访问日志与浏览器历史）。流程是先用 Bearer 调 `POST /v1/sse-ticket` 领一张 **60s 一次性**票据（可绑定 jobId），再用 `?ticket=` 订阅。`?token=` 默认禁用，确需兼容老客户端时设 `CK_ALLOW_SSE_TOKEN=1`。票据有效期可用 `CK_SSE_TICKET_TTL_MS` 调。

**判定器证据分级**：`src/challenge/detect.ts` 把条件分强/弱。强证据（`cf-mitigated: challenge`、`Just a moment`、`g-recaptcha`…）单独成立；弱证据（`server: cloudflare`、`AkamaiGHost`、`x-datadome`、页面里的 `_abck`/`datadome`/`challenge-platform`）只是"流量过了 CDN"，必须配上 4xx/5xx 才采信，否则会把正常内容误判成封禁。策略 YAML 里可写 `strength: weak` 与 `weak_requires_status`。

**Python SDK**
```python
from crawlerkit import RemoteClient
ck = RemoteClient("http://127.0.0.1:7788", token="dev-token")
r = ck.fetch("https://example.com/", site_key="example.com")
```

**Node SDK**
```js
import { Client } from './sdks/node/index.mjs';
const r = await new Client({ token: 'dev-token' }).fetch('https://example.com/', { siteKey: 'example.com' });
```

## 5. 三套可选链路

| 链路 | 启动 | 作用 | 不启用时的行为 |
|---|---|---|---|
| **CDP 桥** | `node services/cdp-bridge/src/server.ts --port=9223` + Chrome `--remote-debugging-port=9222` | 真实浏览器渲染 / XHR / 截图 | 浏览器引擎退化为普通请求（明确标注 degraded） |
| **curl 侧车** | `node services/curl-impersonate/src/server.ts --port=9300` | 真实 JA3/JA4 握手 | 用 Node TLS（真实但不像浏览器，**不伪造**） |
| **captcha-kit** | `cd ../captcha-kit && node hosts/desktop/main.ts --port 8080` | 验证码求解 | 仅识别挑战，不求解 |

全部通过环境变量接入：`CK_BROWSER_BRIDGE` / `CK_HTTP_SIDECAR` / `CK_CAPTCHA_ENDPOINT`。

## 6. 人机验证集成（与 captcha-kit 的分工）

| 职责 | captcha-kit | CrawlerKit |
|---|---|---|
| 图像解码 / 预处理 / OCR / 滑块缺口 / 旋转 | 全部 | 只调用 |
| AI Provider 降级链（本地 ONNX → 远程大模型） | 全部 | 只配 endpoint |
| 行为轨迹 | 基础版 | 追加滑块专用轨迹（先快后慢+微回拉，误差 ≤2px） |
| 何时求解 / 预算多少 / 解完怎么注入 | — | 全部 |
| 求解失败怎么降级（换槽/换引擎/换 tier） | — | 全部 |

| kind | captcha-kit 路由 | 产出动作 |
|---|---|---|
| image_text | `POST /v1/solve` | `type` 文本 |
| click_text / icon_select | `POST /v1/solve/click` | `click` 归一化坐标 |
| slide_gap | `POST /v1/solve/slide_gap` | `drag` 距离 + 轨迹 |
| rotate | `POST /v1/solve/rotate` | `rotate` 角度 |

预算：`CK_CAPTCHA_BUDGET_USD`（每站每日）+ 单任务上限，超限直接失败，不无限烧钱。

## 7. 测试

```bash
npm test                       # 127 个（单元/集成/验证码/e2e/持久化/JA3/集成/回放/提交/判定/SSE）
npm run test:all               # npm test + 联合测试
npm run test:joint             # 联合测试（真实 Chrome + CDP + TLS 侧车，固定端口 9333）
npm run joint:captcha          # 四题型实战：抓页→求解→回放→页面自判（自动拉起全部依赖）
npm run bench:captcha          # 压测（求解 + 网关），产出 QPS/P50/P95/错误率/RSS
npm run bench:sweep            # 并发扫描，找容量拐点
npm run bench:shard            # 多进程横向扩容验证
npm run bench                  # 内置吞吐基准
npm run check:fp               # 指纹一致性 250 样本
```

**`npm test` 为什么不含 `test:joint`**：后者会真起 Chrome（固定端口 9333）并在 CPU 上跑渲染，
与套件里 ONNX 密集的测试并行会互相拖慢导致启动超时（实测 120s 未完成）。
它是重型验收套件，单独跑；`npm run test:all` 两个都跑。

关键断言：

- 同一 IdentitySlot 两次观测 **UA / sec-ch-ua / platform / lang / fpId 完全一致**
- `rotate` 后 **cookieJarId 必变**（换 IP 不换 Cookie = 致命错误）
- 跨租户 **不共用槽、不共用 cookie jar**
- tier 不足 **直接拒绝**，不静默降级
- `X-Forwarded-For` / `Via` 等 13 个泄漏头 **永不出站**
- 声明 chrome JA3 vs 实测 Node TLS → **必报 mismatch**
- 幂等键 **跨进程生效**（SQLite）
- 崩溃后 `recoverJobs` 把 running 改 interrupted

## 8. 目录

```text
crawler-kit/
├─ src/
│  ├─ core/          types / engine / identity
│  ├─ config/        yaml / policy / settings
│  ├─ fingerprint/   profiles / geo / generate（C1-C8）
│  ├─ proxy/         provider / score / gate / leak
│  ├─ http/          engine / transport / impersonate / cookie / ja3 / sidecar
│  ├─ browser/       engine（启动参数 + 注入 + CDP 桥）
│  ├─ identity/      broker（分配/粘性/状态机/隔离自检）
│  ├─ challenge/     detect / solver / solvers/human-verify
│  ├─ pipeline/      url / extract / dedup / validate / sink
│  ├─ persist/       db(SQLite) / stores
│  ├─ router/        engine-select（决策树）
│  ├─ scheduler/     executor（响应阶梯）
│  ├─ gateway/       server(SSE) / auth(HMAC) / health
│  ├─ obs/           metrics / logger / trace
│  ├─ sdk/           client（嵌入式）
│  └─ cli/           serve / worker / doctor / bench / lint
├─ services/
│  ├─ cdp-bridge/    真实浏览器渲染服务
│  └─ curl-impersonate/  真实 TLS 指纹服务
├─ sdks/             node / python
├─ policies/         sites/*.yaml  rules/*.yaml
├─ tests/            unit integration captcha e2e persist ja3 joint
├─ scripts/          joint-run.mjs（一键联合测试）
├─ deploy/           k8s.yaml  prometheus.yml  curl-impersonate/
└─ Dockerfile  Dockerfile.browser  docker-compose.yml
```

## 9. 文档

- **[docs/部署指南.md](docs/部署指南.md)** —— 怎么部署：三种方式、环境变量、健康检查、上线检查单（源码与 dist 两条路径已净室实测）
- [docs/开发进度与计划.md](docs/开发进度与计划.md) —— 已完成项与后续计划，带验收标准
- [docs/真实站点冒烟.md](docs/真实站点冒烟.md) —— 在真实第三方站点上跑通链路的结果
- [docs/联合实战与压测报告.md](docs/联合实战与压测报告.md) —— 五类题型真机闭环 + QPS/P95/扩容比
- [docs/联合测试报告.md](docs/联合测试报告.md) —— 24 项联合测试结果 + 发现并修复的 4 个真实缺陷
- [docs/接入指南.md](docs/接入指南.md) —— 接进第三方软件的操作细节
- [01](01-调研与架构.md) [02](02-防封与代理隔离.md) [03](03-多端接入与整合.md) [04](04-反爬对抗与引擎.md) [05](05-数据管道与存储.md) [06](06-可观测与运维.md) [07](07-落地路线与验收.md) [08](08-代码骨架.md) [09](09-云上扩容与多客户端.md) —— 原始方案

## 10. 验证码识别集成（crawler-kit × captcha-kit）

crawler-kit 通过 `src/challenge/kit/` 与 captcha-kit 桌面宿主对接，跑通"识别 → 求解 → 回放到真实页面"整条链。

### 10.1 三个集成模块

| 模块 | 职责 |
|------|------|
| `src/challenge/kit/client.ts` | captcha-kit 契约精确客户端（4 条 `/v1/solve*` + health/providers/usage），错误码映射、坐标契约注释、`rescalePlan` 渲染像素换算 |
| `src/challenge/kit/page-captcha.ts` | 从挑战页 HTML 抠素材（data URI / `<img>` / `background-image`），按标签属性猜背景图与拼图块，排除 logo/头像 |
| `src/challenge/kit/apply.ts` | 把 captcha-kit 的 plan 翻成 CDP Input 鼠标事件（拖动/点选/旋转/输入） |

`HumanVerify`（`src/challenge/solvers/human-verify.ts`）是统一入口：
- `solve(kind, task)`：调用方已拿到 base64 时直接求解
- `solveFromPage({ html, url, fetcher, kind?, selectors? })`：挑战页全流程，自动抠图 + 求解 + 产出回放动作

`fetcher` 必须走当前身份槽（同 Cookie/UA/代理/指纹）去取验证码图 —— 挑战 token 绑会话，换出口去拉图解出来也过不了校验。`app.ts` 默认用 `HttpEngine.fetchBinary(slot, url, referer)` 注入。

### 10.2 服务端几何契约（踩过坑）

- `POST /v1/solve/slide_gap` 的 `x/y/w/h/distance` 是 **`decodeImage(maxSide=340)` 缩放后**的像素；响应额外返回 `scale / originalWidth / distanceOriginal`，客户端必须换算，否则大图会系统性少拖
- `withPlan=true` 时，plan 里的 `track / targetPoint.px` 已经在**原图像素**空间
- `POST /v1/solve/click` 的 `points` 是 0~1 归一化值；`rotate` 的 `angle` 正=顺时针

回放时用 anchor 元素实际渲染框做线性换算：`pageX = rect.left + px * (渲染宽 / 原图宽)`。拖动以把手中心为起点、按轨迹增量走（站点校验相对位移，绝对坐标会偏）。

### 10.3 CDP 桥新增两个端点

```bash
POST /ck/act      { plan, anchor, scale?, settleMs?, screenshot? }
                  → { ok, action, events, elapsedMs, scale, anchorRect, screenshot? }
POST /ck/verify   { handleSelector, successSelector?, expectedPx? }
                  → { ok, detail, movedPx?, successFound? }
```

`/ck/act` 连到当前 page target 直接操作（不再导航），因为"求解 → 回放"必须落在同一页面上。

### 10.4 全链路联调

```bash
# 三个服务
cd ../captcha-kit && node hosts/desktop/main.ts --port 8080 &
node tests/fixtures/fake-slide-page.mjs &          # 本地伪造滑块页 :18888
CHROME_BIN="C:\Program Files\Google\Chrome\Application\chrome.exe" \
  node scripts/joint-captcha.mjs
```

预期输出：

```text
抓页: status=200 htmlBytes=4004 url=http://127.0.0.1:18888/
解题: kind=slide_gap distance=179px provider=captcha-kit cost=$0 hasPlan=true
回放: ok=true action=drag events=49 elapsed=1498ms scale=1.000
校验: handleX=227 success=true expected=180
全链路通过 ✓ 伪造滑块缺口=180px，解出=179px，页面确认=PASS
```

### 10.5 集成测试

```bash
node --test tests/kit-integration.test.ts   # 真起 captcha-kit 子进程，12 项：契约/几何/题型推断/错误映射
node --test tests/kit-replay.test.ts        # 假 CDP 连接验证回放换算，7 项：拖动/缩放/点选/旋转/输入
```

### 10.6 本环境的能力边界（实测）

| 题型 | 状态 | 实测 |
|------|------|------|
| slide_gap | ✅ 纯算法，零成本 | 6/6 fixture，误差 0px；真机 Chrome 全链路 PASS |
| rotate | ✅ 纯算法 | 6/6，偏差 0.2~0.8° |
| click_text / icon_select | ✅ 纯算法候选 + plan | 返回归一化坐标与点击节奏 |
| image_text | ✅ 本地 ONNX | 6/6（大小写不敏感），17~43ms，置信度 1.00 |

启用本地 OCR 的前提（本机已按此配置）：

1. `captcha-kit/node_modules/` 里放 `onnxruntime-node@1.19.2` + `onnxruntime-common@1.19.2`（1.31.x 的 win32 预编译在本机会加载即崩，1.19.2 正常）
2. 用 `text_beta.onnx` + `charset_beta.json`。`charset_old.json` 是坏数据（8209 项里 3897 项脏字符、无 A/K/a），宿主已加字符集健康检查，坏的字符集直接拒绝加载而不是静默吐逗号
3. `text_beta` 大小写不敏感，响应里 `caseInsensitive: true` 会透传给 crawler-kit

配远程大模型（`CAPTCHA_AI_BASE_URL` / `CAPTCHA_AI_API_KEY` / `CAPTCHA_AI_MODEL`）则在本地模型之上再叠一层降级。crawler-kit 侧不用改代码。
