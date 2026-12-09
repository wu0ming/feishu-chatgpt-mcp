FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
    && curl -fsSL https://github.com/larksuite/cli/releases/download/v1.0.100/lark-cli-1.0.100-linux-amd64.tar.gz -o /tmp/lark-cli.tar.gz \
    && echo "cd7363f731c9e5dd2becd909837922cffea8aad229d581a84eb13c6aa0ce6808  /tmp/lark-cli.tar.gz" | sha256sum -c \
    && mkdir -p /tmp/lark-extract \
    && tar -xzf /tmp/lark-cli.tar.gz -C /tmp/lark-extract \
    && find /tmp/lark-extract -type f -name lark-cli -exec install -m 0755 {} /usr/local/bin/lark-cli \; \
    && /usr/local/bin/lark-cli --version \
    && rm -rf /tmp/lark-extract /tmp/lark-cli.tar.gz /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY server.mjs protocol.mjs credentials.mjs policy.mjs image-messages.mjs drive-download.mjs scope-allowlist.json ./
COPY catalog/ catalog/
USER node
CMD ["node", "server.mjs"]
