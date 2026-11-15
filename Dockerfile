# One image for the orchestrator and for agent sandboxes: Python (orchestrator),
# Node + Claude Code + Playwright Chromium (agents), git. Runs as non-root uid 1000.
FROM node:22-bookworm-slim

ARG CLAUDE_CODE_VERSION=2.1.325
ARG PLAYWRIGHT_VERSION=1.56.1
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
    NODE_PATH=/usr/local/lib/node_modules \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    FACTORY_HOME=/app \
    PATH=/opt/venv/bin:$PATH

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl openssl python3 python3-venv tini procps \
 && rm -rf /var/lib/apt/lists/*

RUN npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "playwright@${PLAYWRIGHT_VERSION}" \
 && npx -y "playwright@${PLAYWRIGHT_VERSION}" install --with-deps chromium \
 && npm cache clean --force && rm -rf /var/lib/apt/lists/*

COPY requirements.txt /app/requirements.txt
RUN python3 -m venv /opt/venv && /opt/venv/bin/pip install --no-cache-dir -r /app/requirements.txt

# The node image ships user "node" with uid 1000; rename it to "agent".
RUN usermod -l agent -d /home/agent -m node && groupmod -n agent node \
 && mkdir -p /workspace /var/lib/factory /home/agent/.claude \
 && chown -R agent:agent /workspace /var/lib/factory /home/agent

COPY docker/factory-screenshot /usr/local/bin/factory-screenshot
# The generic core.
COPY adapters /app/adapters
COPY orchestrator /app/orchestrator
COPY schemas /app/schemas
COPY deploy/init.sh /app/deploy/init.sh
# The organization's factory definition, from the build context named "definition"
# (deploy/docker-compose.yml: FACTORY_DEFINITION_DIR, default the repo root).
COPY --from=definition factory.yaml /app/definition/factory.yaml
COPY --from=definition agents /app/definition/agents
COPY --from=definition automations /app/definition/automations
COPY --from=definition runners /app/definition/runners
COPY --from=definition skills /app/definition/skills
COPY --from=definition policies /app/definition/policies
ENV FACTORY_DEFINITION_DIR=/app/definition

USER agent
WORKDIR /app
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["python3", "-m", "orchestrator.cli", "serve"]
