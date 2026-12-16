# CrawlerKit 运行镜像：零第三方依赖，只要 Node 22+
FROM node:22-slim AS base
WORKDIR /app
ENV NODE_ENV=production
ENV CK_DATA_DIR=/data
ENV CK_PORT=7788
ENV CK_HOST=0.0.0.0

# 只拷贝源码（无 node_modules）
COPY package.json tsconfig.json ./
COPY src ./src
COPY services ./services
COPY policies ./policies
COPY sdks ./sdks

RUN mkdir -p /data /data/raw && chown -R node:node /data
USER node
EXPOSE 7788
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.CK_PORT||7788)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/cli/main.ts", "serve", "--sink=jsonl"]
