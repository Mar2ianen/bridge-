FROM node:22-bookworm-slim AS base
WORKDIR /app

FROM base AS deps
COPY package*.json ./
RUN npm ci

FROM deps AS build
COPY tsconfig.json ./
COPY src ./src
COPY sql ./sql
RUN npm run build

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY src/config ./src/config
COPY sql ./sql
RUN mkdir -p /app/data
RUN useradd -m -u 1001 nodeuser
RUN chown -R nodeuser:nodeuser /app
USER nodeuser
CMD ["node", "dist/index.js"]
