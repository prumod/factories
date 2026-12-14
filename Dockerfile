# The factory image: the orchestrator (the TypeScript core on Node, git) and the agent tools bundle.
# Agent steps do not run in this image: each runs in the image its runner names
# (runners/<name>.yaml), with the tools bundle (Claude Code, the screenshot helper,
# git, curl) mounted read-only at /opt/factory-tools (docker/bundle-tools.sh).
# Node here is the factory's own runtime: the core, Claude Code and Playwright. Bun is the
# package manager only: it installs the dependencies and runs the build script.
# Keep in step with "packageManager" in package.json (CI reads the version from there).
ARG BUN_VERSION=1.4.4
FROM oven/bun:${BUN_VERSION}-slim AS bun

FROM node:22-bookworm-slim

ARG CLAUDE_CODE_VERSION=2.1.325
ARG PLAYWRIGHT_VERSION=1.56.1
ARG OCR_VERSION=1.14.0
# Global packages land in /usr/local/lib/node_modules and their commands in /usr/local/bin.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
    NODE_PATH=/usr/local/lib/node_modules \
    BUN_INSTALL_GLOBAL_DIR=/usr/local/lib \
    BUN_INSTALL_BIN=/usr/local/bin \
    FACTORY_HOME=/app/apps/backend

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl openssl tini procps \
 && rm -rf /var/lib/apt/lists/*
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun

# --trust runs Claude Code's and Open Code Review's postinstalls, which link their native binaries.
RUN bun add -g --trust "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@alibaba-group/open-code-review@${OCR_VERSION}" "playwright@${PLAYWRIGHT_VERSION}" \
 && playwright install --with-deps --only-shell chromium \
 && curl -fsSL https://antigravity.google/cli/install.sh | bash \
 && bun pm cache rm && rm -rf /var/lib/apt/lists/*

COPY docker/bundle-tools.sh docker/incident-canary.sh docker/factory-screenshot.cjs /usr/local/share/factory-tools-src/
# The incident canary (docker/incident-canary.sh) is set only by the staging build (deploy-staging.yml); production
# leaves INCIDENT_CANARY empty and the bundle gets no file.
ARG INCIDENT_CANARY=""
RUN INCIDENT_CANARY="$INCIDENT_CANARY" /usr/local/share/factory-tools-src/bundle-tools.sh /opt/factory-tools

# The node image ships user "node" with uid 1000; rename it to "agent".
RUN usermod -l agent -d /home/agent -m node && groupmod -n agent node \
 && mkdir -p /workspace /var/lib/factory /home/agent/.claude \
 && chown -R agent:agent /workspace /var/lib/factory /home/agent

# The generic core (apps/backend) and the dashboard (apps/browser), in the repo's bun workspace
# layout under /app: install the locked dependencies of every workspace, build apps/backend/dist/
# and the dashboard's static files (apps/browser/dist/client/, which the backend serves), then
# drop the development dependencies and the browser app's sources and server bundle. Every
# dependency of apps/browser and packages/api is a development one, so the production install
# holds only the backend's.
WORKDIR /app
COPY package.json bun.lock /app/
COPY apps/backend/package.json apps/backend/tsconfig.json /app/apps/backend/
COPY apps/browser/package.json /app/apps/browser/
COPY packages/api/package.json /app/packages/api/
RUN bun install --frozen-lockfile
COPY packages/api /app/packages/api
COPY apps/backend/src /app/apps/backend/src
COPY apps/browser/tsconfig.json apps/browser/vite.config.ts /app/apps/browser/
COPY apps/browser/src /app/apps/browser/src
# Build apps/backend/dist/ and the dashboard's static files (apps/browser/dist/client/), then drop
# the browser app's sources and server bundle. Keeping node_modules in the earlier cached layer
# avoids overlayfs delete+reinstall whiteouts on every source change.
RUN --mount=type=tmpfs,target=/tmp \
    bun run build && rm -rf apps/browser/src apps/browser/dist/server node_modules/.cache
COPY apps/backend/schemas /app/apps/backend/schemas
COPY apps/backend/defaults /app/apps/backend/defaults
COPY deploy/init.sh /app/deploy/init.sh
# The image holds no factory definition: each registered repository's factory folder
# (FACTORY_DEFINITIONS_PATH) brings one (docs/running.md "Registering a repository"). The process runs one engine per factory.

# The commit this image is built from (deploy.yml, deploy-staging.yml): a run waiting for its incident's fix
# continues once this commit contains the fix. Last, so a new commit rebuilds only this layer.
ARG FACTORY_REVISION=""
ENV FACTORY_REVISION=${FACTORY_REVISION}

USER agent
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "apps/backend/dist/src/cli.js", "serve"]
