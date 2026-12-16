# 00 · 总览（先读这一页）

**CrawlerKit（CK）** —— 一个可嵌入任意软件、面向多端（前端 / 后端 / 服务端 / App）的**防封采集中间件**。
一句话：**一套 Rust 核心 + 五层防封 + 代理与指纹双隔离 + 四种接入形态**。

## 1. 这个方案解决什么

| 痛点 | 方案回应 |
|---|---|
| 爬虫到处写，每个项目一套 | 一份核心，五端共用同一契约（JobSpec / JobEvent） |
| 一换 UA 就封，封了不知道为什么 | 身份槽 IdentitySlot：IP × 指纹 × Cookie × 时区语言 全部自洽绑定 |
| 代理买了很多，还是被封 | 代理分层分级 + 站点策略绑定 + 并发闸门（真正的防封开关） |
| 前端也想抓 | 前端只能走 BFF（TLS 指纹在前端伪造不出来），方案里明确了边界 |
| 接到别人系统里很别扭 | 稳定 ABI：REST + gRPC + 四语言 SDK + 回调事件，宿主零侵入 |
| 封了只能重启进程 | 状态机 + 响应阶梯（6 级）+ 三道熔断，自动降级不炸 |
| 成本不可控 | 成本模型 + 预算护栏（代理 GB / 打码 USD / 租户日配额） |

## 2. 五个核心设计决策（这是本方案与其他方案的区别）

1. **核心用 Rust 写一遍**，通过 napi-rs / pyo3 / uniffi / C-ABI 投影到 Node、Python、Android、iOS、桌面。
   → 理由：要同时覆盖四端，用 Python 核心会陷入"四处打包 + 四处版本漂移"。
2. **防封的核心不是 header 伪装，是"身份一致性 + 频率控制"**。
   → UA 与 JA3 不同源 = 秒封；请求太快 = 必封。两件事优先级高于任何指纹技巧。
3. **引擎分档路由（L0 HTTP → L1 无头 → L2 强化内核 → L3 真机）**，80% 流量用 L0，命中挑战才升档。
   → 理由：成本差 30–100 倍，全站上无头浏览器是烧钱且更容易被识别。
4. **身份槽是唯一的隔离单位**，四重隔离（租户 / 站点 / slot / 任务）；换 IP 必须换指纹丢 Cookie。
   → 理由：只换 IP 不换指纹，会被 canvas+fonts 做跨 IP 关联，封得更彻底。
5. **站点策略是数据不是代码**（YAML 热更 + 灰度 A/B），规则改动不重启、不发布。

## 3. 文档索引

| 文件 | 内容 |
|---|---|
| [01-调研与架构.md](01-调研与架构.md) | 需求拆解、12 个开源项目借鉴/不借鉴、分层架构、技术选型、仓库结构 |
| [02-防封与代理隔离.md](02-防封与代理隔离.md) | 封禁原理、IdentitySlot、四重隔离、代理池分级评分、并发闸门、泄漏防护、指纹一致性、响应阶梯、SitePolicy |
| [03-多端接入与整合.md](03-多端接入与整合.md) | JobSpec/JobEvent 契约、五种接入形态（SDK/Sidecar/网关/原生桥/BFF）、第三方软件整合矩阵、鉴权租户、嵌入式坑位 |
| [04-反爬对抗与引擎.md](04-反爬对抗与引擎.md) | 引擎能力矩阵、impersonate 表、CDP 泄漏补丁、Context 隔离、人类化原语、挑战识别求解、决策树、指纹 CI 门禁 |
| [05-数据管道与存储.md](05-数据管道与存储.md) | 管道拓扑、三级解析、URL 规范化 12 条、三层去重、增量策略、签名复现、存储分层、质量指标 |
| [06-可观测与运维.md](06-可观测与运维.md) | 指标清单、SLO 告警、成本模型、风控边界、Runbook、多租户配额 |
| [07-落地路线与验收.md](07-落地路线与验收.md) | P0–P4 分期交付、目录骨架、关键接口签名、DoD 验收清单、工时估算 |
| [08-代码骨架.md](08-代码骨架.md) | 可直接开工的核心代码骨架（Rust 核心 / 网关 / Python SDK / 策略 YAML） |

## 4. 一图看懂

```text
   前端(BFF)   后端SDK   服务端网关   App原生桥
        │          │          │            │
        └──────────┴────┬─────┴────────────┘
                        ▼
              ┌──────────────────┐
              │   统一契约 API   │  JobSpec / JobEvent / SSE
              └────────┬─────────┘
                       ▼
              ┌──────────────────┐
              │  编排 Orchestrator│  去重 · 队列 · 优先级 · 断点续跑
              └────────┬─────────┘
                       ▼
        ┌──────────────┴──────────────┐
        ▼                             ▼
 ┌─────────────┐              ┌──────────────┐
 │ 身份层 ★    │◀── 绑定 ────▶│ 引擎层 L0-L3 │
 │ IdentitySlot│              │  HTTP/浏览器 │
 └──────┬──────┘              └──────┬───────┘
        │                            │
        ▼                            ▼
 ┌─────────────┐              ┌──────────────┐
 │ 代理池 Tier │              │ 挑战求解器   │
 │ S/A/B/C/X   │              │ Solver 队列  │
 └─────────────┘              └──────────────┘
                       ▼
              ┌──────────────────┐
              │ 管道 解析/去重/存储│  Raw → 结构化 → 事件
              └──────────────────┘
                       ▼
              可观测（Trace/Metrics/成本）
```

## 5. 关键数字（用于立项汇报）

- 目标封禁率 **< 3%**，挑战自动通过率 **> 85%**，任务成功率 **> 97%**。
- L0 HTTP 引擎承载 **60–70%** 请求；成本仅为无头浏览器的 **1/30**。
- Raw 层 replay 让"规则改版重跑"成本降到 **1/10**。
- 可交付版本（P0–P3，能接第三方软件）：**约 3 个月 / 5–6 人**。

---
# 01 · 调研与总体架构

> CrawlerKit（代号 CK）· 多端接入的防封采集中间件 · v1.0

## 1. 需求拆解：把"专业 + 防封"翻译成可验收指标

| 原始关键词 | 工程指标 |
|---|---|
| 专业 | 明确引擎分层、失败分级（可重试/需换身份/需挑战/需人）、可观测、SLA、成本核算 |
| 防封 | 单站点封禁响应率 < 3%；IP 永久拉黑 < 1%/日；挑战页自动通过率 > 85% |
| 全场景 | 同一 Request/Response 契约覆盖：纯 HTTP、渲染页、JS 挑战、登录态、App API、前端 BFF |
| 前端/后端/服务端/App | 4 种接入形态（嵌入 SDK / Sidecar / 网关 / 原生桥）语义一致 |
| 参考成熟项目 | 逐一列出借鉴点与「不借鉴」原因，避免抄成四不像 |
| 可整合 | 稳定 ABI：REST + gRPC + SDK + 事件流；无侵入、可灰度、可回滚 |
| IP 代理隔离 | IP × 指纹 × Cookie × 时区语言 一一绑定；按站点分池；不跨任务复用；DNS/WebRTC 不泄漏 |

### 三个硬约束（决定架构形态）

1. **TLS/JA3 指纹在前端伪造不出来** → 浏览器 JS 层"防封"天花板极低。前端只能做 BFF 转发，硬活必须在服务端或原生层。
2. **要同时出 Node/Python/Android/iOS 四份绑定** → 核心只写一遍 **Rust**，比"Python 核心 + 四处打包"省一半以上维护量。
3. **防封本质是"身份一致性"问题**，不是 header 伪装 → IP、JA3/JA4、UA-CH、时区、语言、Cookie、行为节奏必须同源同源再同源。

## 2. 参考项目调研（借鉴 / 不借鉴）

### 2.1 抓取框架与调度

| 项目 | 借鉴 | 不借鉴 |
|---|---|---|
| Scrapy | Middleware 链、Downloader 重试/延迟语义、Item Pipeline、Selector | Twisted 单进程调度、跨引擎扩展靠 monkey patch |
| scrapy-redis | 分布式队列 + 去重集合模型（升级为 Redis Stream + 幂等键） | 无租约/无 ack，任务易丢 |
| Crawlee | SessionPool、ProxyConfiguration、自适应并发、队列持久化、指纹一致性思路 | 只服务 Node |
| Colly | 极简 Collector/Fetcher 接口、限速器实现 | 功能面窄 |
| Crawlab / Gerapy | 节点管理、任务生命周期、UI 抽象 | 控制面过重 |
| Katana / gau / hakrawler | 广度发现插件（URL 语料生成） | 只做发现，不做执行 |

### 2.2 浏览器自动化与反检测

| 项目 | 借鉴 | 备注 |
|---|---|---|
| Playwright / Puppeteer | CDP 驱动、BrowserContext 隔离、请求拦截 | 默认存在 CDP 可探测面（Runtime.enable 泄漏） |
| patchright | 补掉 CDP 泄漏（Runtime.enable、Console API、--enable-automation） | 生产首选，Apache-2.0 |
| rebrowser-patches | 同类补丁思路，可对照自研 patch 集 | 需随引擎版本维护 |
| Camoufox | Firefox C++ 层指纹注入，指纹与 geo 联动 | 指纹质量天花板最高，MPL-2.0 |
| nodriver / undetected-chromedriver | 无 webdriver 特征启动 | UC 趋停更，只作参考 |
| stealth 系列插件 | JS 注入清单基线（navigator/chrome.runtime/WebGL/permissions…） | 按引擎版本维护 |
| fingerprint-chromium | 编译期指纹定制 | 成本最高档，规模化后再上 |
| CreepJS / BrowserLeaks / bot.sannysoft / iphey | 指纹与泄漏自检基线，必进 CI | 每次升级引擎跑回归 |

### 2.3 协议层 / TLS 指纹

| 项目 | 借鉴 |
|---|---|
| curl_cffi | impersonate="chrome124" 打包 JA3/JA4 + H2 SETTINGS + header order，事实标准 |
| curl-impersonate | 上述的 curl 补丁基线 |
| tls-client (bogdanfinn) / uTLS | Go 侧 ClientHello 定制、JA4 对齐 |
| rquest (Rust) | Rust 侧 chrome 指纹 impersonate，作为核心协议引擎底座 |
| h2 / hyper | HTTP/2 SETTINGS 帧序、pseudo-header 顺序可控 |
| hrequests | 浏览器指纹 + 请求库融合的 API 设计 |

### 2.4 代理与出口

| 项目 | 借鉴 |
|---|---|
| proxy_pool (jhao104) | "抓取→校验→评分→淘汰"的池化状态机（只要模型，不要免费源） |
| ProxyBroker2 | 并发校验 + 分级（transparent/anonymous/elite） |
| gost / mubeng / sing-box / mihomo | 多协议链式转发，做代理网关层 |
| 3proxy / squid | 自建出口集群、按租户 ACL、连接复用 |
| 商业住宅/移动池（BrightData/Oxylabs/IPRoyal 等） | 统一抽象成 ProxyProvider 实现 |
| ipinfo / ip2location / IPQS | 归属、ASN、数据中心判定、风险分 → 决定"这 IP 能否用于这站" |

### 2.5 挑战与验证码

| 项目 | 借鉴 |
|---|---|
| FlareSolverr | CF IUAM/Turnstile 浏览器代解服务化封装 |
| cloudscraper | 老式 CF JS 挑战纯算力解（仅兼容层） |
| ddddocr / captcha_trainer | 图形/滑块 OCR 与自训模型（自有站点、低难度） |
| 2captcha / CapSolver 类打码平台 | Turnstile/reCAPTCHA/hCaptcha 外接，统一 CaptchaSolver 接口 |

### 2.6 治理

OpenTelemetry + Prometheus + Grafana + Loki（trace 贯穿任务→请求→身份→代理→挑战）；ClickHouse 存请求级宽表（比 ES 便宜 5–10 倍）。

> **许可证**：上表许可证各异（BSD/Apache-2.0/MIT/MPL-2.0/GPL 系）。商用前逐项核对；GPL 系只做进程级隔离调用，不静态链接。

## 3. 总体架构

```
┌────────────────────────────────────────────────────────────────────┐
│ 接入层  HTTP Gateway(REST/WS) │ gRPC │ MQ Producer/Consumer │ SDK×4   │
├────────────────────────────────────────────────────────────────────┤
│ 编排层  任务编排 │ 去重 Dedup │ 队列 │ 优先级/租户配额 │ 断点续跑      │
├────────────────────────────────────────────────────────────────────┤
│ 执行层  L0 HTTP(TLS指纹) → L1 无头浏览器 → L2 反检测内核 → L3 人工    │
│         统一 Engine Trait: fetch(spec) -> Response                  │
├────────────────────────────────────────────────────────────────────┤
│ 身份层★ IdentitySlot = IP × 指纹 × CookieJar × UA-CH × Geo × TTL     │
│         SessionBroker: 分配/粘性/回收/熔断/命名空间隔离                │
├────────────────────────────────────────────────────────────────────┤
│ 网络层  ProxyProvider 池 │ 健康检查 │ 评分 │ 直连/HTTP/SOCKS5/隧道     │
│         DNS 防泄漏 │ WebRTC 屏蔽 │ 出口地域亲和                        │
├────────────────────────────────────────────────────────────────────┤
│ 能力层  挑战识别/Solver │ Captcha │ 解析规则 │ 数据校验 │ 变更检测      │
├────────────────────────────────────────────────────────────────────┤
│ 基础层  配置中心 │ Metrics/Log/Trace │ KMS │ 限流 │ 预算 │ 多租户隔离   │
└────────────────────────────────────────────────────────────────────┘
```

