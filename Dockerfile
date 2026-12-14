# PageGlean runs as a web app. The image carries the Node server and the
# Python Playwright helper used for pages that need JavaScript.
#
# Multi-arch: the base image, the Debian packages and Playwright's
# Chromium all publish linux/amd64 and linux/arm64 builds, and nothing
# in this file names an architecture, so one Dockerfile builds both:
#   docker buildx build --platform linux/amd64,linux/arm64 .
# The publish workflow builds and pushes both under one tag.

FROM node:26-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
# The build also minifies the playground assets into dist/public,
# so the build stage needs the readable sources and the script.
COPY public ./public
COPY scripts/minifyPublic.mjs ./scripts/minifyPublic.mjs
RUN npm run build

FROM node:26-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
ENV PAGEGLEAN_RENDERER_PYTHON=/opt/venv/bin/python

# Chromium's system libraries are installed by name, using the package
# list Playwright itself maps for Debian 12, instead of the installer's
# --with-deps step: that step exited 127 in the bookworm slim image on
# the CI runners, and an explicit list is reviewable in this file.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    python3 python3-venv ca-certificates \
    libasound2 libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 libcairo2 \
    libcups2 libdbus-1-3 libdrm2 libfontconfig1 libfreetype6 libgbm1 \
    libglib2.0-0 libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 \
    libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 \
    libxrandr2 \
  && rm -rf /var/lib/apt/lists/*

# The Playwright version is pinned to the one the renderer in tools/ is
# tested with, so image builds are reproducible.
RUN python3 -m venv /opt/venv \
  && /opt/venv/bin/pip install --no-cache-dir "playwright==1.65.3"

# The install runs the Playwright driver through the image's own Node
# (PLAYWRIGHT_NODEJS_PATH) instead of the Node binary bundled with the
# Python package.
# Only the headless shell: the renderer in tools/ always launches
# headless, and the full Chromium build carries a browser UI this
# image never shows.
RUN PLAYWRIGHT_NODEJS_PATH=/usr/local/bin/node /opt/venv/bin/playwright install --only-shell chromium

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node tools ./tools

# The server and the browser helper run as the image's unprivileged node
# user, not as root. The browser binaries under /ms-playwright and the
# Python environment under /opt/venv are only read and executed.
USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/index.js"]
