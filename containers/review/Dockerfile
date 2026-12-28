# Disposable, unprivileged AI reviewer image with Codex CLI and Claude Code CLI pre-installed
FROM node:22-slim@sha256:3f85f6ebae3420802287ac84c5d8f12390b5b594d1348c23940151ea59a2e3e6

ENV NODE_ENV=production \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git ripgrep \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd -g 65532 soirepo \
    && useradd -u 65532 -g 65532 -m -s /usr/sbin/nologin soirepo \
    && npm install -g @openai/codex@0.180.0 @anthropic-ai/claude-code@2.1.358 \
    && npm cache clean --force

COPY containers/review/run-review.mjs /opt/soirepo/run-review.mjs
RUN chmod 0555 /opt/soirepo/run-review.mjs

USER 65532:65532
WORKDIR /workspace
ENTRYPOINT ["node", "/opt/soirepo/run-review.mjs"]
