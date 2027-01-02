# syntax=docker/dockerfile:1.7
# Keep the default in sync with CLI_VERSION in cli/mod.rs.
ARG APP_VERSION=0.6.5

FROM node:22-bookworm-slim AS dashboard
WORKDIR /build/web
ARG NPM_REGISTRY=https://registry.npmjs.org/
COPY web/package.json web/package-lock.json ./
ARG APP_VERSION
RUN node -e 'const { version } = require("./package.json"); if (!version || version !== process.env.APP_VERSION) { console.error("APP_VERSION must match version in web/package.json"); process.exit(1); }'
RUN npm ci --registry="${NPM_REGISTRY}" --no-audit --no-fund
COPY web/index.html web/vite.config.js ./
COPY web/src ./src
COPY web/public ./public
RUN npm run build && test -s dist/index.html

FROM rust:1-bookworm AS native
WORKDIR /build
COPY Cargo.toml Cargo.lock ./
COPY open-sse ./open-sse
COPY cli ./cli
COPY src ./src
COPY web/src/public-providers/manifest.json ./web/src/public-providers/manifest.json
ARG APP_VERSION
RUN cli_version="$(sed -n 's/^pub const CLI_VERSION: \&str = "\([^"]*\)";$/\1/p' cli/mod.rs)" && \
    { [ -n "$cli_version" ] && [ "$APP_VERSION" = "$cli_version" ] || \
        { printf '%s\n' 'APP_VERSION must match CLI_VERSION in cli/mod.rs' >&2; exit 1; }; } && \
    ROUTER9_DISTRIBUTION=docker cargo build --release --locked --bin router9

FROM debian:bookworm-slim AS runtime
ARG APP_VERSION
LABEL org.opencontainers.image.title="9router" \
      org.opencontainers.image.version="${APP_VERSION}"
WORKDIR /app
ARG ROUTER_UID=1000
ARG ROUTER_GID=1000
ENV PORT=20128 HOSTNAME=0.0.0.0 DATA_DIR=/app/data HOME=/home/router9
RUN case "$ROUTER_UID:$ROUTER_GID" in *[!0-9:]*|:*|*:) exit 1;; esac \
    && test "$ROUTER_UID" -gt 0 && test "$ROUTER_GID" -gt 0 \
    && apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates curl ffmpeg libgcc-s1 libsqlite3-0 libssl3 libstdc++6 tzdata \
    && groupadd --gid "$ROUTER_GID" router9 \
    && useradd --uid "$ROUTER_UID" --gid router9 --create-home --shell /usr/sbin/nologin router9 \
    && install -d -m 0700 -o router9 -g router9 /app/data /run/router9
COPY --from=native --chown=0:router9 --chmod=0550 /build/target/release/router9 /app/router9
COPY --from=dashboard /build/web/dist /app/web/dist
USER ${ROUTER_UID}:${ROUTER_GID}
VOLUME ["/app/data"]
EXPOSE 20128
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD ["/app/router9", "--docker-healthcheck"]
# Standalone commands must reach the native dispatcher as the first argument.
ENTRYPOINT ["/bin/sh", "-ec", "umask 077; case \"${1:-}\" in connect|show|xai) exec /app/router9 \"$@\" ;; esac; exec /app/router9 --no-browser --log \"$@\" </dev/null", "router9"]
