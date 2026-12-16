# Docker Hub's mirror on Google: anonymous Docker Hub pulls from runners hit 429 (app#1092).
FROM mirror.gcr.io/library/node:22-bookworm-slim AS build
WORKDIR /packages/vendure-plugin
COPY packages/vendure-plugin/ ./
RUN mkdir -p /pack && npm ci --no-audit --no-fund && npm run build && npm pack --pack-destination /pack

WORKDIR /app/store
COPY dev/vendure-store/src/ ./src/
COPY dev/vendure-store/package.json dev/vendure-store/package-lock.json dev/vendure-store/tsconfig.json dev/vendure-store/.npmrc ./
RUN npm ci --no-audit --no-fund && npm install --no-audit --no-fund /pack/vendurepos-plugin-*.tgz

FROM mirror.gcr.io/library/node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends postgresql-client tini curl && rm -rf /var/lib/apt/lists/*
COPY --from=build --chown=node:node /app/store /app/store
COPY deploy/demo-backend/*.sh /app/deploy/demo-backend/
ENV NODE_ENV=production \
    TZ=UTC \
    VENDURE_HOST=0.0.0.0 \
    VENDURE_PORT=3000 \
    VENDURE_DB_PORT=5432 \
    VENDURE_DB_NAME=vendurepos_demo \
    VENDURE_DB_HOST=jo4egtgpi9ee9bp3eradpr9t \
    VENDURE_DISABLE_TELEMETRY=true
USER node
WORKDIR /app/store
EXPOSE 3000
HEALTHCHECK --start-period=180s CMD curl -fsS -H 'Content-Type: application/json' --data '{"query":"{ __typename }"}' http://127.0.0.1:3000/shop-api || exit 1
ENTRYPOINT ["tini", "--"]
CMD ["/app/deploy/demo-backend/start.sh"]