### 3.1 核心抽象（Rust trait 骨架，其余语言绑定只是它的投影）

```rust
pub trait Engine: Send + Sync {
    fn capability(&self) -> EngineCaps;           // http / render / js-challenge / login
    async fn fetch(&self, req: FetchSpec, id: &IdentitySlot) -> Result<Response, FetchError>;
}

pub struct FetchSpec {
    pub url: String,
    pub method: Method,
    pub headers: HeaderMap,
    pub body: Option<Bytes>,
    pub wait: WaitPolicy,        // networkidle / selector / js-expression / delay
    pub capture: CaptureFlags,   // html / screenshot / har / xhr-json / cookies
    pub tier: EngineTier,        // Auto | Http | Headless | Hardened | Manual
}

pub struct Response {
    pub status: u16,
    pub html: Option<String>,
    pub xhr: Vec<XhrRecord>,
    pub cookies: CookieJar,
    pub fingerprint_id: FpId,
    pub proxy_id: ProxyId,
    pub cost: Cost,
    pub verdict: Verdict,        // Ok | Blocked | Challenge | RateLimited | Captcha
}
```

### 3.2 技术选型与理由

| 层 | 选型 | 理由 |
|---|---|---|
| 核心 | Rust (tokio + rquest + CDP) | 一份代码 → bin / napi-rs(Node) / pyo3(Python) / uniffi(Kotlin+Swift) / C-ABI |
| 协议引擎 | rquest + 自维护 impersonate 表 | JA3/JA4 + H2 SETTINGS + header 顺序一次对齐 |
| 浏览器 | Playwright(+patch 集) 与 Camoufox 双实现 | Chromium 生态全、Firefox 指纹强，按站点选引擎 |
| 控制面 | Node/TS (Fastify + BullMQ) 或 Go | 团队熟悉；控制面挂了不影响执行面 |
| 状态 | Postgres（任务/身份/租户） | 事务 + JSONB 规则 |
| 队列 | Redis Stream（中小）/ Kafka（大） | 消费组 + 可回放 |
| 明细 | ClickHouse | 请求级宽表 + 封禁率聚合 |
| 部署 | Docker + K8s（按队列深度 HPA） | 代理节点与浏览器节点分 Pool |

### 3.3 仓库结构

```
crawler-kit/
├─ crates/
│  ├─ ck-core/        # 抽象：Engine/Identity/FetchSpec/错误分级
│  ├─ ck-http/        # L0 协议引擎（TLS/H2 指纹）
│  ├─ ck-browser/     # L1/L2 浏览器引擎（CDP、patch 集、profile）
│  ├─ ck-proxy/       # Provider、健康检查、评分、链路
│  ├─ ck-fingerprint/ # 指纹库、一致性映射、geo↔指纹匹配
│  ├─ ck-challenge/   # 挑战识别与 Solver 编排
│  ├─ ck-store/       # Writer、去重、增量检测
│  └─ ck-ffi/         # napi/pyo3/uniffi/cdylib 绑定
├─ apps/
│  ├─ ck-gateway/     # REST/WS/gRPC（Sidecar + 集群两形态）
│  ├─ ck-worker/      # 执行节点（可只跑 http 或只跑 browser）
│  └─ ck-console/     # 任务/身份/代理/封禁率看板
├─ sdks/{node,python,android,ios,web}
├─ deploy/            # helm / compose / 代理网关模板
└─ tests/             # 指纹回归 + 站点回归集
```

---
# 02 · 防封核心：代理隔离 + 身份体系

> 这一章是整个模块的命根子。防封不是"换 IP"，是**维持一条自洽的身份链**并**在正确的时机换掉它**。

## 1. 第一性原理：站点为什么封你

| 观测面 | 站点看到的东西 | 我们的对策 |
|---|---|---|
| 网络层 | IP、ASN、是否机房 IP、IP 历史信誉、同 IP 并发数 | 代理池分级 + 站点绑定 + 并发闸门 |
| 传输层 | JA3/JA4、H2 SETTINGS 帧序、ALPN、证书扩展 | HTTP 引擎 impersonate，UA ↔ JA3 严格配对 |
| 应用层头部 | UA、UA-CH(sec-ch-ua)、Accept-Language、Referer、Header 顺序 | HeaderProfile 模板，与引擎指纹同源 |
| 会话层 | Cookie、登录态、localStorage、指纹种子 | IdentitySlot 粘性绑定 |
| 运行环境 | Canvas/WebGL/Audio、字体、屏幕、时区、硬件并发、WebRTC | 指纹档位（见 `4） |
| 行为层 | 请求间隔分布、鼠标/滚动、页面停留、导航路径 | 行为节奏器 + 人类化导航 |
| 业务层 | 访问频率、账号维度、接口参数完整性（签名/token） | 频率漏斗 + 签名中间件 |
| 反爬产品 | CF / Akamai / DataDome / PerimeterX / 阿里 / 腾讯 | 挑战识别 + 分层回退 |

**关键判断**：单点伪装必死。UA 说 Chrome、JA3 却是 Python-requests，直接进黑名单。所以第一条铁律：

> **同一 IdentitySlot 内所有观测面必须互相自洽；跨站点必须互相独立。**

## 2. 身份隔离模型 IdentitySlot

### 2.1 定义

```text
IdentitySlot (身份槽) = {
  id            : 稳定 ID（ULID）
  namespace     : 租户/软件实例隔离域        ← 隔离第一维
  site_key      : 站点指纹（域名 + 反爬产品 + 策略哈希）
  proxy         : { ip, port, scheme, asn, country, city, is_dc, risk }
  fingerprint   : { fp_id, ua, ua_ch, ja3, ja4, h2_profile, screen, canvas_seed,
                    webgl_vendor, fonts_hash, tz, lang, hw_concurrency, platform }
  cookie_jar    : 加密持久化（每 slot 独立记录/文件）
  storage_state : localStorage / IndexedDB（浏览器引擎）
  geo           : { country, tz, lang }        ← 必须与代理 IP 归属同源
  behavior      : { pace_profile, action_delay_ms, mouse_model }
  life          : { created_at, ttl, request_count, error_count, state }
  state         : Active | Cooling | Quarantined | Retired
}
```

### 2.2 四重隔离规则（硬性）

1. **租户隔离（namespace）**——A 软件实例的 cookie / 代理 / 指纹永不出现在 B 实例。存储层用 namespace 前缀 + Postgres RLS 双保险。
2. **站点隔离（site_key）**——同 IP 打完 A 站不直接打 B 站（尤其 B 站是 CF/DataDome）。site_key 参与池分区。
3. **身份隔离（slot）**——IP ↔ 指纹 ↔ Cookie 绑死；**换 IP 必须换指纹、丢 Cookie**。反例：IP 变了但 canvas 没变 = 跨 IP 关联信号。
4. **任务隔离（task）**——同一 slot 严格串行（除非站点策略允许并发 ≤N）；不同 slot 可并发。

> 常见错误：只轮换 IP、指纹复用 → 站点用 canvas+fonts 做跨 IP 关联，反而被判"同一团伙"，封得更快。

### 2.3 Slot 生命周期状态机

```text
        allocate
  [Pool] ────────▶ Active ──(403/429/挑战失败达阈值)──▶ Cooling(冷却 T)
                     │  ▲                                   │
                     │  └──────(健康检查通过/挑战成功)────────┘
                     │
                     │(连续封禁 ≥3 slot / IP 被标记)
                     ▼
               Quarantined ──(人工或 TTL 到期)──▶ Retired（存档供分析）
```

状态迁移**按 site_key 独立记账**：同一 IP 在 A 站被 429 不影响它在 B 站的资格，但在 B 站降权。

## 3. 代理池设计

### 3.1 Provider 抽象（商业池 / 自建池 / 隧道池统一）

```rust
#[async_trait]
pub trait ProxyProvider: Send + Sync {
    fn name(&self) -> &str;
    /// sticky=true 返回长期同一出口（住宅/移动常用）
    async fn acquire(&self, q: ProxyQuery) -> Result<ProxyLease, ProxyError>;
    async fn release(&self, lease: &ProxyLease, reason: ReleaseReason);
    async fn health(&self) -> ProviderHealth;
}

pub struct ProxyQuery {
    pub country: Option<Country>,
    pub region: Option<String>,
    pub asn_allow: Vec<u32>,            // 白名单 ASN（住宅/移动）
    pub deny_datacenter: bool,          // 默认 true
    pub sticky_ttl: Option<Duration>,   // 粘性会话时长
    pub max_risk_score: f32,            // IPQS/AbuseIPDB 风险分上限
    pub scheme: Scheme,                 // Http | Socks5 | Tunnel
    pub site_key: String,
    pub tenant: TenantId,
}
```

四类实现：

- **StaticListProvider**：自建/采购的静态代理表（CSV/API），带并发权重。
- **RotatingGatewayProvider**：商业轮换网关（一次一 IP），需支持 session 参数粘性。
- **ResidentialProvider**：住宅/移动池（country + session-id 粘性）。
- **SelfHostedProvider**：自有云主机 + 3proxy/gost，按地域分组，隧道回源。

### 3.2 分层分级（决定"这个 IP 配不配打这个站"）

```text
Tier S  移动 4G/5G 原生 IP、住宅 ASN、低风险分  → 只喂高风险站（DataDome/Akamai/登录态）
Tier A  住宅静态 / 长粘性住宅                   → 主力：登录态、强挑战站
Tier B  干净独享机房 IP（未被标记）              → 普通站、API、大批量
Tier C  共享低成本机房                          → 只做发现、探测、低价值页
Tier X  免费/公开代理                           → 仅测试探测，永不进生产
```

站点策略里声明 `required_tier`，SessionBroker 只从对应池发放，**禁止降级**（低 tier 打高要求站＝送人头）。

### 3.3 质量评分（动态权重）

```text
score(ip, site) = + w1*成功率
                  + w2*(1 - 响应时间归一)
                  + w3*(1 - 被挑战率)
                  + w4*站点亲和历史（该 IP 在该站曾成功）
                  - w5*站点封禁计数
                  - w6*共享度（同 IP 并发槽占用）
                  - w7*风险分
