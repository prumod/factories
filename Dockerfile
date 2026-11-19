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

# --trust runs Claude Code's postinstall, which links its native binary.
RUN bun add -g --trust "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "playwright@${PLAYWRIGHT_VERSION}" \
 && playwright install --with-deps --only-shell chromium \
 && bun pm cache rm && rm -rf /var/lib/apt/lists/*

COPY docker/bundle-tools.sh docker/factory-screenshot.cjs /usr/local/share/factory-tools-src/
RUN /usr/local/share/factory-tools-src/bundle-tools.sh /opt/factory-tools

# The node image ships user "node" with uid 1000; rename it to "agent".
RUN usermod -l agent -d /home/agent -m node && groupmod -n agent node \
 && mkdir -p /workspace /var/lib/factory /home/agent/.claude \
 && chown -R agent:agent /workspace /var/lib/factory /home/agent

# The generic core (apps/backend), in the repo's bun workspace layout under /app: install the
# locked dependencies, build apps/backend/dist/ from apps/backend/src/, then drop the development
# dependencies. src/ stays: it holds the SuperPlane step app (apps/backend/src/step-app.canvas.yaml).
WORKDIR /app
COPY package.json bun.lock /app/
COPY apps/backend/package.json apps/backend/tsconfig.json /app/apps/backend/
RUN bun install --frozen-lockfile
COPY apps/backend/src /app/apps/backend/src
RUN bun run build && rm -rf node_modules apps/*/node_modules \
 && bun install --frozen-lockfile --production && bun pm cache rm
COPY apps/backend/schemas /app/apps/backend/schemas
COPY deploy/init.sh /app/deploy/init.sh
# The organization's factory definition, from the build context named "definition"
# (deploy/docker-compose.yml: FACTORY_DEFINITION_DIR, default the repo's config/).
COPY --from=definition factory.yaml /app/definition/factory.yaml
COPY --from=definition agents /app/definition/agents
COPY --from=definition automations /app/definition/automations
COPY --from=definition runners /app/definition/runners
COPY --from=definition skills /app/definition/skills
COPY --from=definition policies /app/definition/policies
COPY --from=definition messages /app/definition/messages
COPY --from=definition prompts /app/definition/prompts
ENV FACTORY_DEFINITION_DIR=/app/definition

USER agent
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "apps/backend/dist/src/cli.js", "serve"]
