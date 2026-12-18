FROM node:22-alpine

WORKDIR /app

COPY backend/wisp/package.json ./
RUN npm install --omit=dev

COPY backend/wisp/ ./

RUN chown -R node:node /app

USER node

EXPOSE 4000 4001

HEALTHCHECK --interval=15s --timeout=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4001/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "index.js"]