```

- 权重**按站点独立学习**（同一 IP 在不同站点表现差异巨大）。
- EWMA 衰减：`s ← α*s + (1-α)*result`，α≈0.9。
- 连续 3 次失败 → Cooling，指数退避 `min(2^n * 60s, 2h)`。
- 站点级永久封禁（403 + 挑战页特征 + 多次）→ 写 `blocklist(ip, site)`，不再发放。

### 3.4 并发闸门（比换 IP 更有效的防封手段）

三级 token bucket：

```text
per-IP   : 1–2 并发，8–20 req/min（登录态站 0.5 req/s）
per-ASN  : 站点策略红线（常见：同一 /24 段 10 req/s）
per-site : 站点整体预算（自保：别把站打挂，也别让自己整段被封）
per-tenant: 日预算 + 流量成本预算（代理按 GB 计费，必须限）
```

> 很多封禁不是因为你像机器人，而是因为**你太快**。这一层性价比最高。

### 3.5 泄漏防护清单（必做）

| 泄漏点 | 处理 |
|---|---|
| DNS | 浏览器 `--host-resolver-rules` 强制代理解析；HTTP 引擎用 SOCKS5h（远端解析）；禁本地 DoH 回退 |
| WebRTC | `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` + 禁 STUN |
| IPv6 | 代理无 v6 时禁 v6，避免 v4 走代理而 v6 直连 |
| 时区/语言 | 与出口 IP 国家一致（TZ / Accept-Language / Intl） |
| 地理位置 | CDP `Emulation.setGeolocationOverride` 对齐 |
| 字体/系统语言 | 镜像按 Geo 分区构建（zh-CN / en-US / ja-JP） |
| 时间同步 | 容器 NTP 对齐，避免签名因 Date 偏移失败 |
| SNI | 直连与代理模式都保证 SNI=目标域，不泄漏内网域名 |

## 4. 指纹体系（与代理强绑定）

### 4.1 指纹档位

| 档位 | 内容 | 适用 |
|---|---|---|
| F0 协议指纹 | JA3/JA4 + H2 SETTINGS + header order + UA | L0 HTTP 引擎，覆盖 60–70% 站点 |
| F1 轻量浏览器 | 真实 Chrome/Chromium + patch 集 + Canvas/WebGL seed | 常规渲染页 |
| F2 强化指纹 | Camoufox / 定制内核 + 字体音频硬件全套一致 | Turnstile / DataDome / 登录态 |
| F3 设备指纹 | 真机或云手机（设备 ID、传感器、电量、应用列表） | App 接口、设备绑定风控 |

### 4.2 一致性约束（自洽性校验，发布前静态检查）

```text
C1 UA 版本  ↔ JA3/JA4 指纹集 必须同源（同一浏览器版本）
C2 UA      ↔ UA-CH（sec-ch-ua / platform / mobile）
C3 tz/lang/geo ↔ 代理 IP 国家（禁止 日本IP + 中文时区 + 美式语言）
C4 屏幕分辨率 ↔ WebGL 参数 ↔ devicePixelRatio ↔ 平台(Windows/Mac)
C5 hardwareConcurrency / deviceMemory ↔ 指纹档位
C6 字体列表 ↔ 操作系统（容器必须装匹配字体，否则 fonts 探测露馅）
C7 Canvas/Audio seed 在 slot 生命周期内恒定，换 slot 才换
C8 引擎内核版本 ↔ navigator.userAgentData.getHighEntropyValues 输出
```

实现：`FingerprintProfile` 是离线预生成表（真实设备采样 + 组合校验），运行时按 `consistent_hash(slot_id)` 取档，保证同 slot 永远同指纹。

### 4.3 行为节奏

- 间隔服从**对数正态分布**（固定 sleep 本身就是特征）。
- 导航路径：首页 → 列表 → 详情，而不是直接打详情。
- 浏览器：分段滚动 + 随机停顿、贝塞尔鼠标轨迹、焦点切换。
- 会话：每 slot 有"日活曲线"，避免 24h 均匀请求。

## 5. 封禁识别与响应

### 5.1 判定信号表

| 信号 | 含义 | 动作 |
|---|---|---|
| 403 + CF 页特征 / `cf-mitigated: challenge` | 挑战 | 升引擎 → Solver |
| 429 / Retry-After | 频率 | slot 冷却 + 全局降速 |
| 200 但返回验证码/空壳 HTML | 软封 | 判 Blocked |
| 重定向 `/sorry/` `/captcha/` `/verify` | 软封 | Cooling + 换 slot |
| TLS 握手被 RST | IP 层封 | 该 IP 进站点 blocklist |
| 响应体关键词（访问过于频繁/unusual traffic/Access Denied） | 封禁 | Blocked |
| JS 校验失败、cookie 未下发 | 指纹被识别 | 升指纹档 |
| 登录态突然失效 | 账号风控 | Cooling / 转人工 |

判定器做成**可配置规则包**（YAML/JSON），按站点 override，不硬编码。

### 5.2 响应阶梯（Ladder）

```text
① 同 slot 退避重试（≤1 次）              成本 0
② 换 slot（同 tier 同地区）               成本 低
③ 升引擎 HTTP → 无头 → 强化指纹           成本 中
④ 挑战求解（Turnstile / 滑块 / 验证码）     成本 中高
⑤ 升 tier（住宅/移动）+ 换地区             成本 高
⑥ 转人工队列 / 降频等待 / 该站暂缓          兜底
```

每级打点 `ban_ladder_level{site}`，用于判断"该站是否已打不动"。

## 6. 站点策略（数据不是代码，可热更、可灰度）

```yaml
site_key: shop.example.com
engine_preference: [http, headless]        # 先 HTTP，失败升浏览器
required_tier: A                            # 最少住宅
geo: { country: JP }
concurrency: { per_ip: 1, per_asn: 2, total: 8 }
rate: { per_ip_rpm: 12, jitter: lognormal }
rotation: { on_request_count: 40, on_error: 2, sticky_ttl: 30m }
ban_detector: rules/cf_turnstile.yaml
captcha: { provider: capsolver, budget_per_day: 200 }
notes: "详情页有 DataDome，登录态必须 F2 指纹 + 移动 IP"
```

同站可挂 A/B 两套策略跑同批任务，用封禁率决定晋升哪套。

---
# 03 · 多端接入与可整合性

> 一份核心，四种接入形态，一种契约。任何第三方软件接进来，改的应该只是"怎么调用"，不是"调用什么"。

## 1. 统一契约（内部 API 的唯一定义）

所有语言绑定、所有传输方式（REST/gRPC/FFI）都投影同一个 `JobSpec`：

```json
{
  "job_id": "01J8Z3Q7K9",
  "tenant": "acme-app",
  "namespace": "prod.cn",
  "site_key": "shop.example.com",
  "requests": [
    {
      "seq": 1,
      "url": "https://shop.example.com/item/123",
      "method": "GET",
      "headers": { "accept-language": "ja-JP,ja;q=0.9" },
      "tier": "auto",
      "wait": { "type": "selector", "value": ".price", "timeout_ms": 15000 },
      "capture": ["html", "xhr_json", "screenshot", "cookies"],
      "extract": [
        { "name": "price", "type": "css", "expr": ".price", "transform": ["trim", "number"] },
        { "name": "stock", "type": "jsonpath", "expr": "$.data.stock" },
        { "name": "title", "type": "regex", "expr": "<h1>(.+?)</h1>" }
      ],
      "validate": [ { "rule": "price>0", "on_fail": "retry" } ],
      "idempotency_key": "item:123:v1"
    }
  ],
  "policy": {
    "concurrency": 2,
    "max_attempts": 4,
    "budget": { "max_captcha": 1, "max_proxy_mb": 5 },
    "rotate_on": { "requests": 40, "errors": 2 },
    "callback": { "url": "https://acme.internal/hooks/ck", "events": ["done", "blocked"] }
  }
}
```

返回统一 `JobEvent` 流（SSE / WebSocket / MQ / callback 四选一）：

```json
{ "job_id":"01J8Z3Q7K9", "seq":1, "status":"done",
  "http": 200, "verdict":"ok",
  "identity": { "slot_id":"SLOT_x", "proxy":"203.0.113.7", "fp_id":"fp-chrome124-win-jp" },
  "data": { "price": 3980, "stock": 12, "title": "..." },
  "cost": { "proxy_bytes": 412301, "captcha_usd": 0.0, "ms": 1832 },
  "trace_id": "4bf92f3577b34da6" }
