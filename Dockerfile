# citeproc-js-server for the Pangur self-hosted Zotero API.
# jsdom 13 needs an older node; 16 is the newest it runs on cleanly.
FROM node:16-slim

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY lib ./lib
COPY csl-locales ./csl-locales
COPY styles-local ./styles-local
COPY config ./config

EXPOSE 8085
CMD ["node", "lib/citeServer.js"]
