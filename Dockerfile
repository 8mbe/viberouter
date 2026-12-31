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
RUN apk add --no-cache ca-certificates curl bash \
    && curl -fsSL https://chatgpt.com/codex/install.sh | sh \
    && curl -fsSL https://claude.ai/install.sh | bash \
    && mkdir -p /out \
    && cp -L /root/.local/bin/codex /out/codex \
    && cp -L /root/.local/bin/claude /out/claude \
    && chmod 755 /out/codex /out/claude \
    && test -f /out/codex && test -x /out/codex \
    && test -f /out/claude && test -x /out/claude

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

ENV PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    VIBEROUTER_HOME=/data \
    VIBEROUTER_HOST=0.0.0.0 \
    VIBEROUTER_PORT=8317

VOLUME ["/data"]
EXPOSE 8317

CMD ["viberouter"]
