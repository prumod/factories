# The factory image: the orchestrator (the TypeScript core on Node, git) and the agent tools bundle.
# Agent steps do not run in this image: each runs in the image its runner names
# (runners/<name>.yaml), with the tools bundle (Claude Code, the screenshot helper,
# git, curl) mounted read-only at /opt/factory-tools (docker/bundle-tools.sh).
# Node here is the factory's own runtime: the core, Claude Code and Playwright.
FROM node:22-bookworm-slim

ARG CLAUDE_CODE_VERSION=2.1.325
ARG PLAYWRIGHT_VERSION=1.56.1
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
    NODE_PATH=/usr/local/lib/node_modules \
    FACTORY_HOME=/app

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl openssl tini procps \
 && rm -rf /var/lib/apt/lists/*

RUN npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "playwright@${PLAYWRIGHT_VERSION}" \
 && npx -y "playwright@${PLAYWRIGHT_VERSION}" install --with-deps --only-shell chromium \
 && npm cache clean --force && rm -rf /var/lib/apt/lists/*

COPY docker/bundle-tools.sh docker/factory-screenshot.cjs /usr/local/share/factory-tools-src/
RUN /usr/local/share/factory-tools-src/bundle-tools.sh /opt/factory-tools

# The node image ships user "node" with uid 1000; rename it to "agent".
RUN usermod -l agent -d /home/agent -m node && groupmod -n agent node \
 && mkdir -p /workspace /var/lib/factory /home/agent/.claude \
 && chown -R agent:agent /workspace /var/lib/factory /home/agent

# The generic core: install the locked dependencies, build dist/ from src/, then drop the
# development dependencies. src/ stays: it holds the SuperPlane step app (src/step-app.canvas.yaml).
WORKDIR /app
COPY package.json package-lock.json tsconfig.json /app/
RUN npm ci && npm cache clean --force
COPY src /app/src
RUN npm run build && npm prune --omit=dev
COPY schemas /app/schemas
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
CMD ["node", "dist/src/cli.js", "serve"]
