# Context Federation, hosted / self-hosted mode. Prebuilt: ghcr.io/context-federation/ctxfed
# docker build -t ctxfed . && docker run -p 8787:8787 -v ctxfed:/data -e CF_BASE_URL=https://cf.example.com ctxfed
# The full setup with automatic HTTPS is in deploy/ (see docs/SELF-HOSTING.md).
FROM node:26-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM node:26-slim
WORKDIR /app
LABEL org.opencontainers.image.source=https://github.com/Context-Federation/ctxfed \
      org.opencontainers.image.description="Context Federation server (self-hosted)" \
      org.opencontainers.image.licenses=Apache-2.0
ENV NODE_ENV=production CF_DB=/data/cf.db PORT=8787
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY assets ./assets
COPY package.json LICENSE NOTICE ./
RUN ln -s /app/dist/cli.js /usr/local/bin/ctxfed && mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8787
HEALTHCHECK CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/cli.js", "hosted", "serve"]
