# Stage 1: Build the dashboard SPA
# Pin: update digest with: docker manifest inspect node:26-alpine | jq -r '.manifests[0].digest'
# Last verified: 2026-03-12
ARG NODE_IMAGE=node:26-alpine
# Pin: update digest with: docker manifest inspect nginx:1.30-alpine | jq -r '.manifests[0].digest'
# Last verified: 2026-12-25
# Has to stay above the first FROM: an ARG inside a stage is not visible in FROM.
ARG NGINX_IMAGE=nginx:1.30-alpine
FROM ${NODE_IMAGE} AS builder

WORKDIR /app

# Copy workspace package manifests for layer caching — include core's package.json
# for the types it brings in (@types/node), but we don't build core.
COPY .npmrc package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/core/package.json packages/core/
COPY packages/dashboard/package.json packages/dashboard/

# Install dependencies. The root "prepare" script needs git, which this image has not.
RUN npm ci --ignore-scripts

# Copy source
COPY tsconfig.json ./
COPY packages/shared/ packages/shared/
COPY packages/dashboard/ packages/dashboard/

# Build shared first, then dashboard
RUN npm run build --workspace=@secureyeoman/shared && \
    npm run build --workspace=@secureyeoman/dashboard

# Stage 2: Serve with nginx
FROM ${NGINX_IMAGE}

# Remove default nginx config
RUN rm /etc/nginx/conf.d/default.conf

# Copy custom nginx config
COPY packages/dashboard/nginx.conf /etc/nginx/conf.d/default.conf

# Copy built static assets
COPY --from=builder /app/packages/dashboard/dist/ /usr/share/nginx/html/

# nginx runs as uid 101 (nginx user) by default on alpine
EXPOSE 80

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://127.0.0.1:80/ || exit 1
