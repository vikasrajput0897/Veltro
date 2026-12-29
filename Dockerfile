FROM node:22-alpine AS builder
WORKDIR /app
RUN apk add --no-cache openssl

COPY package.json package-lock.json* ./
COPY backend/package.json ./backend/package.json
COPY frontend/package.json ./frontend/package.json
RUN npm ci || npm install

COPY backend ./backend
COPY frontend ./frontend
COPY scripts ./scripts

ENV NEXT_PUBLIC_API_URL=/
ENV NEXT_PUBLIC_APP_NAME=Veltro
RUN npm --workspace=backend run build && npm --workspace=frontend run build && mkdir -p /app/backend/node_modules /app/frontend/node_modules

FROM node:22-alpine AS runner
WORKDIR /app
RUN apk add --no-cache openssl
ENV NODE_ENV=production
ENV PORT=3000
ENV SERVE_FRONTEND=true
ENV NEXT_PUBLIC_API_URL=/
ENV NEXT_PUBLIC_APP_NAME=Veltro

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/backend/package.json ./backend/package.json
COPY --from=builder /app/backend/node_modules ./backend/node_modules
COPY --from=builder /app/backend/dist ./backend/dist
COPY --from=builder /app/backend/prisma ./backend/prisma
COPY --from=builder /app/backend/scripts ./backend/scripts
COPY --from=builder /app/frontend/package.json ./frontend/package.json
COPY --from=builder /app/frontend/node_modules ./frontend/node_modules
COPY --from=builder /app/frontend/.next ./frontend/.next
COPY --from=builder /app/frontend/public ./frontend/public
COPY --from=builder /app/frontend/src ./frontend/src
COPY --from=builder /app/frontend/next.config.ts ./frontend/next.config.ts
COPY --from=builder /app/frontend/tsconfig.json ./frontend/tsconfig.json

RUN mkdir -p /app/backend/storage/evidence && chown -R node:node /app
USER node

EXPOSE 3000
CMD ["sh", "-c", "./node_modules/.bin/prisma migrate deploy --schema=backend/prisma/schema.prisma && node backend/dist/server.js"]
