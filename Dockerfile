# Nessuna dipendenza in esecuzione: bastano Node e i sorgenti.
FROM node:24-alpine
ARG BUILD_VERSION
ENV BUILD_VERSION=$BUILD_VERSION
WORKDIR /app
COPY package.json ./
COPY src src
CMD ["node", "src/index.ts"]
