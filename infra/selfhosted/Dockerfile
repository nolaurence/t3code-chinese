FROM node:24-bookworm-slim

WORKDIR /app

ENV NODE_ENV=production
ENV T3_SELFHOSTED_HOST=0.0.0.0
ENV T3_SELFHOSTED_PORT=8788
ENV T3_SELFHOSTED_DATA_DIR=/data

RUN npm install -g pnpm@12.14.0

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml .pnpmfile.cjs* ./
COPY patches ./patches
COPY packages/contracts/package.json ./packages/contracts/package.json
COPY packages/shared/package.json ./packages/shared/package.json
COPY apps/selfhosted/package.json ./apps/selfhosted/package.json

RUN pnpm install --filter @t3tools/selfhosted... --prod --ignore-scripts --no-frozen-lockfile --config.allow-unused-patches=true

COPY tsconfig.base.json ./tsconfig.base.json
COPY packages/contracts ./packages/contracts
COPY packages/shared ./packages/shared
COPY apps/selfhosted ./apps/selfhosted

VOLUME ["/data"]
EXPOSE 8788

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.T3_SELFHOSTED_PORT || '8788') + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "apps/selfhosted/src/bin.ts"]
