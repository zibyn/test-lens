FROM node:26-bookworm-slim AS base

ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH
RUN npm install -g pnpm@11.28.5
RUN groupadd --gid 10001 executor \
    && useradd --uid 10001 --gid 10001 --home-dir /tmp --shell /usr/sbin/nologin executor
WORKDIR /app

FROM base AS executor

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    HOME=/tmp
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
RUN pnpm exec playwright install --with-deps chromium \
    && chmod -R a+rX /ms-playwright
COPY lib ./lib
COPY executor ./executor
COPY testsite ./testsite
USER 10001:10001
EXPOSE 8090
CMD ["node", "executor/server.js"]

FROM base AS testsite

COPY testsite ./testsite
USER 10001:10001
EXPOSE 8081
CMD ["node", "testsite/server.mjs"]

FROM base AS selfcheck

COPY package.json ./
COPY lib/evidence.js ./lib/
COPY lib/hosted-client.js ./lib/
COPY executor/selfcheck.js ./executor/
USER 10001:10001
CMD ["node", "executor/selfcheck.js"]
