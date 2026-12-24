# --- etap 1: instalacja zależności (narzędzia do kompilacji tylko tutaj) ---
FROM node:22.23.4-alpine3.24 AS build
RUN apk add --no-cache python3 make g++
WORKDIR /app
COPY package.json package-lock.json ./
# npm ci = dokładnie wersje z package-lock.json (powtarzalny, bez niespodzianek)
RUN npm ci --omit=dev && npm cache clean --force

# --- etap 2: obraz końcowy (bez kompilatora, uruchamiany jako użytkownik node) ---
FROM node:22.23.4-alpine3.24
RUN apk add --no-cache ttf-dejavu fontconfig su-exec
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod 0755 /usr/local/bin/docker-entrypoint.sh && mkdir -p /app/backups && chown node:node /app/backups
ENV NODE_ENV=production
EXPOSE 3001
# entrypoint startuje jako root tylko po to, by poprawić uprawnienia wolumenu backupów,
# po czym od razu przechodzi na użytkownika node (su-exec)
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "src/index.js"]
