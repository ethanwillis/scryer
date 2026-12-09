# Build with the artifact root (not worker/) as the context. Both stages use
# the same root lock, but neither executable gets the other stage's runtime.
FROM node:24.21.0-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20 AS base
WORKDIR /opt/scryer

FROM base AS deps
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git \
    && rm -rf /var/lib/apt/lists/* \
    && git config --system url.https://github.com/.insteadOf ssh://git@github.com/
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM deps AS compile-deps
# These are direct dependencies of the API and/or capture worker only. Prune
# the already installed tree offline, retaining all transitive Scroll deps.
RUN node -e 'const fs=require("node:fs"),p=require("./package.json");p.dependencies={scroll:p.dependencies.scroll};fs.writeFileSync("package.json",JSON.stringify(p))' \
    && npm prune --offline --omit=dev --ignore-scripts --no-audit --no-fund \
    && rm -rf node_modules/scroll/microlangs

FROM base AS compile
LABEL org.scryer.image="compile" org.scryer.version="0.1.0"
COPY --from=compile-deps /opt/scryer/node_modules ./node_modules
COPY timeline.mjs ./
COPY worker/compile.cjs worker/scryer.parsers worker/familyFeud.parsers ./worker/
RUN mkdir -p /tmp/job
USER 1000:1000
ENTRYPOINT ["/usr/local/bin/node", "--permission", "--allow-fs-read=/opt/scryer", "--allow-fs-read=/tmp/job", "--allow-fs-write=/tmp/job", "/opt/scryer/worker/compile.cjs"]

FROM base AS capture
LABEL org.scryer.image="capture" org.scryer.version="0.1.0"
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/browsers
COPY --from=deps /opt/scryer/node_modules/playwright-core ./node_modules/playwright-core
COPY --from=deps /opt/scryer/node_modules/scroll/external ./scroll-assets
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates ffmpeg fonts-dejavu-core \
    && node node_modules/playwright-core/cli.js install --with-deps --no-shell chromium \
    && rm -rf /var/lib/apt/lists/* /root/.cache
COPY timeline.mjs ./
COPY worker/capture*.mjs ./worker/
USER 1000:1000
ENTRYPOINT ["/usr/local/bin/node", "/opt/scryer/worker/capture.mjs"]
