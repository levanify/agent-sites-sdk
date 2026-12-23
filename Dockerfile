FROM node:24-alpine AS build
WORKDIR /app
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile --filter agent-sites-sdk --filter "@agent-sites/node..." \
 && pnpm --filter @agent-sites/node build

FROM node:24-alpine
# Amazon RDS signs with its own authority, which Node does not know. Node adds this to its list.
ADD --chmod=644 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /etc/ssl/certs/rds-global-bundle.pem
ENV NODE_ENV=production \
    DATA_DIR=/data \
    NODE_EXTRA_CA_CERTS=/etc/ssl/certs/rds-global-bundle.pem
WORKDIR /app
COPY --from=build /app/targets/node/dist/main.js main.mjs
# Only this folder is written to, and only with SQLite or BLOBS=files. The rest can be read-only.
RUN mkdir /data && chown node:node /data
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=3s --start-period=30s --start-interval=1s \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT:-8787}/healthz" || exit 1
CMD ["node", "main.mjs"]
