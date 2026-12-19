FROM node:22-alpine AS builder

WORKDIR /app

# 安裝全部 deps(typescript + devDeps 需要 build)
COPY package*.json ./
RUN npm ci

# build TypeScript → dist/
COPY . .
RUN npm run build

# build 後移除 devDeps,縮小 prod image
RUN npm prune --omit=dev

FROM node:22-alpine AS production

WORKDIR /app

ENV NODE_ENV=production

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/package*.json ./
COPY --from=builder /app/drizzle ./drizzle

EXPOSE 8093

CMD ["node", "dist/server.js"]
