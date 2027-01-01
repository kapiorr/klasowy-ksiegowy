FROM node:22.23.4-alpine3.24 AS builder
WORKDIR /app
COPY package.json package-lock.json ./
# npm ci = dokładnie wersje z package-lock.json
RUN npm ci
COPY . .
RUN npm run build

FROM openresty/openresty:1.31.8.1-alpine
COPY --from=builder /app/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY proxy-api.conf /etc/nginx/snippets/proxy-api.conf
EXPOSE 80
