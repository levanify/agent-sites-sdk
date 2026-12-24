# By digest, so the same commit always builds on the same base. For security fixes, take the new digest
# of node:24-alpine from https://hub.docker.com/_/node/tags now and then.
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS base

FROM base AS build
WORKDIR /app
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile --filter agent-sites-sdk --filter "@agent-sites/node..." \
 && pnpm --filter @agent-sites/node build

FROM base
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
