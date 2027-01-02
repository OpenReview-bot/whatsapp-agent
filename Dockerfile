# Multi-stage production Dockerfile for fable-agentic-whatsapp
# Optimized for low-spec VPS environments (1-2 GB RAM, 1-2 vCPU)
# WA-021: bun images match package.json engines (bun >=1.4.4); installs are
# frozen against the committed lockfiles with no unlocked fallback.

# --- Stage 1: Build Web Cockpit UI ---
FROM oven/bun:1.4.4 AS ui-builder
WORKDIR /app/ui

COPY ui/package.json ui/bun.lock ./
RUN bun install --frozen-lockfile

COPY ui/ ./
# The cockpit type-checks shared message shapes from ../src (polls, flows, locations and their
# helpers), so the whole server source sits beside it; only what ui/src imports is compiled.
COPY src/ ../src/
RUN bun run build

# --- Stage 2: Production Runtime ---
FROM oven/bun:1.4.4-slim AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000
ENV DATA_DIR=/app/data
# The slim runtime has no gcloud CLI: authenticate model calls with GEMINI_API_KEY (WA-AUDIT-01).
ENV GEMINI_PROVIDER=api_key

# Runtime system tools used by features (WA-AUDIT-28). `webp` provides the `cwebp`
# binary that Sticker Studio shells out to; without it the sticker endpoints
# answer 503. Debian security updates replace exact package versions, so the
# version is left to the base image's release rather than pinned.
# hadolint ignore=DL3008
RUN apt-get update \
  && apt-get install -y --no-install-recommends webp \
  && rm -rf /var/lib/apt/lists/*

# Install dependencies strictly from the committed lockfile.
COPY package.json bun.lock patch-baileys.mjs ./
# Verify the Baileys compatibility patch explicitly (idempotent, fails loudly).
RUN bun install --production --frozen-lockfile && bun patch-baileys.mjs

# Copy source code and prebuilt UI distribution
COPY src/ ./src/
COPY --from=ui-builder /app/ui/dist ./ui/dist

# Ensure data directory exists with write permissions and assign ownership to bun user
# /app/upgrade-snapshots holds the WA_UPGRADE_SNAPSHOT snapshots (#952) beside the data directory.
RUN mkdir -p /app/data /app/upgrade-snapshots && chown -R bun:bun /app

VOLUME ["/app/data", "/app/upgrade-snapshots"]

EXPOSE 3000

# Hermetic healthcheck using Bun's native fetch
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["bun", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

USER bun

CMD ["bun", "run", "src/index.ts"]
