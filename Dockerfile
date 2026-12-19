# Build context: repository root
#   docker build -t pika .
#   docker run --rm -it -v pika-data:/data pika password set
#   docker run -d -p 127.0.0.1:7171:7171 -v pika-data:/data -e PIKA_TRUST_PROXY=1 pika

FROM node:22-bookworm-slim AS web
WORKDIR /src
RUN corepack enable && corepack prepare pnpm@10.16.0 --activate
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/package.json
COPY packages/agent-modules/package.json packages/agent-modules/package.json
COPY packages/pika-node/package.json packages/pika-node/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/desktop/package.json apps/desktop/package.json
COPY e2e/package.json e2e/package.json
RUN pnpm --filter @pika/web... install --frozen-lockfile
# Workspace imports the zero-dep protocol package (@pika/protocol) and brand icon.
COPY packages/protocol/ packages/protocol/
COPY apps/web/ apps/web/
COPY assets/ assets/
# Preserve repository-relative Markdown paths for the docs build's content whitelist.
# Dockerfile.dockerignore filters packages/agent-modules/ down to package.json and */README.md.
COPY README.md ./
COPY docs/ docs/
COPY packages/agent-modules/ packages/agent-modules/
COPY crates/pika-server/README.md crates/pika-server/README.md
RUN pnpm --filter @pika/web build

FROM rust:1-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates/edge-store/ crates/edge-store/
COPY crates/pika-core/ crates/pika-core/
COPY crates/pika-backend/ crates/pika-backend/
COPY crates/pika-server/ crates/pika-server/
COPY docs/specs/project-names.json docs/specs/project-names.json
# Release builds embed apps/web/dist, including the public documentation.
COPY --from=web /src/apps/web/dist apps/web/dist
# The commit /api/health, the web UI, and --version report; the image workflow passes it.
ARG PIKA_REVISION=
RUN cargo build --release --locked --bin pika

FROM debian:bookworm-slim
RUN apt-get update \
	&& apt-get install -y --no-install-recommends curl \
	&& rm -rf /var/lib/apt/lists/* \
	&& useradd --system --user-group --uid 10001 --home-dir /data --no-create-home pika \
	&& mkdir /data \
	&& chown pika:pika /data
COPY --from=build /src/target/release/pika /usr/local/bin/pika
ENV PIKA_BIND=0.0.0.0:7171 \
	PIKA_DATA_DIR=/data \
	PIKA_BASE_PATH=/
USER pika
WORKDIR /data
VOLUME /data
EXPOSE 7171
# Trims whitespace and slashes from PIKA_BASE_PATH like the server, so `pika`, `/pika/`, and `/` all work.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
	CMD b=$(printf %s "$PIKA_BASE_PATH" | sed 's|^[[:space:]/]*||; s|[[:space:]/]*$||') \
	&& curl -fsS "http://127.0.0.1:${PIKA_BIND##*:}${b:+/$b}/api/health" >/dev/null || exit 1
ENTRYPOINT ["pika"]
CMD ["serve"]