```

**关键设计**：`idempotency_key` + `verdict` + `cost` 是"能接进别人系统"的三件事——不重复写、能判断要不要重试、能算钱。

## 2. 五种接入形态

### 2.1 形态 A：嵌入式 SDK（进程内，零网络开销）

适用：Python/Node 后端已有自己的任务系统，只想要"一个防封的 fetch"。

一份 Rust 实现，四个编译目标：

```text
crates/ck-ffi
 ├─ feature "node"   → *.node      (napi-rs)
 ├─ feature "python" → *.pyd/*.so  (pyo3)
 ├─ feature "mobile" → *.so/*.xcframework (uniffi)
 └─ feature "cabi"   → *.dll/.so/.dylib (C ABI, P/Invoke & Electron)
```

```ts
// sdks/node —— 嵌入式用法（进程内，不经过网关）
import { Crawler } from '@ck/node';

const ck = await Crawler.create({
  storage: 'sqlite://./ck.db',
  namespace: 'acme-app',
  providers: [{ type: 'residential', endpoint: process.env.PROXY_URL }],
});

const res = await ck.fetch({
  url: 'https://shop.example.com/item/123',
  siteKey: 'shop.example.com',
  tier: 'auto',
  extract: [{ name: 'price', css: '.price' }],
});
console.log(res.data.price, res.identity.proxy);
```

```python
# sdks/python
import crawlerkit as ck

with ck.Client(namespace="acme-app", storage="postgresql://...") as c:
    r = c.fetch(url="https://shop.example.com/item/123",
                site_key="shop.example.com",
                tier="auto",
                extract=[{"name": "price", "css": ".price"}])
    print(r.data["price"], r.identity.proxy)
```

- 优点：最低延迟、共享连接池与代理池、Cookie 热缓存。
- 代价：需分发二进制；必须与宿主事件循环隔离（内部独立 runtime）。

### 2.2 形态 B：Sidecar（同机旁挂进程）

适用：宿主是老系统、多语言混布、不想动宿主构建链。

```text
宿主进程 ──HTTP(127.0.0.1:7788) / UnixSocket──▶ ck-gateway(sidecar) ──▶ 目标站
                                                      │
                                                      └─▶ 代理池 / 浏览器节点
```

- 生命周期由宿主管理（systemd / supervisor / Windows Service / K8s sidecar）。
- 优先 Unix domain socket（不占端口、无 TCP 开销）。
- `--grace 60s`：宿主先退出，sidecar 继续保住 Cookie 热态。

### 2.3 形态 C：独立网关服务（集群，多租户）

```text
 App/Web/后端 ──HTTPS──▶ API Gateway（鉴权/配额/租户）
                              │
                              ▼
                     ck-orchestrator（编排/去重/队列）
                              │ MQ
              ┌───────────────┼───────────────┐
              ▼               ▼               ▼
      ck-worker-http   ck-worker-browser  ck-worker-mobile
              └───────────────┴───────────────┘
                              ▼
                     代理网关 / 出口池
```

对外只暴露：`POST /v1/jobs`、`GET /v1/jobs/{id}/events`(SSE)、`POST /v1/jobs/{id}/cancel`、`GET /v1/sites/{site}/policy`、`POST /v1/identities:rotate`。

### 2.4 形态 D：原生桥（Android / iOS / 桌面）

```kotlin
// sdks/android
val ck = CkClient.Builder(context)
    .namespace("acme-app")
    .proxyProvider(CkProxyProvider.residential("PROXY_URL"))
    .build()

ck.fetch(FetchSpec(url = "https://api.example.com/v1/items", tier = "http")) { r ->
    Log.d("CK", "ip=" + r.identity.proxy + " price=" + r.data["price"])
}
```

| 平台 | 产物 | 关键点 |
|---|---|---|
| Android | `.so` (jniLibs/arm64-v8a,x86_64) + Kotlin 包装 | 浏览器用 Custom Tabs / GeckoView，别用默认 WebView（指纹难看） |
| iOS | `.xcframework`（uniffi → Swift） | WKWebView 的 UA 与 `WKWebsiteDataStore` 必须与 slot 绑定 |
| Windows/macOS | cdylib + C ABI | Electron/Tauri 走 napi 或 IPC |

移动端特殊点：
- 证书固定站点需 `network_security_config` 白名单（只对目标域放行自有 CA）。
- 电量/网络类型是风控信号 → 别在"充电 + WiFi"下跑满速，模拟真实曲线。
- 设备指纹（OAID/IDFA/AndroidID）由宿主提供，CK 只做绑定。

### 2.5 形态 E：前端接入（BFF 代理，永不直连）

```text
浏览器前端 ──▶ 自家 BFF / Edge Function ──▶ ck-gateway ──▶ 目标站
```

前端能做：签名/加密逻辑复用（把 extract 规则 wasm 化）、同源 Cookie 转发、SSE 展示。
**前端做不了 TLS 指纹伪装**，也不该暴露爬虫域名。前端接入的正确姿势 = 薄客户端 + 服务端执行。

## 3. 与第三方软件整合

### 3.1 整合方式矩阵

| 宿主类型 | 方式 | 说明 |
|---|---|---|
| Python（Django/Flask/FastAPI/Celery） | pip `crawlerkit` 或 Sidecar | Celery 里用同步 API |
| Node/TS（Express/Nest/Next） | npm `@ck/node` 或 Sidecar | Next 走 Route Handler 调网关 |
| Java/Spring | gRPC 或 HTTP | 老系统优先 HTTP，不引入新构建插件 |
| Go | HTTP + `ck-go` | 可只复用身份/判定逻辑 |
| C#/.NET | HTTP 或 C ABI (P/Invoke) | 桌面软件常走 C ABI |
| PHP | 仅 HTTP | 不引扩展 |
| 低代码（n8n/Dify/Coze/飞书） | HTTP 节点 + callback | 只需 `/v1/jobs` |
| 浏览器扩展 | 调网关 | 扩展只做 UI 与投递 |

### 3.2 整合四条铁律

1. **旁路化**：不改宿主业务表结构；CK 只输出事件与结果，落库由宿主决定（或 CK 写自己的库、宿主读视图）。
2. **接口稳定**：`/v1` + 语义化版本；只增不改；破坏性变更走 `/v2` 并行 6 个月。
3. **可降级**：CK 故障时宿主必须能退化为直连或关闭采集，不得阻断核心业务。提供 `healthz` + 熔断开关。
4. **可灰度**：站点策略、指纹档、引擎选择按租户/百分比灰度，由 `policy_version` 决定路由。

### 3.3 宿主侧最小接入代码

```python
import httpx
r = httpx.post("http://127.0.0.1:7788/v1/jobs", json=job,
               headers={"Authorization": "Bearer TOKEN"})
job_id = r.json()["job_id"]
# 结果走 callback：宿主暴露 POST /hooks/ck，验 HMAC 后入库
```

```ts
// SSE 消费（看板/调试）
const jobId = "01J8Z3Q7K9";
const es = new EventSource("http://127.0.0.1:7788/v1/jobs/" + jobId + "/events");
es.onmessage = (e) => { const ev = JSON.parse(e.data); if (ev.status === 'done') es.close(); };
```

```java
HttpRequest req = HttpRequest.newBuilder(URI.create(base + "/v1/jobs"))
    .header("Authorization", "Bearer " + token)
    .header("Content-Type", "application/json")
    .POST(HttpRequest.BodyPublishers.ofString(json)).build();
```

### 3.4 鉴权与租户

- API Key（`Authorization: Bearer`）+ HMAC（`X-CK-Sign = HMAC(body + ts)`）防重放。
- 租户隔离：配额、代理池分区、存储 schema、日志可见性。
- 回调签名：CK → 宿主同样带 HMAC，宿主**必须验签**（防伪造结果注入）。

## 4. 嵌入式集成的工程细节（血泪点）

| 问题 | 方案 |
|---|---|
| 宿主已有 tokio/asyncio 事件循环 | CK 内部独立 runtime + 线程池，提供同步/异步双 API，绝不复用宿主 loop |
| fork 型服务器（gunicorn preload） | 禁止 fork 前初始化，用 `post_fork` 钩子重建连接池 |
| 二进制体积 | 浏览器引擎做成可选 feature，纯 HTTP 用户只拿 ~8MB |
| 符号冲突 | 导出符号统一 `ck_` 前缀；C ABI 用 version-script 收敛 |
| 退出泄漏 | `Drop` 中 join 所有浏览器上下文，提供 `--shutdown-grace` |
| 日志污染宿主 | 独立 sink + 可注入宿主 logger 适配器 |
| 时区/编码 | 内部全 UTC + UTF-8，边界转换只在 SDK 层 |
| 灰度升级 | core 锁 minor，指纹表独立热更（数据包） |

---
# 04 路 鍙嶇埇瀵规姉涓庡紩鎿庡疄鐜?
> 鐩爣锛氭妸"鍗囩骇寮曟搸"浠庣巹瀛﹀彉鎴?*鑳藉姏鐭╅樀 + 鍒ゅ畾淇″彿 + 鑷姩鍗囬檷妗ｈ矾鐢?*銆?
## 1. 寮曟搸鑳藉姏鐭╅樀

| 鑳藉姏 | L0 HTTP | L1 鏃犲ご | L2 寮哄寲鍐呮牳 | L3 鐪熸満/浜戞墜鏈?|
|---|---|---|---|---|
| TLS/JA3/JA4 瀵归綈 | 寮?| 涓紙Chromium 鍥哄畾锛?| 寮?| 寮?|
| H2 SETTINGS/澶村簭 | 寮?| 涓?| 涓?| 涓?|
| JS 鎵ц锛圫PA/鍔犲瘑锛?| 寮?| 寮?| 寮?| 寮?|
| Canvas/WebGL 鎸囩汗 | 鍋氫笉鍒?| 涓紙JS 娉ㄥ叆锛?| 寮猴紙C++ 灞傦級 | 寮?|
| 瀛椾綋/闊抽鎸囩汗 | 鍋氫笉鍒?| 涓?| 寮?| 寮?|
| CF Turnstile | 宸?| 涓?| 寮?| 寮?|
| DataDome / PX | 宸?| 寮?| 涓?| 寮?|
| 鐧诲綍鎬佺淮鎸?| 涓?| 寮?| 寮?| 寮?|
| App 涓撳睘鎺ュ彛锛堢鍚?璁惧锛?| 涓紙鑷繁鍋氱鍚嶏級 | 宸?| 宸?| 寮?|
| 璧勬簮鎴愭湰 | 1x | 30x | 40x | 100x |
| 鍚炲悙 | 寮?| 涓?| 涓?| 寮?|

**璺敱鍘熷垯**锛氶粯璁?L0 璧疯烦锛屽懡涓寫鎴樻墠鍗囨。锛沗engine_preference` 鐢辩珯鐐圭瓥鐣ュ０鏄庯紝**鍗囨。鏈€澶氬彂鐢熶竴娆?*锛堥伩鍏嶆姈鍔級銆?
## 2. L0 鍗忚寮曟搸锛堝悆涓嬪ぇ閮ㄥ垎娴侀噺锛?
### 2.1 impersonate 琛細鎸囩汗涓嶆槸"璁剧疆"锛屾槸"涓€鑷存€у寘"

```rust
pub struct Impersonate {
    pub name: &'static str,            // "chrome124" | "chrome131" | "safari18" | "firefox133"
    pub ja3: &'static str,
    pub ja4: &'static str,
    pub h2_settings: H2Settings,       // INITIAL_WINDOW_SIZE / MAX_HEADER_LIST_SIZE / 甯у簭
    pub pseudo_header_order: [&'static str; 4],
    pub header_order: &'static [&'static str],
    pub ua: &'static str,
    pub ua_ch: UaCh,
    pub supported_curves: &'static [u16],
}

pub fn match_profile(ua: &str) -> &'static Impersonate {
    IMPERSONATE_TABLE.iter().find(|p| p.ua == ua)
        .expect("UA 涓?JA3 鎸囩汗闆嗕笉鍚屾簮")
}
```

瀹炵幇璺緞浜岄€変竴锛?
- **rquest**锛圧ust 鍘熺敓锛岀洿鎺?`impersonate(Impersonate::Chrome124)`锛夆€斺€旈閫夈€?- **curl_cffi via FFI**锛堟垚鐔熷害鏇撮珮锛屽涓€灞?C 渚濊禆锛夆€斺€攆allback feature銆?
### 2.2 Header 缁勮锛堥『搴忔湰韬槸鎸囩汗锛?
```rust
const CHROME_ORDER: &[&str] = &[
    "host","connection","sec-ch-ua","sec-ch-ua-mobile","sec-ch-ua-platform",
    "upgrade-insecure-requests","user-agent","accept","sec-fetch-site",
    "sec-fetch-mode","sec-fetch-user","sec-fetch-dest","referer",
    "accept-encoding","accept-language",
];
```

- SDK 鐢ㄦ埛涓嶈闅忔剰濉?header锛堜細鐮村潖椤哄簭锛夛紝鍙厑璁哥櫧鍚嶅崟閿悎骞躲€?- `accept-encoding` 蹇呴』涓庡疄闄呰В鍘嬭兘鍔涗竴鑷达紙澹版槑 br 灏卞繀椤昏兘瑙?br锛夈€?- `referer` 鐢卞鑸摼鎺ㄥ锛屼笉鏄父閲忋€?
### 2.3 Cookie 涓庣櫥褰曟€?
- CookieJar 鐢?`cookie_store`锛屾瘡 slot 涓€浠斤紝钀藉湴鍔犲瘑锛圓ES-GCM锛屽瘑閽ユ潵鑷?KMS锛夈€?- 鐧诲綍鍔ㄤ綔璧?L1/L2锛堟嬁鍒?`document.cookie` 涓?HttpOnly锛夛紝涔嬪悗**鍥炶惤 L0** 澶嶇敤 cookie 鎶撴暟鎹紙鐪侀挶锛夈€?- 浼氳瘽淇濇椿锛氫綆棰戝績璺宠姹傦紙棣栭〉/鐢ㄦ埛淇℃伅鎺ュ彛锛夛紝棰戠巼浣庝簬姝ｅ父鎶撳彇銆?

## 3. L1/L2 娴忚鍣ㄥ紩鎿?
### 3.1 鍚姩鍙傛暟鍩虹嚎锛圕hromium锛?
```text
--disable-blink-features=AutomationControlled
--no-first-run --no-default-browser-check
--host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE proxy-host"
--force-webrtc-ip-handling-policy=disable_non_proxied_udp
--disable-webrtc-encryption --enforce-webrtc-ip-permission-check
--lang=<geo-lang> --accept-lang=<geo-lang>
--window-size=<fp.window>
--user-data-dir=<per-slot-profile>
```

浠ｇ悊鐢?`--proxy-server=socks5://鈥 鎴?Playwright `proxy` 娉ㄥ叆锛?*蹇呴』 SOCKS5h 璇箟锛堣繙绔В鏋愶級**銆?
### 3.2 CDP 娉勬紡琛ヤ竵锛堜笉鍋氱瓑浜庤８濂旓級

| 娉勬紡鐐?| 鐜拌薄 | 琛ユ硶 |
|---|---|---|
| Runtime.enable | 椤甸潰鑳芥娴嬪埌 CDP 宸茶繛鎺?| 涓嶇敤 Runtime.enable锛屾敼鐢?addScriptToEvaluateOnNewDocument 鏃佽矾锛坧atchright 鎬濊矾锛?|
| navigator.webdriver | 涓?true | 鍚姩鍙傛暟 + 娉ㄥ叆 undefined |
| --enable-automation 鎻愮ず鏉?| 瀛樺湪 | 绉婚櫎璇ュ弬鏁?|
| 鎺у埗鍙?API 鏃跺簭 | 鍙鎺㈤拡鎺㈡祴 | 灞忚斀鎺㈤拡鐨勫搷搴斿樊寮?|
| Error.stack 鍚?CDP 甯?| 鍙鎺㈡祴 | 杩囨护鏍堝抚 |
| chrome.runtime 缂哄け | 鏃犳墿灞曚笂涓嬫枃鏃舵毚闇?| 娉ㄥ叆 mock锛堥厤鐪熷疄鎵╁睍 ID锛?|
| Permissions.query 涓嶄竴鑷?| 閫氱煡鏉冮檺杩斿洖鍊煎紓甯?| 鎸?profile 淇 |
| WebGL vendor/renderer | SwiftShader / Google Inc. | ANGLE + 鐪熷疄 GPU 鍙傛暟锛屾垨 Camoufox 鍐呮牳 |

> 寤鸿鐩存帴浠?**patchright** 涓?L1 搴曞骇锛岃嚜鐮斿彧琛ュ畠娌¤鐩栫殑椤广€?
### 3.3 涓€涓?Browser 鎸傚涓?Context锛堜笉鏄瘡 slot 涓€涓祻瑙堝櫒锛?
```text
Browser(1 杩涚▼)
 鈹溾攢 Context#slotA (proxy A, fp A, cookie A, storage A)
 鈹溾攢 Context#slotB (proxy B, ...)
 鈹斺攢 Context#slotC ...
```

- Chromium 姣?context 鈮?40鈥?0MB锛屼竴杩涚▼ 8鈥?6 涓笂涓嬫枃銆?- 姣?context 鐙珛 user-data-dir锛屽惁鍒?localStorage/IndexedDB 浼氫覆銆?- **绂佹 context 璺?slot 澶嶇敤**锛氬畞鍙噸寤猴紝涔熶笉鑳借鎸囩汗涓?cookie 涓层€?
### 3.4 浜虹被鍖栨搷浣滃師璇?
```ts
await human.goto(page, url);            // 甯?referer 閾?+ 闅忔満绛夊緟
await human.scroll(page, { passes: [0.3, 0.55, 0.8], jitter: 0.4 });
await human.moveTo(page, selector);      // 璐濆灏旇建杩?+ 寰姈鍔?await human.click(page, selector);       // 鎸変笅/鎶捣闂撮殧 60鈥?40ms
await human.type(page, selector, text);  // 姣忓瓧绗?40鈥?80ms锛屽伓鍙戝洖閫€
```

鍙傛暟鎸?`pace_profile` 鍒嗙粍锛堢櫧棰嗘闈?/ 鎵嬫満 4G / 娣卞浣庨锛夛紝涓?IP 鍜屾椂娈靛尮閰嶃€?

## 4. 鎸戞垬璇嗗埆涓庢眰瑙?
### 4.1 璇嗗埆鍣紙鍏堝垽鍚庤В锛屽埆涔辫姳閽憋級

```yaml
# rules/cf_turnstile.yaml
detect:
  any_of:
    - header: { name: cf-mitigated, equals: challenge }
    - status: [403, 503]
    - body_contains: ["Just a moment", "cf-chl", "_cf_chl_opt"]
    - selector: "#challenge-form, .cf-turnstile"
classify: cloudflare_turnstile
action:
  - upgrade_engine: hardened
  - solve: { provider: capsolver, type: turnstile, sitekey_from: "div.cf-turnstile@data-sitekey" }
  - retry: { max: 1, backoff: "30s..90s" }
```

瑕嗙洊锛欳loudflare锛圛UAM / Turnstile / Managed锛夈€丄kamai锛坃abck / bm-verify锛夈€丏ataDome锛坉atadome cookie + JS锛夈€丳erimeterX锛坃px3锛夈€丄WS WAF锛坈hallenge.js锛夈€侀樋閲?_____tmd_____銆佽吘璁粦鍧椼€佹瀬楠屻€侀《璞°€佺憺鏁帮紙鍔ㄦ€佹贩娣嗭紝蹇呴』娴忚鍣ㄦ墽琛岋級銆?
### 4.2 姹傝В鍣ㄦ娊璞?
```rust
#[async_trait]
pub trait CaptchaSolver {
    fn supports(&self, kind: CaptchaKind) -> bool;
    async fn solve(&self, task: CaptchaTask) -> Result<CaptchaSolution, SolverError>;
    fn cost_estimate(&self, kind: CaptchaKind) -> f32;
}
```

| Solver | 閫傜敤 | 澶囨敞 |
|---|---|---|
| BrowserSolver锛堝唴缃級 | Turnstile 闈炰氦浜掋€丄WS WAF銆佺憺鏁?| 鍦ㄧ湡瀹?L2 context 閲岀偣锛屾垚鏈増涓€娆℃覆鏌?|
| ExternalApiSolver | reCAPTCHA / hCaptcha / Turnstile | 鎵撶爜骞冲彴锛岄厤 `budget_per_day` |
| OcrSolver锛坉dddocr/鑷锛?| 绠€鍗曞浘褰㈢爜銆佺畻鏈爜 | 鑷湁绔欑偣浼樺厛锛屾垚鍔熺巼鈮?5% 鎵嶄笂绾?|
| ManualQueue | 楂樹环鍊肩枒闅?| 鎺ㄤ汉宸ワ紝缁撴灉鍥炲啓 slot |

**棰勭畻鎶ゆ爮**锛氭瘡绔欐瘡鏃?captcha 鑺辫垂涓婇檺 + 鍗曚换鍔′笂闄愶紝瓒呴檺鐩存帴 `escalate_failed`锛屼笉璁告棤闄愮儳閽便€?
### 4.3 鎸戞垬鎴愬姛鍚?
1. 淇濆瓨鏂?cookie锛坈f_clearance / datadome / _abck锛夊埌璇?slot銆?2. 鎵撶偣 `challenge_solved{site, kind, engine}`銆?3. **涓嶇珛鍗抽檷浠?*锛氫繚鎸佽寮曟搸鍐嶈窇 N 娆★紙鎸戞垬 cookie 涓?UA/IP/TLS 缁戝畾锛岄檷绾у嵆澶辨晥锛夈€?4. 鍚?slot 杩炵画瑙ｆ寫鎴?> 3 娆?鈫?璇?IP 宸茶鏍囪锛屾姤搴?slot銆?
## 5. App / 灏忕▼搴?/ 鎺ュ彛灞傦紙F3 璁惧鎸囩汗锛?
```text
瀵硅薄                鍋氭硶
鏅€?REST          L0 鐩磋繛 + 绛惧悕澶嶇幇
鍙傛暟绛惧悕 sign       JS 閫嗗悜 鈫?鏈湴澶嶇畻锛坵asm / JS 寮曟搸 sidecar锛?椋庢帶澶?X-Sign/X-S   杩樺師绠楁硶 鈫?鏈湴绛惧悕锛堣 05 绔?5 鑺傦級
璁惧鎸囩汗缁戝畾        鐪熸満/浜戞墜鏈?+ 璁惧鍙傛暟鍏嬮殕锛屼笌璐﹀彿涓€涓€缁戝畾
SSL Pinning        浠呰嚜鏈夋祴璇曡澶囨斁琛岃嚜鏈?CA锛涚敓浜у潥鎸佺湡鏈?```

鍘熷垯锛?*鑳藉鐜扮畻娉曞氨鍒笂璁惧**锛涜澶囨槸鏈€鍚庢墜娈碉紝鎴愭湰 100x銆?
## 6. 寮曟搸閫夋嫨鍐崇瓥鏍?
```text
start
 鈹溾攢 绔欑偣闇€瑕?JS? 鍚?鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈻?L0 HTTP
 鈹?     鈹斺攢 403/鎸戞垬? 鏄?鈹€鈻?L1
 鈹斺攢 鏄?鈹€鈻?鐧诲綍鎬?寮洪鎺?
          鈹溾攢 鍚?鈹€鈻?L1 鏃犲ご
          鈹斺攢 鏄?鈹€鈻?L1 澶辫触? 鈹€鈻?L2 寮哄寲
                     鈹斺攢 浠嶅け璐? 鈹€鈻?L3 鐪熸満 / 杞汉宸?```

姣忔鍗囨。鎵撶偣 ladder 鎸囨爣锛涘悓绔欒繛缁?N 娆″崌鍒?L2 浠嶅け璐?鈫?鑷姩闄嶉 + 鍛婅銆?
## 7. 鎸囩汗鍥炲綊闂ㄧ锛堜笂鐢熶骇鍓嶅繀璺戯級

1. **CreepJS**锛歵rust score銆乴ies 鏁伴噺涓嶅緱鍔ｄ簬鍩虹嚎銆?2. **BrowserLeaks**锛歐ebRTC 鏃犳湰鍦?IP 娉勬紡锛汣anvas/WebGL/Audio hash 涓?profile 涓€鑷淬€?3. **bot.sannysoft**锛氬叏缁匡紙涓嶅彲鎺ч」鐧昏鐧藉悕鍗曪級銆?4. **iphey / ipinfo**锛氬嚭鍙?IP 涓?`identity.proxy` 涓€鑷达紝鏃跺尯璇█涓?IP 褰掑睘涓€鑷淬€?5. **鑷缓 canary 绔欑偣**锛氶噰闆嗗叏閮ㄨ娴嬮潰锛屽仛**鎸囩汗婕傜Щ妫€娴?*锛堝悓 slot 涓ゆ璁块棶瑙傛祴闈㈠繀椤诲畬鍏ㄤ竴鑷达級銆?

---
# 05 · 数据管道：解析 · 去重 · 增量 · 存储 · 质量

> 爬虫的"专业"体现在后半段：拿到 HTML 只算 30%，抽得准、不重复、能增量、可回溯才是剩下的 70%。

## 1. 管道拓扑

```text
Fetch ──▶ Normalize ──▶ Extract ──▶ Validate ──▶ Dedup ──▶ Enrich ──▶ Sink
  │            │            │            │           │          │        │
  └─ raw 存档   └─ 编码/相对   └─ 规则/JS   └─ 规则引擎  └─ 指纹哈希 └─ 补全  └─ DB/MQ/文件
      (对象存储)      URL 绝对化      执行        schema 校验    simhash    归一化     + 事件
```

每一跳都是**插件**，通过 `Processor trait` 串起来，用户可插自定义：

```rust
#[async_trait]
pub trait Processor: Send + Sync {
    fn name(&self) -> &str;
    async fn process(&self, ctx: &mut PipeCtx) -> Result<Flow, PipeError>; // Continue | Drop | Retry
}
```

## 2. 提取层（三级解析，按成本从低到高）

| 级别 | 方式 | 适用 | 成本 |
|---|---|---|---|
| P0 静态 | CSS / XPath / 正则 / JSONPath | 服务端渲染、API JSON | 极低 |
| P1 结构化 | JSON-LD / microdata / OpenGraph / `__NEXT_DATA__` / `window.__INITIAL_STATE__` | 现代 SPA 常把数据直出 | 极低 |
| P2 动态 | 页面内 JS 表达式 / 拦截 XHR 返回 | 纯客户端渲染、加密接口 | 中 |

**技巧清单**（按命中率排序，先试便宜的）：

1. `__NEXT_DATA__` / `__NUXT__` / `__APOLLO_STATE__` —— 大量电商详情页数据在这里，不用渲染。
2. `application/ld+json` —— 商品、评分、价格的标准化出口。
3. XHR/GraphQL 响应拦截 —— 比解析 DOM 更稳，字段更全（`capture: xhr_json`）。
4. CSS 选择器 —— 兜底，最脆弱。
5. 视觉/OCR —— 只用于图片价格、canvas 渲染的极端场景。

**规则版本化**：每条提取规则带 `rule_version`，站点改版时只换规则不改代码；规则命中率下降自动告警（`extract_hit_rate < 0.9` 触发）。

## 3. 去重（三层次）

| 层 | 对象 | 方法 |
|---|---|---|
| URL 去重 | 待抓 URL | 规范化（去 `utm_*`、排序 query、去 fragment、统一大小写）→ **布隆过滤器前置 + Redis Set 精确** |
| 任务去重 | 投递的 Job | `idempotency_key`，Redis `SETNX + TTL`，或数据库唯一索引 |
| 内容去重 | 抓到的记录 | 主键哈希（业务 ID）+ 正文 **SimHash / MinHash** 近似去重 |

```text
URL 规范化的 12 条规则（必须全做，否则抓 3 倍重复）：
 1 去 utm_* / fbclid / gclid 等追踪参数
 2 query 键字典序排序
 3 path 末尾斜杠归一
 4 默认端口去除
 5 大小写：scheme/host 小写，path 保留
 6 fragment 去除（除非前端路由）
 7 百分号编码归一（%7E ↔ ~）
 8 重复斜杠折叠
 9 空参数删除（a=&a=1 差异）
10 分页参数识别（page/p/offset）单独建维度
11 国际化前缀归一（/en/ /zh-cn/）
12 伪静态后缀归一（.html vs /）
```

## 4. 增量策略（决定"每天跑一次"的成本）

| 策略 | 做法 | 适用 |
|---|---|---|
| 时间窗 | 只抓 `updated_at > last_run` 的列表页 | 有更新时间字段 |
| 列表 diff | 列表页抓 ID 集合，与上次集合做差 | 无更新时间的站点（主流做法） |
| ETag/Last-Modified | L0 带条件请求，304 直接跳过 | 静态页、API |
| 变更检测 | 详情页正文 SimHash 比对，未变不进管道 | 价格/库存类 |
| 优先级队列 | 新 ID 高优、老 ID 低频重查（按热度衰减） | 大规模站点 |

```text
调度器每日流程：
 1 抓列表页（L0，低成本）→ 提取 ID 集合
 2 与 Redis 集合做差 → 新 ID 队列（高优）
 3 老 ID 按热度抽样（5%~20%）进变更检测队列
 4 详情抓取 → SimHash 比对 → 有变化才落库 + 发变更事件
```

## 5. 接口签名 / 加密参数复现（前端 & App 场景的高频刚需）

很多站点的请求带 `sign` / `_signature` / `X-S` / `token`，做法三步：

1. **定位**：DevTools 里搜 `sign`、下 XHR 断点、看调用栈；App 用 Frida hook `OkHttp`/`NSURLSession` 直接看入参。
2. **还原**：把 JS 函数抽出来，用 `wasm` 或 Node sidecar 执行（沙箱化，禁网络禁 fs）；或用 `QuickJS` 内嵌执行。
3. **固化**：算法 + 密钥版本化，跟 `site_key` 绑定；算法变了触发告警而不是静默失败。

```rust
// 统一签名接口，用户可注册多种实现
pub trait Signer: Send + Sync {
    fn name(&self) -> &str;
    fn sign(&self, req: &mut SignRequest, ctx: &SignCtx) -> Result<(), SignError>;
}

pub enum SignerImpl {
    JsSandbox(QuickJsModule),   // 内嵌 JS 引擎执行逆向出的函数
    Native(fn(&SignRequest) -> String),
    Wasm(WasmModule),
    Remote(RemoteSignService),  // 高风险算法隔离到独立服务
}
```

> 安全边界：JS 沙箱必须禁 `require/fs/net/child_process`，设执行超时（≤50ms）与内存上限，防止逆向代码反噬宿主。

## 6. 存储分层

| 层 | 存储 | 内容 | 保留 |
|---|---|---|---|
| 原始层（Raw） | 对象存储（S3/MinIO）+ 压缩 | 完整 HTML / HAR / 截图，按 `date/site/id` 分区 | 7–30 天（可回溯重跑） |
| 结构化层 | Postgres（业务）/ ClickHouse（明细） | 抽取结果 + 请求元数据 | 长期 |
| 特征层 | Redis | URL 集合、布隆、会话、评分 | 热数据 |
| 事件层 | MQ | 变更事件、完成事件 | 按需 |

**Raw 层是重跑的唯一保障**：解析规则改了，不用重新抓站，直接离线 replay Raw → 新结构化数据。这一条能把"改规则=重新抓一遍"的成本砍掉 90%。

## 7. 数据质量

```text
校验维度      规则示例                        失败动作
必填          price 非空                     Retry(换引擎) → 告警
类型/范围     0 < price < 1e7                Drop + 上报
一致性        详情页 price == 列表页 price    标记 mismatch
完整性        字段覆盖率 < 90%               触发规则巡检
新鲜度        updated_at 距今 > 阈值         进重抓队列
```

质量看板必备指标：`extract_hit_rate{site,field}`、`validate_fail_rate`、`mismatch_rate`、`data_freshness_p95`。

## 8. 与宿主的数据契约

- CK **不直接写宿主的业务表**。默认两种模式：
  1. **Event 模式**（推荐）：CK 发 `record.created/record.updated` 事件，宿主消费入库。
  2. **Sink 模式**：CK 写入自己的 `ck_records` 表/视图，宿主只读。
- 字段映射用 YAML 声明（宿主字段 ← CK 字段 + 转换函数），改映射不改代码。
- 每条记录带 `source{site_key, url, fetched_at, slot_id, trace_id}` 便于溯源与合规审计。

---
# 06 · 可观测、成本、风控与运维

> 防封体系的运行质量，最终只体现在三张图上：**封禁率曲线、身份健康度、单位数据成本**。

## 1. 指标体系（按层）

```text
采集层
  ck_requests_total{site,engine,verdict,status}
  ck_ban_rate{site}                        = blocked / total
  ck_challenge_total{site,kind,solved}
  ck_latency_ms{site,engine}               (p50/p95/p99)
  ck_bytes_total{site,direction}

身份层
  ck_slot_active{tenant}                   当前活跃身份槽
  ck_slot_ban_count{site}                  单 slot 被封次数
  ck_ip_blocklisted_total{site}            进黑名单 IP 数
  ck_fingerprint_drift{slot}               指纹漂移计数（应为 0）
  ck_identity_reuse_ratio                  身份复用度（过低=成本高，过高=风险）

代理层
  ck_proxy_acquire_ms{p}
  ck_proxy_success_rate{provider,tier}
  ck_proxy_lease_seconds
  ck_proxy_cost_usd{provider}

任务层
  ck_job_queue_depth{queue}
  ck_job_duration_ms
  ck_job_retry_total{reason}
  ck_extract_hit_rate{site,field}
  ck_duplicate_ratio{site}
```

**Trace**：一次抓取一条 trace，span 结构 `job → request → identity.allocate → proxy.acquire → engine.fetch → challenge.solve → extract → sink`，全部带 `site_key/slot_id/trace_id`，可在 ClickHouse 按 trace 串起来复盘。

**日志**：结构化 JSON，默认不落 HTML 全文（进 Raw 层），但保留 `response_hash + 关键 selector 片段`，便于排障。

## 2. 关键 SLO 与告警

| 指标 | 目标 | 告警阈值 |
|---|---|---|
| 站点封禁率 | < 3% | > 8% 持续 15 分钟 |
| 挑战自动通过率 | > 85% | < 60% |
| 任务成功率（7 天） | > 97% | < 92% |
| p95 单请求延迟（L0） | < 1.5s | > 4s |
| 指纹漂移 | 0 | > 0 立即 P1 |
| 单条记录成本 | 按站点预算 | 超预算 120% |
| 队列积压 | < 10k | > 50k 或增长斜率异常 |

告警分级：P1（封禁率突增/指纹漂移/全站失败）→ 立即降频熔断；P2（成本/延迟）→ 值班处理；P3（单站点）→ 进入站点健康巡检。

## 3. 成本模型（必须能算给老板看）

```text
单条记录成本 = 代理成本 + 渲染成本 + 挑战成本 + 存储成本
  代理：按 GB（住宅 $3–15/GB；机房 $0.2–1/GB）→ 记录平均页面体积即可估
  渲染：容器 CPU·小时（无头 ≈ 0.1–0.3 核/并发上下文）
  挑战：按次（Turnstile $0.5–1.5/千次）
  存储：Raw 层是大头，必须设 TTL 与压缩（zstd，HTML 压比 8–12x）
```

**省钱的四个杠杆**（按效果排序）：

1. **L0 优先 + 挑战 cookie 复用**：把 80% 流量压在 HTTP 引擎上，成本差 30 倍。
2. **Raw 层 replay**：规则改动不重抓（前面说过，砍 90%）。
3. **增量 + 采样**：老数据只抽样重查，不做全量日更。
4. **代理分级**：只有登录态/强风控站用住宅，普通列表页用机房。

## 4. 风控与合规边界（工程视角，不是免责声明）

这里的"风控"指**保护自己和对方**，做进产品里：

- **对方保护**：全局并发闸门 + 站点日预算；不抓 `/admin`、`/payment`、个人隐私页；遵守 `robots` 可配置化（默认尊重，按站点策略可覆盖并记录决策原因）。
- **自己保护**：不把同一出口用于"采集"和"业务"；代理池与生产业务出口物理隔离；CK 的出口 IP 不进宿主业务白名单。
- **数据保护**：Cookie/账号凭据加密存储（KMS 托管密钥），日志脱敏（手机号/邮箱/身份证正则打码）；Raw 层访问审计。
- **审计**：每个站点的抓取频率、抓取范围、策略变更都留 `policy_audit` 记录，出问题能自证。

## 5. 运维 Runbook（真出事时按这个走）

| 症状 | 排查顺序 | 处置 |
|---|---|---|
| 全站封禁率突增 | ① 出口 IP 段是否被整段封 ② 指纹表是否刚热更 ③ 是否被别家共用同 IP | 回滚指纹/策略版本；切备用 Provider；熔断该 tier |
| 单站封禁率突增 | ① 站点是否改版/上新技术 ② 判定规则是否漏判 ③ 频率是否被调高 | 降 RPM 50%；升引擎档；更新 detector 规则 |
| 挑战通过率骤降 | ① 打码平台余额 ② sitekey 变更 ③ 引擎版本被识别 | 换 Solver；更新 sitekey 提取规则；升 L2 指纹 |
| 指纹漂移 > 0 | ① patch 集过期 ② 容器镜像变更 ③ 浏览器自动升级 | 锁版本；重建镜像；重跑 CreepJS 门禁 |
| 内存暴涨 | ① 浏览器 context 泄漏 ② Raw 缓存未清 ③ 队列堆积 | 限制 context 上限 + 定时重建；检查 `Drop` |
| 任务不消费 | ① 消费者心跳 ② Redis/Kafka 连接 ③ 死信堆积 | 重启 consumer；检查 DLQ；开启幂等重放 |

**三道闸**：`全局熔断`（封禁率 > 15% 暂停该站）、`租户熔断`（预算耗尽）、`Provider 熔断`（成功率 < 50% 摘除）。

## 6. 多租户与配额

```text
tenant
 ├─ quota: { jobs_per_day, proxy_gb_per_day, captcha_usd_per_day, concurrency }
 ├─ namespaces: [prod, staging]
 ├─ proxy_pool: 专用分区 or 共享池（共享池默认，分池按 tier 付费）
 ├─ site_policies: 可覆盖全局（有权限校验）
 └─ data: schema 隔离 / RLS 行级隔离
```

配额超限行为可配：`reject`（直接拒）/ `queue`（排队等次日额度）/ `degrade`（降 tier 继续）。

---
# 07 · 落地路线、目录骨架与验收

## 1. 分期路线（每期都有可交付物，不做"半年后见"）

### P0 · 骨架验证（2–3 周）

交付：
- `ck-core` 抽象（Engine / Identity / FetchSpec / Verdict）+ `ck-http`（rquest impersonate 4 档：chrome/safari/firefox/edge）。
- `ck-proxy`：StaticListProvider + 健康检查 + 评分 + 并发闸门。
- `ck-gateway` Sidecar 形态：`POST /v1/jobs` + callback。
- 站点策略 YAML + 封禁判定规则包 v1（CF/429/软封关键词）。
- 一个真实站点跑通：列表 → 详情 → 存储。

验收：单站 1 万请求，封禁率 < 5%，p95 < 1.5s。

### P1 · 防封闭环（3–4 周）

交付：
- `ck-browser`：Playwright + patchright patch 集；每 slot 独立 Context；DNS/WebRTC 防泄漏。
- 身份状态机（Active/Cooling/Quarantined/Retired）+ slot 池 + 粘性 Cookie。
- 挑战识别 + BrowserSolver；指纹回归 CI（CreepJS/BrowserLeaks/sannysoft）。
- 响应阶梯 ①–④ + 所有 ladder 指标。

验收：CF Turnstile 站点通过率 > 80%；指纹漂移 0；封禁率 < 3%。

### P2 · 多端接入（3 周）

交付：
- `ck-ffi`：napi-rs + pyo3 + cdylib 三绑定；`sdks/node`、`sdks/python` 发布。
- gRPC 接口 + Java/Go 客户端样例。
- 网关集群形态（orchestrator + worker + Redis Stream/Kafka）。
- 鉴权/HMAC/租户配额。

验收：三种宿主（Spring / FastAPI / Nest）各接入一个 demo，端到端跑通且互不干扰。

### P3 · 数据管道与治理（3 周）

交付：
- Processor 插件链、三级解析、URL 规范化、三层去重、增量 diff。
- Raw 层（MinIO）+ replay 工具；ClickHouse 明细表 + 看板。
- 提取规则版本化 + 命中率告警；成本核算报表。

验收：改一次解析规则，replay 10 万 Raw 页，成本接近 0；重复率 < 1%。

### P4 · App / 强化（持续）

- `sdks/android` / `sdks/ios`（uniffi）；F3 设备指纹接入。
- Camoufox 引擎实现（L2）；签名复现 sidecar（QuickJS）。
- 多租户控制台、策略灰度 A/B。

## 2. 目录骨架（可直接开工）

```text
crawler-kit/
├─ Cargo.toml                      # workspace
├─ crates/
│  ├─ ck-core/        src/{lib,spec,engine,identity,verdict,error}.rs
│  ├─ ck-http/        src/{lib,impersonate,header_profile,cookie}.rs
│  ├─ ck-browser/     src/{lib,launcher,patch,context,human,cdp}.rs
│  ├─ ck-proxy/       src/{lib,provider/{static,rotating,residential,selfhosted},score,gate,leak}.rs
│  ├─ ck-fingerprint/ src/{lib,profile,consistency,geo_match}.rs
│  ├─ ck-challenge/   src/{lib,detect,solver/{browser,external,ocr,manual},budget}.rs
│  ├─ ck-store/       src/{lib,sink/{pg,ch,file,mq},dedup,url_norm,extract,validate}.rs
│  └─ ck-ffi/         src/{lib,node.rs,python.rs,cabi.rs,uniffi.udl}
├─ apps/
│  ├─ ck-gateway/     src/{main,routes,ws,sse,auth,tenant}.rs
│  ├─ ck-worker/      src/{main,pool,engine_select,pipeline}.rs
│  └─ ck-console/     (TS) 任务/身份/代理/封禁率
├─ policies/          sites/*.yaml  rules/*.yaml  fingerprints/*.json
├─ sdks/{node,python,android,ios,web}
├─ deploy/{compose,k8s,helm,images}
├─ tests/{fingerprint,site-regression,load}
└─ docs/
```

## 3. 关键接口签名（先定死，后面所有实现围着它转）

```rust
// ck-core
pub struct SessionBroker;                  // 分配/回收/熔断身份槽
impl SessionBroker {
    pub async fn acquire(&self, site: &SitePolicy, tenant: TenantId) -> Result<IdentitySlot>;
    pub async fn report(&self, slot: &IdentitySlot, outcome: Outcome);  // 驱动状态机
    pub async fn release(&self, slot: IdentitySlot, reason: ReleaseReason);
}

pub struct Router;                          // 引擎路由（决策树）
impl Router {
    pub fn pick(&self, site: &SitePolicy, attempt: u8, caps: EngineCaps) -> EngineTier;
}

pub struct Pipeline;                        // 提取/校验/去重/落库
impl Pipeline {
    pub async fn run(&self, resp: Response, spec: &FetchSpec) -> Result<Vec<Record>>;
}
```

## 4. 验收清单（Definition of Done）

功能
- [ ] L0/L1/L2 三引擎可切换，路由自动升降档
- [ ] 五种接入形态各自有可运行 demo
- [ ] 身份槽四重隔离通过隔离测试（跨租户/跨站/跨 slot 零串扰）
- [ ] 代理四类 Provider 可插拔，含评分与熔断
- [ ] 挑战识别 ≥ 6 类反爬产品，求解 ≥ 4 种 Solver
- [ ] 三级解析 + 三层去重 + 增量 diff
- [ ] Raw 层 replay 可用

非功能
- [ ] 单节点 ≥ 200 并发 L0 请求 / ≥ 16 活跃浏览器上下文
- [ ] 指纹回归 CI 全绿，指纹漂移 0
- [ ] 全链路 trace 可查，关键指标看板齐备
- [ ] 成本报表可按租户/站点/日拆分
- [ ] 熔断三道闸生效，故障不影响宿主业务

## 5. 团队与工时估算（参考）

| 角色 | 人数 | 周期 |
|---|---|---|
| Rust 核心（core/http/proxy） | 1–2 | P0–P1 |
| Rust 浏览器/挑战 | 1 | P1–P2 |
| 控制面/网关（TS 或 Go） | 1 | P1–P3 |
| SDK 与接入 | 1 | P2 |
| 逆向/签名 | 0.5–1 | 按站点投入 |
| 测试与运维 | 1 | 全程 |

P0+P1（能打的版本）约 **6–8 周**；P0–P3（可交付给第三方软件整合）约 **3 个月**。

---
# 08 · 代码骨架（可直接开工）

> 目标：给出每个关键模块的**第一版可编译骨架**，把架构里的抽象落到实处。省略的是细节，不是结构。

## 1. 工作区 Cargo.toml

```toml
[workspace]
members = ["crates/*", "apps/ck-gateway", "apps/ck-worker"]
resolver = "2"

[workspace.dependencies]
tokio = { version = "1", features = ["full"] }
serde = { version = "1", features = ["derive"] }
serde_json = "1"
thiserror = "1"
tracing = "0.1"
async-trait = "0.1"
ulid = "1"
dashmap = "6"
governor = "0.6"          # 令牌桶限速
reqwest = { version = "0.12", default-features = false }
rustls = "0.23"
```

## 2. ck-core：契约与抽象

```rust
// crates/ck-core/src/spec.rs
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EngineTier { Auto, Http, Headless, Hardened, Manual }

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FetchSpec {
    pub url: String,
    #[serde(default = "default_method")]
    pub method: String,
    #[serde(default)]
    pub headers: std::collections::BTreeMap<String, String>,
    pub body: Option<String>,
    #[serde(default)]
    pub tier: EngineTier,
    #[serde(default)]
    pub wait: WaitPolicy,
    #[serde(default)]
    pub capture: CaptureFlags,
    #[serde(default)]
    pub extract: Vec<ExtractRule>,
    pub idempotency_key: Option<String>,
}

fn default_method() -> String { "GET".into() }

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WaitPolicy {
    #[default]
    None,
    Selector { value: String, timeout_ms: u64 },
    NetworkIdle { timeout_ms: u64 },
    Delay { ms: u64 },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CaptureFlags {
    #[serde(default)] pub html: bool,
    #[serde(default)] pub xhr_json: bool,
    #[serde(default)] pub screenshot: bool,
    #[serde(default)] pub cookies: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExtractRule {
    pub name: String,
    #[serde(flatten)]
    pub kind: ExtractKind,
    #[serde(default)] pub transform: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ExtractKind {
    Css { expr: String },
    Xpath { expr: String },
    Regex { expr: String },
    JsonPath { expr: String },
    Js { expr: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Verdict { Ok, Blocked, Challenge, RateLimited, Captcha, Error }
```

```rust
// crates/ck-core/src/engine.rs
use crate::spec::*;

#[derive(Debug, Clone, Default)]
pub struct EngineCaps {
    pub js: bool,
    pub render: bool,
    pub fingerprint_control: bool,
    pub device: bool,
}

#[async_trait::async_trait]
pub trait Engine: Send + Sync {
    fn name(&self) -> &'static str;
    fn caps(&self) -> EngineCaps;
    async fn fetch(&self, spec: &FetchSpec, slot: &IdentitySlot) -> Result<Response, FetchError>;
}

pub struct Response {
    pub status: u16,
    pub html: Option<String>,
    pub xhr: Vec<serde_json::Value>,
    pub cookies: Vec<(String, String)>,
    pub proxy_id: String,
    pub fp_id: String,
    pub latency_ms: u64,
    pub bytes: u64,
    pub verdict: Verdict,
}

#[derive(Debug, thiserror::Error)]
pub enum FetchError {
    #[error("proxy unavailable: {0}")] Proxy(String),
    #[error("tls error: {0}")] Tls(String),
    #[error("timeout after {0}ms")] Timeout(u64),
    #[error("engine error: {0}")] Engine(String),
    #[error("blocked: {0}")] Blocked(String),
}
```

## 3. ck-core：身份槽与四重隔离

```rust
// crates/ck-core/src/identity.rs
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IdentitySlot {
    pub id: String,              // ULID
    pub namespace: String,       // 租户/实例隔离域
    pub site_key: String,        // 站点隔离
    pub proxy: ProxyEndpoint,
    pub fingerprint: FingerprintProfile,
    pub cookie_jar_id: String,
    pub geo: Geo,
    pub state: SlotState,
    pub request_count: u32,
    pub error_count: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SlotState { Active, Cooling, Quarantined, Retired }

impl IdentitySlot {
    /// 换出口必须换指纹并丢 Cookie —— 这是四重隔离的硬约束
    pub fn rotate(&mut self, new_proxy: ProxyEndpoint, new_fp: FingerprintProfile) {
        self.proxy = new_proxy;
        self.fingerprint = new_fp;
        self.cookie_jar_id = format!("jar-{}", ulid::Ulid::new());
        self.request_count = 0;
        self.error_count = 0;
        self.state = SlotState::Active;
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProxyEndpoint {
    pub scheme: String, pub host: String, pub port: u16,
    pub country: String, pub asn: u32, pub is_datacenter: bool, pub risk: f32,
    pub tier: Tier,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub enum Tier { X = 0, C = 1, B = 2, A = 3, S = 4 }

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FingerprintProfile {
    pub fp_id: String, pub ua: String, pub ja3_profile: String,
    pub screen: (u32, u32), pub tz: String, pub lang: String,
    pub hw_concurrency: u8, pub canvas_seed: u64, pub webgl_vendor: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Geo { pub country: String, pub tz: String, pub lang: String }
```

```rust
// crates/ck-core/src/broker.rs —— 分配 / 回收 / 状态迁移
use crate::{identity::*, SitePolicy};
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::RwLock;

pub struct SessionBroker {
    // (namespace, site_key) -> 活跃槽
    slots: RwLock<HashMap<(String, String), Vec<IdentitySlot>>>,
    proxies: Arc<dyn crate::proxy::ProxyProvider>,
    fps: Arc<crate::fingerprint::FingerprintStore>,
}

impl SessionBroker {
    pub async fn acquire(&self, site: &SitePolicy, ns: &str) -> anyhow::Result<IdentitySlot> {
        // 1) 先找同 (ns, site) 里 Active 且未达轮换阈值的槽（粘性优先）
        // 2) 没有则 acquire proxy（tier >= site.required_tier）→ 取同 geo 指纹 → 建槽
        // 3) 槽数达到 site.concurrency.total 上限则排队（信号量）
        todo!("per-site slot pool with sticky reuse + tier floor")
    }

    pub async fn report(&self, slot_id: &str, verdict: Verdict) {
        // Blocked/RateLimited: error_count += 1，达阈值 → Cooling(指数退避)
        // Challenge 求解成功: error_count 归零，保持当前引擎
        // 连续 3 槽被同一 IP 段封 → 写 blocklist(ip, site) 并 Quarantine
        let _ = (slot_id, verdict);
    }
}
```

## 4. ck-proxy：Provider + 评分 + 闸门

```rust
// crates/ck-proxy/src/lib.rs
use ck_core::identity::{ProxyEndpoint, Tier};

#[async_trait::async_trait]
pub trait ProxyProvider: Send + Sync {
    fn name(&self) -> &str;
    async fn acquire(&self, q: ProxyQuery) -> anyhow::Result<ProxyLease>;
    async fn release(&self, lease: &ProxyLease, reason: ReleaseReason);
}

pub struct ProxyQuery {
    pub country: Option<String>,
    pub min_tier: Tier,
    pub deny_datacenter: bool,
    pub max_risk: f32,
    pub sticky_ttl: Option<std::time::Duration>,
    pub site_key: String,
    pub namespace: String,
}

pub struct ProxyLease { pub id: String, pub endpoint: ProxyEndpoint, pub expires_at: Option<i64> }
pub enum ReleaseReason { Ok, Banned, Timeout, Error }

// 评分：EWMA + 站点亲和
pub struct Scorer { alpha: f32, table: dashmap::DashMap<(String, String), f32> } // (ip, site) -> score

impl Scorer {
    pub fn update(&self, ip: &str, site: &str, success: bool) {
        let key = (ip.to_string(), site.to_string());
        let prev = *self.table.get(&key).unwrap_or(&0.5);
        let obs = if success { 1.0 } else { 0.0 };
        self.table.insert(key, self.alpha * prev + (1.0 - self.alpha) * obs);
    }
    pub fn pick(&self, candidates: &[ProxyEndpoint], site: &str) -> Option<ProxyEndpoint> {
        candidates.iter()
            .filter(|p| !self.is_blocked(&p.host, site))
            .max_by(|a, b| {
                let sa = *self.table.get(&(a.host.clone(), site.to_string())).unwrap_or(&0.5) - a.risk * 0.3;
                let sb = *self.table.get(&(b.host.clone(), site.to_string())).unwrap_or(&0.5) - b.risk * 0.3;
                sa.partial_cmp(&sb).unwrap()
            })
            .cloned()
    }
    fn is_blocked(&self, _ip: &str, _site: &str) -> bool { false }
}
```

```rust
// crates/ck-proxy/src/gate.rs —— 三级并发闸门（防封性价比最高的一层）
use governor::{Quota, RateLimiter, clock::DefaultClock, state::InMemoryState, state::NotKeyed};
use std::num::NonZeroU32;
use std::sync::Arc;

pub struct Gate {
    per_ip: dashmap::DashMap<String, Arc<RateLimiter<NotKeyed, InMemoryState, DefaultClock>>>,
    per_site: dashmap::DashMap<String, Arc<RateLimiter<NotKeyed, InMemoryState, DefaultClock>>>,
}

impl Gate {
    fn limiter(rpm: u32) -> Arc<RateLimiter<NotKeyed, InMemoryState, DefaultClock>> {
        let q = Quota::per_minute(NonZeroU32::new(rpm.max(1)).unwrap());
        Arc::new(RateLimiter::direct(q))
    }

    /// 阻塞直到允许发车（生产里用 try_until + 超时，避免占线程）
    pub async fn acquire(&self, ip: &str, site: &str, ip_rpm: u32, site_rpm: u32) {
        let l1 = self.per_ip.entry(ip.into()).or_insert_with(|| Self::limiter(ip_rpm)).clone();
        let l2 = self.per_site.entry(site.into()).or_insert_with(|| Self::limiter(site_rpm)).clone();
        l1.until_ready().await;
        l2.until_ready().await;
    }
}
```

## 5. ck-http：L0 引擎（impersonate）

```rust
// crates/ck-http/src/lib.rs （rquest 示例，curl_cffi 可替换）
use ck_core::{engine::*, identity::IdentitySlot, spec::*};

pub struct HttpEngine { client_cache: dashmap::DashMap<String, reqwest::Client> }

#[async_trait::async_trait]
impl Engine for HttpEngine {
    fn name(&self) -> &'static str { "http" }
    fn caps(&self) -> EngineCaps { EngineCaps { js: false, render: false, fingerprint_control: true, device: false } }

    async fn fetch(&self, spec: &FetchSpec, slot: &IdentitySlot) -> Result<Response, FetchError> {
        let start = std::time::Instant::now();
        // 1) 按 slot.fingerprint.ja3_profile 取已缓存的 impersonate client
        // 2) 注入代理（SOCKS5h，远端 DNS）、CookieJar、HeaderProfile（顺序固定）
        // 3) 发送；解析前先用 verdict 判定器过一遍（状态码 + 关键词 + 挑战特征）
        // 4) 返回 Response；bytes 用 content-length 或实际读入长度
        let _ = start;
        todo!()
    }
}
```

## 6. 判定器（规则驱动，不硬编码）

```rust
// crates/ck-challenge/src/detect.rs
use ck_core::spec::Verdict;

#[derive(serde::Deserialize)]
pub struct DetectRule {
    pub name: String,
    pub any_of: Vec<Condition>,
    pub classify: String,
}

#[derive(serde::Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Condition {
    Status { in_: Vec<u16> },
    Header { name: String, equals: Option<String>, contains: Option<String> },
    BodyContains { any: Vec<String> },
    Selector { any: Vec<String> },
}

pub fn judge(rules: &[DetectRule], status: u16, headers: &[(String, String)], body: &str) -> Verdict {
    for r in rules {
        let hit = r.any_of.iter().any(|c| match c {
            Condition::Status { in_ } => in_.contains(&status),
            Condition::Header { name, equals, contains } => headers.iter().any(|(k, v)| {
                k.eq_ignore_ascii_case(name)
                    && equals.as_ref().map_or(true, |e| e == v)
                    && contains.as_ref().map_or(true, |c| v.contains(c))
            }),
            Condition::BodyContains { any } => any.iter().any(|k| body.contains(k)),
            Condition::Selector { .. } => false, // 浏览器引擎里做选择器判定
        });
        if hit { return Verdict::Challenge; }
    }
    if status == 429 { return Verdict::RateLimited; }
    if status == 403 { return Verdict::Blocked; }
    Verdict::Ok
}
```

## 7. 网关：最小可用 REST（Fastify 版示意）

```ts
// apps/ck-gateway/src/server.ts
import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { verifyHmac } from './auth';

const app = Fastify({ logger: true });

app.post('/v1/jobs', async (req, reply) => {
  if (!verifyHmac(req)) return reply.code(401).send({ error: 'bad_signature' });
  const body = req.body as any;
  const jobId = randomUUID();
  // 入队（Redis Stream / Kafka），worker 消费
  await app.queue.enqueue(jobId, body);
  return { job_id: jobId, accepted: true, events: `/v1/jobs/${jobId}/events` };
});

app.get('/v1/jobs/:id/events', async (req, reply) => {
  reply.raw.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  const unsub = app.bus.subscribe(req.params.id, (ev) => {
    reply.raw.write(`data: ${JSON.stringify(ev)}\n\n`);
    if (ev.status === 'done' || ev.status === 'blocked') { unsub(); reply.raw.end(); }
  });
});

app.get('/healthz', async () => ({ ok: true }));
await app.listen({ host: '127.0.0.1', port: 7788 });
```

## 8. Python SDK（嵌入式，pyo3 投影）

```python
# sdks/python/crawlerkit/__init__.py
from dataclasses import dataclass, field
from typing import Any
from ._native import Client as _Native   # pyo3 暴露

@dataclass
class FetchResult:
    status: int
    data: dict[str, Any]
    identity: dict[str, str]
    verdict: str
    trace_id: str

class Client:
    def __init__(self, namespace: str, storage: str, providers: list[dict] | None = None):
        self._c = _Native(namespace=namespace, storage=storage, providers=providers or [])

    def __enter__(self): return self
    def __exit__(self, *exc): self._c.shutdown()

    def fetch(self, url: str, *, site_key: str | None = None, tier: str = "auto",
              extract: list[dict] | None = None, headers: dict[str, str] | None = None) -> FetchResult:
        raw = self._c.fetch(url=url, site_key=site_key or url.split("/")[2],
                            tier=tier, extract=extract or [], headers=headers or {})
        return FetchResult(**raw)
```

## 9. 站点策略示例（policies/sites/shop.example.com.yaml）

```yaml
site_key: shop.example.com
version: 3
engine_preference: [http, headless, hardened]
required_tier: A
geo: { country: JP, lang: "ja-JP", tz: "Asia/Tokyo" }
concurrency: { per_ip: 1, per_asn: 2, total: 8 }
rate: { per_ip_rpm: 12, site_rpm: 120, jitter: lognormal }
rotation: { on_request_count: 40, on_error: 2, sticky_ttl: 30m }
extractors:
  - name: price   { type: jsonpath, expr: "$.data.price" }
  - name: stock   { type: css,      expr: ".stock-num" }
detect: rules/cf_turnstile.yaml
captcha: { provider: capsolver, budget_usd_per_day: 5 }
callbacks: { url: "https://acme.internal/hooks/ck", events: [done, blocked] }
```

## 10. 本地起一套（docker-compose）

```yaml
services:
  gateway:
    image: ck/gateway:dev
    ports: ["7788:7788"]
    environment:
      CK_REDIS_URL: redis://redis:6379
      CK_PG_URL: postgres://ck:ck@pg:5432/ck
  worker-http:
    image: ck/worker:dev
    command: ["ck-worker", "--engines", "http"]
    environment: { CK_REDIS_URL: redis://redis:6379 }
  worker-browser:
    image: ck/worker-browser:dev
    command: ["ck-worker", "--engines", "headless,hardened"]
    shm_size: "1gb"
    environment: { CK_REDIS_URL: redis://redis:6379 }
  pg:    { image: postgres:16, environment: { POSTGRES_PASSWORD: ck } }
  redis: { image: redis:7 }
  ch:    { image: clickhouse/clickhouse-server:24 }
```

## 11. 起步第一个可跑的最小子集（建议按这个顺序敲）

1. `ck-core` 的 `FetchSpec/Response/Engine trait` —— 一天。
2. `ck-http` 用 reqwest + 手工 HeaderProfile 跑通一个普通站点 —— 一天。
3. `ck-proxy` StaticListProvider + Gate —— 一天。
4. `ck-core::broker` 的粘性复用 + Cooling 状态机 —— 两天。
5. gateway `POST /v1/jobs` + callback —— 一天。
6. 判定器规则包 + ladder ①② —— 一天。

一周内能有一个"能防封地跑起来"的最小系统，之后按 07 章的分期往上加。

---
# 09 · 云上扩容与多客户端（采集量放大方案）

> 结论先说：**能。但瓶颈不在服务器，在"出口 IP 池规模 × 目标站频率红线 × 代理带宽费"这三件事上。**
> 加机器很容易，加错了只是把"被封"加速 10 倍。

## 1. 先算清楚：采集量的五个天花板（按约束强度排序）

```text
① 出口 IP 池规模      ← 最硬的天花板，决定"能打多少不同身份"
② 目标站频率红线      ← 每站每 IP 每天能发多少请求（普通站 800–1500，强风控 200–500）
③ 代理带宽成本        ← 决定"每页多少钱"，比算力贵一个数量级
④ 渲染算力（只影响 L1/L2） ← 可线性加机器解决
⑤ 调度/去重/存储      ← 工程问题，加组件解决
```

**核心恒等式**（立项必背）：

```text
可持续日请求量 ≈ 出口IP数 × 单IP单站日安全请求数 × 站点数
                  （去掉热点站点重复计算）

例：300 个可用 IP × 1200 req/天/IP = 36 万 req/天/站
    要 300 万/天单站 → 需要 ~2500 个 IP，或者降频 + 换多站分散
```

很多人以为"上 20 台 8 核机器就能日抓千万"，实际是：**没有 IP，20 台机器就是 20 个送死的 IP。**

## 2. 单节点吞吐基准（实测口径）

| 节点类型 | 配置 | 并发模型 | 实测吞吐 | 日产能（按 40% 利用率） |
|---|---|---|---|---|
| HTTP Worker（L0） | 4C8G | 200 in-flight，连接池按代理分片 | 60–120 req/s | 200–400 万 req |
| HTTP Worker 大规格 | 8C16G | 400 in-flight | 150–250 req/s | 500–850 万 req |
| Browser Worker（L1） | 8C16G + shm 1g | 8–16 Context | 3–6 page/s | 26–50 万页 |
| Browser 强化（L2） | 16C32G | 8 Context（Camoufox 更重） | 1.5–3 page/s | 13–26 万页 |
| Proxy Gateway | 2C4G | gost/3proxy 转发 | 3000–8000 并发连接 | — |
| Orchestrator | 4C8G | — | 10k 任务/s 入队 | — |

> 说明：40% 利用率不是浪费，是**留给站点限速与突发的余量**。跑满 100% 必然触发封禁。

## 3. 三档扩容路线（按预算走，别一步到位）

### 档位一：单机 / 小集群（日 10 万–100 万请求）—— 现在就够用

```text
1 × 4C8G    : gateway + orchestrator + worker-http（同机 docker compose）
1 × 8C16G   : worker-browser（仅在需要渲染时启用）
1 × 2C4G    : proxy-gateway（gost，多出口 NAT）
+ 托管 Redis / Postgres（或同机，视预算）
+ 代理：50–200 个（自建云主机 NAT 池 + 少量住宅按需）
```

适用：单一业务、单站点或少量站点、团队 1–2 人维护。

### 档位二：标准集群（日 100 万–3000 万请求）—— 推荐落点

```text
K8s（3 master + N worker）
├─ ck-gateway      ×2   (HPA: CPU 60%)
├─ ck-orchestrator ×2   (leader election，避免重复调度)
├─ ck-worker-http  ×3–10 (HPA: Redis Stream lag > 5k 扩容)
├─ ck-worker-browser ×2–8 (HPA: 队列 lag + 节点 GPU/内存)
├─ proxy-gateway   ×2/地域 (DaemonSet 或独立 NodePool)
├─ Redis（Stream + 去重 + 槽注册，哨兵/集群）
├─ Postgres（任务/租户/策略，主从）
├─ ClickHouse（请求明细 + 封禁率）
└─ MinIO/S3（Raw 层，生命周期 7–30 天）
```

关键配置：
- **worker 按 `site_key` 一致性哈希分片**：同一站点的请求落到固定 worker 组，减少跨节点锁竞争，也让"站点限速器"可以本地化。
- **限速器状态集中**：每站每 IP 的 token bucket 放 Redis（Lua 原子），worker 本地只做二级缓存（精度 ±5% 可接受）。
- **HPA 指标**：不用 CPU，用 `redis_stream_lag` 和 `job_pending_count`，CPU 型 HPA 对 IO 密集 worker 基本无效。

### 档位三：多区域 / 多出口类型（日 3000 万+ 或强风控站点）

```text
按 geo 分 Region：
  ap-northeast（日本）  ← 打日站，住宅池本地化，延迟 < 150ms
  ap-southeast（新加坡）← 打东南亚
  eu-west（法兰克福）   ← 打欧洲
  us-east
每个 Region 独立：worker 池 + proxy-gateway + 本地 Redis（跨区只同步策略与结果）
出口类型矩阵：
  机房 IP（云厂商弹性 IP / NAT 池）→ 列表页、发现、API 批量
  住宅/移动（商业池）→ 详情页、登录态、强风控
  自建移动（4G 模组/云手机）→ 最高价值目标
```

**跨区注意**：不要用"中心调度 + 跨洋执行"，任务应该在国内/目标区本地调度；跨区只传结果与策略，否则 RTT 会把并发吃光。

## 4. 采集量放大的正确顺序（顺序错了就是烧钱）

```text
第 1 步  先把 L0 命中率提上去（现在往往 30%，能提到 70%）
          → 同样请求量，成本直接降 60%，等于"免费扩容 2 倍"
第 2 步  上增量（列表 diff + 变更检测）
          → 日更全量变"只抓变化"，量降 80%，等效扩容 5 倍
第 3 步  加出口 IP（自建 NAT 池，最便宜的一档）
          → 这是唯一能真正提高"可持续请求量"的手段
第 4 步  加 worker 节点（水平扩容）
          → 只在 1–3 步做满后才加，否则加了也是排队
第 5 步  上多区域 / 多出口类型
第 6 步  上 L2/L3（真机、强化内核）—— 只给 5% 的高价值目标
```

## 5. 代理出口：自建 NAT 池 vs 商业池（怎么组合最省钱）

| 方式 | 单价 | IP 质量 | 适合 | 注意 |
|---|---|---|---|---|
| 云主机弹性 IP + NAT 池 | ~$2–5/IP/月 | 机房，易被识别 | 列表页、探测、API | 每台机器可绑 5–20 个 EIP 做 NAT，成本极低 |
| 静态机房代理（采购） | $0.5–1.5/IP/月 | 机房，干净度看供应商 | 大批量普通站 | 必须查 ASN 黑名单与历史滥用 |
| 轮换住宅网关 | $3–8/GB | 高 | 详情页、登录态 | 按流量计费，必须阻断图片/字体/媒体 |
| 粘性住宅 | $5–15/GB 或按 IP | 最高 | 强风控、账号操作 | 严格限速，一 IP 一账号 |
| 自建 4G/5G 模组池 | 硬件 $50–200/口 + 流量 | 移动原生，最强 | 最硬的目标（银行/票务/社交） | 维护成本高，适合高价值低频 |

**黄金配比**（经验值，能省 70% 成本）：

```text
80% 请求  → 机房池（自建 NAT），承载列表页/发现/API
15% 请求  → 轮换住宅
 5% 请求  → 粘性住宅 / 移动
前提：浏览器引擎必须 Block 掉 image/font/media/stylesheet 以外的一切，
      否则住宅流量成本会翻 5–10 倍
```

实测：一个电商详情页，全资源 2.5MB → 只留 HTML+JSON+XHR 约 180–450KB，**降 85%**。

## 6. 多客户端怎么接（三种拓扑，按隔离强度选）

### 6.1 共享池（最省，风险最高）

```text
客户端A ─┐
客户端B ─┼─▶ 中心网关 ─▶ 同一代理池 / 同一身份槽池
客户端C ─┘
```

- 优点：IP 利用率最高（不同客户端的空闲 IP 互补），成本最低。
- 缺点：**跨客户端关联风险**——A 的失败 IP 会被 B 继承；一台客户端的异常会污染整池。
- 必须做：按 `tenant` 记录 IP 使用历史，一个 IP 在 24h 内不跨租户打同一站。

### 6.2 分区池（推荐）

```text
客户端A ─▶ 池分区 P1（自建 NAT 100 IP + 住宅 20）
客户端B ─▶ 池分区 P2（自建 NAT 80 IP + 住宅 15）
共享：仅"发现/探测"用低价值池
```

- 每个租户有独立 `ProxyPoolPartition`，槽池也按租户隔离（对应 02 章的 namespace 隔离）。
- 站点策略可继承全局再覆盖，避免每个客户端重复配置。
- 成本可控：IP 按租户配额发放，超配额进入排队。

### 6.3 独占池（大客户 / 高敏感）

一个租户独占 IP 段与 worker 节点（K8s Node Affinity + 独立 namespace），计价按节点算。
适合：客户要求"我的流量不与任何人混"、或客户自己有代理要接进来（`SelfHostedProvider` 指向客户网关）。

### 6.4 客户端侧要不要参与采集？

| 形态 | 是否用客户端 IP | 评价 |
|---|---|---|
| App/桌面客户端本地抓 | 是 | **不建议**：用户 IP 不可控、会连累用户、指纹不可统一、被封无法换。除非是"用户自己看自己的数据"这类场景 |
| 客户端只投递任务 | 否 | 推荐：客户端做 UI + 投递，采集全在云端 |
| 客户端做 P2P 采集（众包） | 是 | 极高风险，IP 归属混乱、法律与信誉问题大，不建议做进商业产品 |

**结论**：多客户端 = 多租户调度，采集执行集中在云端。客户端数量增加，扩的是**配额与池分区**，不是执行节点。

## 7. 具体配置模板（K8s）

```yaml
# worker-http 的 HPA：按队列积压扩容，不用 CPU
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata: { name: ck-worker-http }
spec:
  scaleTargetRef: { apiVersion: apps/v1, kind: Deployment, name: ck-worker-http }
  minReplicas: 3
  maxReplicas: 30
  metrics:
    - type: External
      external:
        metric: { name: redis_stream_lag, selector: { matchLabels: { stream: ck.jobs.http } } }
        target: { type: AverageValue, averageValue: "5000" }
  behavior:
    scaleUp:   { stabilizationWindowSeconds: 30,  policies: [{ type: Pods, value: 4, periodSeconds: 60 }] }
    scaleDown: { stabilizationWindowSeconds: 300, policies: [{ type: Pods, value: 2, periodSeconds: 120 }] }
```

```yaml
# browser worker 必须给足 /dev/shm，否则 Chromium 崩
spec:
  template:
    spec:
      containers:
        - name: worker
          image: ck/worker-browser:1.0
          resources: { requests: { cpu: "4", memory: 12Gi }, limits: { cpu: "8", memory: 16Gi } }
          volumeMounts: [{ name: dshm, mountPath: /dev/shm }]
      volumes: [{ name: dshm, emptyDir: { medium: Memory, sizeLimit: 2Gi } }]
      nodeSelector: { pool: browser }
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: kubernetes.io/hostname
          whenUnsatisfiable: ScheduleAnyway
          labelSelector: { matchLabels: { app: ck-worker-browser } }
```

```yaml
# 出口网关：每台机器绑多个 EIP，容器化 NAT
# (k8s 里用 hostNetwork + 外部 EIP 绑定，或独立 VM 跑 gost)
services:
  gost:
    image: ginuerzh/gost:latest
    network_mode: host
    command: >
      -L=socks5://:1080?whitelist=10.0.0.0/8
      -F=socks5://EGRESS_IP_1:PORT
      -F=socks5://EGRESS_IP_2:PORT
```

## 8. 容量规划表（照着填）

| 目标 | 日请求量 | HTTP 节点 | 浏览器节点 | 出口 IP | 代理带宽/日 | 估算月成本* |
|---|---|---|---|---|---|---|
| 小 | 50 万 | 1×4C8G | 1×8C16G（按需） | 30–60 | 60–120 GB | $150–400 |
| 中 | 500 万 | 2–3×4C8G | 2×8C16G | 200–400 | 0.6–1.2 TB | $800–2000 |
| 大 | 3000 万 | 8–12×8C16G | 6×8C16G | 1000–2000 | 4–8 TB | $4000–9000 |
| 超大 | 1 亿+ | 30+ 节点 / 多区 | 20+ | 5000+ | 15–30 TB | $20000+ |

*成本口径：云主机 + 自建 NAT 为主，住宅只占 5–15% 流量；不含打码与人力。
**住宅代理占比越高，成本越接近线性爆炸**——这就是为什么第 4 节的顺序不能反。

## 9. 扩容时必须同步做的事（否则越扩越封）

1. **站点级总闸门**：每站设 `site_rpm_cap`，与节点数无关。节点扩容不提高单站上限，只提高多站并行度。
2. **IP 与站点绑定表**：`(ip, site) → 最后使用时间 / 封禁状态`，扩容后新节点必须查这张表才能发车（否则新节点拿老 IP 重复打）。
3. **槽注册中心**：所有活跃 IdentitySlot 存在 Redis/Postgres，带 `owner_worker + lease_ttl`。节点崩溃时 lease 过期自动回收，避免"幽灵槽"同时被两个节点使用（同一个 Cookie 两地并发 = 直接触发风控）。
4. **去重前置到网关**：扩容后 worker 变多，重复投递概率上升，去重必须在入队前做（`idempotency_key` + Redis SETNX）。
5. **Raw 层限流**：抓得越多写得越多，Raw 层是最容易被打爆的（磁盘/对象存储费用）。必须设 `per_site_raw_ttl` 与压缩（zstd）。
6. **指标基数控制**：`site_key` 是有限集合，别把 URL 当 label（Prometheus 会爆）。

## 10. 弹性与错峰（免费的 30% 产能）

- **错峰**：不同站点的高峰不同，把批次按站点权重排到不同时间窗；夜间低峰给全量抓取加量。
- **抢占式实例**：浏览器 worker 用 Spot/抢占式（可中断，任务可重投），成本降 60–70%；HTTP worker 用按量或包年。
- **闲时预热**：凌晨跑"发现 + 增量 diff"，白天只跑详情抓取。
- **按站分时**：强风控站只在目标站低峰期（当地 02:00–06:00）跑。
- **突发池**：预留 20% 空闲节点，封禁突增时立刻接管（比临时开机器快）。

## 11. 一句话回答"现在能不能加量"

**能，而且现在就该加，但加的顺序是：先提 L0 命中率 → 上增量 → 加出口 IP → 再加机器。**
只加机器不加 IP，等于给同一批 IP 加压，封禁率会随节点数线性上升；加了 IP 不控频，等于把新 IP 快速烧掉。

经验曲线：**在正确顺序下，日采集量从 10 万提到 1000 万，单位成本可以基本持平甚至下降**；顺序错了，成本会涨 5–10 倍而量涨不到 2 倍。

---

