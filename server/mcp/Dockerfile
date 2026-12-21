# Public read-only MCP server for the OpenAI plugin directory (#2260).
# Dependency-free: node:http only, so there is NO `npm install` step.
#
# Stage 1 builds the corpus from the public documentation in the build context.
# Stage 2 carries the server, the corpus and its runtime dependencies, nothing
# else from the repository. The base image is pinned by digest: Node 24.24.0,
# multiarch index (amd64, arm64v8, s390x), config read 2026-12-17 (#2454; the
# previous digest carried Node 24.22.3, below the 2026-12-09 security floor).
# Dockerfile.dockerignore keeps everything but the named sources out of the build.
FROM node:24.24.0-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4 AS corpus
WORKDIR /src
COPY . .
RUN node server/mcp/build-corpus.mjs --repo /src --out /src/corpus.json

FROM node:24.24.0-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4
WORKDIR /app
COPY server/mcp/server.mjs server/mcp/tools.mjs server/mcp/pages.mjs server/mcp/rate-limit.mjs ./server/mcp/
COPY scripts/lib/config/section-extractor.mjs scripts/lib/config/block-header.mjs ./scripts/lib/config/
COPY --from=corpus /src/corpus.json ./server/mcp/corpus.json

ENV NODE_ENV=production \
    PORT=8788

USER node
EXPOSE 8788

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8788/healthz || exit 1

CMD ["node", "server/mcp/server.mjs"]
