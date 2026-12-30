FROM oven/bun:1-alpine AS ui-builder
WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY components.json tsconfig.json index.html ./
COPY ui ./ui
RUN bun run build

FROM rust:1-alpine AS rust-builder
WORKDIR /app

RUN apk add --no-cache musl-dev build-base

COPY Cargo.toml Cargo.lock ./
COPY src ./src
COPY index.html ./
COPY --from=ui-builder /app/dist ./dist

RUN cargo build --release --locked

FROM alpine:3.21 AS cli-builder
ARG TARGETARCH
RUN apk add --no-cache ca-certificates curl jq tar \
    && case "${TARGETARCH:-$(uname -m)}" in \
        amd64|x86_64) npm_arch="x64"; rust_arch="x86_64" ;; \
        arm64|aarch64) npm_arch="arm64"; rust_arch="aarch64" ;; \
        *) echo "Unsupported architecture: ${TARGETARCH:-$(uname -m)}" >&2; exit 1 ;; \
    esac \
    && mkdir -p /out \
    && codex_pkg="$(curl -fsSL https://registry.npmjs.org/@openai/codex/latest | jq -r ".optionalDependencies[\"@openai/codex-linux-${npm_arch}\"]" | sed 's/^npm:@openai\/codex@//')" \
    && curl -fsSL "https://registry.npmjs.org/@openai/codex/-/codex-${codex_pkg}.tgz" \
        | tar -xzf - -C /out --strip-components=4 "package/vendor/${rust_arch}-unknown-linux-musl/bin/codex" \
    && claude_ver="$(curl -fsSL https://registry.npmjs.org/@anthropic-ai/claude-code/latest | jq -r '.version')" \
    && curl -fsSL "https://registry.npmjs.org/@anthropic-ai/claude-code-linux-${npm_arch}-musl/-/claude-code-linux-${npm_arch}-musl-${claude_ver}.tgz" \
        | tar -xzf - -C /out --strip-components=1 "package/claude" \
    && chmod 755 /out/codex /out/claude

FROM alpine:3.21 AS runtime

RUN apk add --no-cache ca-certificates libgcc sqlite \
    && adduser -D -h /home/viberouter -s /sbin/nologin -u 1000 viberouter \
    && mkdir -p /data \
    && chown viberouter:viberouter /data

COPY --from=cli-builder /out/codex /usr/local/bin/codex
COPY --from=cli-builder /out/claude /usr/local/bin/claude
COPY --from=rust-builder /app/target/release/viberouter /usr/local/bin/viberouter

USER viberouter
WORKDIR /data

ENV VIBEROUTER_HOME=/data \
    VIBEROUTER_HOST=0.0.0.0 \
    VIBEROUTER_PORT=8317

VOLUME ["/data"]
EXPOSE 8317

CMD ["viberouter"]
