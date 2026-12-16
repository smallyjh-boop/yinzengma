# captcha-kit 后台服务镜像
#
# 两段式：构建段装全依赖并跑自检；运行段只带产物 + 推理后端。
# 关键约束（踩过）：
#   onnxruntime-node 必须精确锁 1.19.2 —— 1.31.x 的 win32 预编译在本机加载即崩（0xC0000005）
#   模型必须用 text_beta.onnx + charset_beta.json —— charset_old.json 是坏数据，
#   单独用它会让文字码 100% 输出乱码
#   构建期跑 scripts/doctor.mjs，自检不过直接让镜像构建失败，不让坏镜像上线

# ── 构建段 ────────────────────────────────────────────────────────────────
FROM node:22-bookworm-slim AS build
WORKDIR /src

# 先只拷清单，利用层缓存
COPY package.json ./
COPY build.mts ./
COPY tsconfig.json* ./

# 精确安装推理后端（与 package.json 的 optionalDependencies 一致，此处显式指定版本）
RUN npm install --no-audit --no-fund --omit=dev \
      onnxruntime-node@1.19.2 onnxruntime-common@1.19.2 \
 && npm install --no-audit --no-fund --omit=dev esbuild@0.24.2

COPY core ./core
COPY hosts ./hosts
COPY models ./models
COPY scripts ./scripts
COPY tests ./tests

# 构建后台服务 bundle（会把 beta 模型与字符集一起复制进 dist/server/models）
RUN node build.mts --target=server

# 门禁：后端自检不过就让构建失败
#   dist 已是最新，doctor 会检查 dist 是否与源码同步
RUN node scripts/doctor.mjs

# ── 运行段 ────────────────────────────────────────────────────────────────
FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    PORT=8080

# 产物与模型
COPY --from=build /src/dist/server/server.js ./server.js
COPY --from=build /src/dist/server/models ./models

# 精确锁定推理后端版本，并验证装完能加载（装坏就别发布）
COPY --from=build /src/dist/server/package.json ./package.json
RUN npm install --no-audit --no-fund --omit=dev \
 && node -e "require('onnxruntime-node'); console.log('onnxruntime ok')"

# 自检脚本随镜像发布，便于线上复检：docker exec <c> node scripts/doctor.mjs
# doctor.mjs 用相对路径 import ../hosts/desktop/doctor.ts，所以要保持同样的目录结构
COPY --from=build /src/scripts/doctor.mjs ./scripts/doctor.mjs
COPY --from=build /src/hosts/desktop/doctor.ts ./hosts/desktop/doctor.ts

# 非 root 运行
RUN useradd -r -u 10001 -s /usr/sbin/nologin captcha && chown -R captcha /app
USER captcha

EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=10s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/health').then(r=>r.json()).then(j=>process.exit(j.status==='ok'?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
