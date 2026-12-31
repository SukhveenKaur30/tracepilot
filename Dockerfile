FROM node:22-alpine AS web
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build

FROM rust:1.90-bookworm AS backend
WORKDIR /build
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN cargo test --locked && cargo build --locked --release

FROM debian:bookworm-slim
WORKDIR /app
COPY --from=backend /build/target/release/tracepilot /usr/local/bin/tracepilot
COPY --from=web /web/dist ./public
USER 65534:65534
EXPOSE 8080
CMD ["tracepilot"]
