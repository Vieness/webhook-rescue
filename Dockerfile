FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS base
RUN npm install --global pnpm@12.30.1
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/shop/package.json apps/shop/
COPY apps/worker/package.json apps/worker/
COPY packages/adapters-local/package.json packages/adapters-local/
COPY packages/core/package.json packages/core/
COPY packages/testing/package.json packages/testing/

FROM base AS build
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

FROM base AS dependencies
RUN pnpm install --frozen-lockfile --prod

FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33
ENV NODE_ENV=production
WORKDIR /app
COPY --from=dependencies /app ./
COPY apps ./apps
COPY packages ./packages
COPY --from=build /app/apps/api/dist ./apps/api/dist
USER node
