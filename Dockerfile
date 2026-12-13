FROM node:22-alpine AS builder
WORKDIR /src

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/sync-engine/package.json packages/sync-engine/
COPY apps/relay/package.json apps/relay/
COPY apps/web/package.json apps/web/

RUN node -e "const fs=require('fs');const p=JSON.parse(fs.readFileSync('package.json','utf8'));p.workspaces=['packages/*','apps/*'];p.scripts.build=p.scripts.build.replace(' && npm run build -w lunajam','');delete p.devDependencies.luna;fs.writeFileSync('package.json',JSON.stringify(p,null,2));" && npm install --package-lock-only --ignore-scripts --no-audit --no-fund && npm ci --ignore-scripts --no-audit --no-fund

COPY packages packages
COPY apps apps
RUN npm run build

FROM node:22-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8788
ENV HOST=0.0.0.0
ENV JAM_PUBLIC_URL=https://jam.sn0w13.de
ENV JAM_DB_PATH=/data/everything-jam.sqlite
ENV JAM_WEB_DIST=/app/web-dist
ENV JAM_TRUST_PROXY=true

COPY --from=builder /src/apps/relay/dist ./relay-dist
COPY --from=builder /src/apps/web/dist ./web-dist

RUN mkdir -p /data && chown -R node:node /app /data
USER node

EXPOSE 8788
CMD ["node", "/app/relay-dist/server.mjs"]
