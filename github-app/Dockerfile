FROM rust:1-bookworm AS oake-builder

WORKDIR /build
COPY Cargo.toml Cargo.lock ./
COPY crates/ ./crates/
COPY desktop/src-tauri/Cargo.toml ./desktop/src-tauri/Cargo.toml
RUN mkdir -p desktop/src-tauri/src && printf 'fn main() {}\n' > desktop/src-tauri/src/main.rs && printf 'pub fn run() {}\n' > desktop/src-tauri/src/lib.rs
RUN cargo build --release -p oake-cli

FROM node:22-bookworm-slim

# OpenSSL 3 is required by oake-core on Linux for offline RFC 3161 X.509 timestamp verification
RUN apt-get update \
	&& apt-get install -y --no-install-recommends openssl ca-certificates \
	&& rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY --from=oake-builder /build/target/release/oake /usr/local/bin/oake
COPY package.json LICENSE ./
COPY github-app/ ./github-app/

RUN chmod +x /usr/local/bin/oake ./github-app/server.mjs ./github-app/action-runner.mjs \
	&& chown -R node:node /app

USER node

ENV NODE_ENV=production
ENV OAKE_BIN=/usr/local/bin/oake
ENV PORT=3000
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
	CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "github-app/server.mjs"]
