FROM node:24-alpine

ENV NODE_ENV=production
ENV PORT=8080

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY server ./server
COPY public ./public

# Writable uploads volume target (mounted as a named volume in prod compose).
RUN mkdir -p /app/uploads && chown node:node /app/uploads

EXPOSE 8080

USER node

HEALTHCHECK --interval=5s --timeout=3s --start-period=15s --retries=5 \
  CMD wget -qO- http://127.0.0.1:8080/api/health | grep -q '"ok":true' || exit 1

CMD ["node", "server/index.js"]
