# Collateral-funded advance desk (OptionIntentV2 + OptionVaultV4), DIA BTC/USD fixing oracle,
# and keyless V4 settler. Only the HTTP proxy port (4180) is exposed publicly; oracle (8789),
# desk (8788), and settler (8790) stay on container loopback.
#
# Set ORACLE_ONLY=1 to run strictly as a standalone read-only DIA backup relayer (e.g. oracle-b / oracle-c).
FROM node:22-alpine
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
COPY vendor/ ./vendor/
RUN CI=1 COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm install --frozen-lockfile
COPY . .
ENV LENDING_DATA_DIR=/data PORT=4180
EXPOSE 4180
HEALTHCHECK --start-period=60s CMD sh -c 'wget -q -O /dev/null http://127.0.0.1:${PORT:-4180}/healthz' || exit 1
CMD ["node", "scripts/server.mjs"]
