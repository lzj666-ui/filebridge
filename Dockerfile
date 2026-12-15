FROM node:22-alpine

WORKDIR /app

ENV PORT=8080 \
    HOST=0.0.0.0 \
    NODE_ENV=production

COPY package.json server.js ./
COPY public ./public

RUN mkdir -p /app/data/uploads /app/data/files

VOLUME ["/app/data"]
EXPOSE 8080

CMD ["node", "server.js"]
