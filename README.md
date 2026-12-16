# yinzengma

本仓库包含两个相互配合的 TypeScript（Node 22.6+ 原生运行）项目，同级目录结构保留了 `../captcha-kit` 相对路径引用（供 `crawler-kit` 的 Docker Compose 与部署测试直接复用）：

## 目录结构

- [`captcha-kit/`](./captcha-kit/README.md) — 通用人机验证核对模块（一核三端：桌面 / Web / App，零运行时依赖核心，含纯算法图像解码/滑块/旋转/点选、本地 ONNX 模型推理及 AI Provider 降级链）
- [`crawler-kit/`](./crawler-kit/README.md) — CrawlerKit（CK）多端防封采集中间件（零第三方运行时依赖，含身份槽隔离、代理池、CDP 桥、TLS 侧车、SQLite 持久化与 `captcha-kit` 集成）

## 快速开始

### 1. captcha-kit

```bash
cd captcha-kit
pnpm install                  # 安装 esbuild 及可选 onnxruntime-node@1.19.2
pnpm build                    # 构建 dist/（core / server / web / app）
node scripts/doctor.mjs       # 部署前自检
node hosts/desktop/main.ts --port 8080
```

### 2. crawler-kit

```bash
cd crawler-kit
npm run doctor                # 自检
npm test                      # 运行测试套件
npm run serve                 # 启动网关 http://127.0.0.1:7788
```

### 3. Docker Compose 联合部署

```bash
cd crawler-kit
docker compose up -d --build
```
