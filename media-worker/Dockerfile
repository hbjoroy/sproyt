# syntax=docker/dockerfile:1
ARG BUILDPLATFORM
FROM --platform=$BUILDPLATFORM rust:1.96.0-alpine3.23@sha256:5dc2af9dd547c33f64d5fc1d299ab93b51f39eaa16c426c476b990ce6caf5b3e AS worker-builder
WORKDIR /src
ARG TARGETARCH
RUN --mount=type=cache,id=sproyt-worker-registry,target=/usr/local/cargo/registry \
    apk add --no-cache zig=0.15.2-r0 \
    && cargo install --locked --version 0.23.0 cargo-zigbuild
COPY vendor/sqlx-sqlite/ ./vendor/sqlx-sqlite/
COPY crates/sproyt-media/ ./crates/sproyt-media/
COPY media-worker/Cargo.toml media-worker/Cargo.lock ./media-worker/
COPY media-worker/src/ ./media-worker/src/
WORKDIR /src/media-worker
ARG VCS_REF=unknown
RUN --mount=type=cache,id=sproyt-worker-registry,target=/usr/local/cargo/registry \
    case "$TARGETARCH" in amd64) target=x86_64-unknown-linux-musl ;; arm64) target=aarch64-unknown-linux-musl ;; *) exit 1 ;; esac \
    && rustup target add "$target" \
    && SPROYT_BUILD_REVISION="$VCS_REF" cargo zigbuild --locked --release --target "$target" --bin sproyt-media-worker \
    && install -D "target/$target/release/sproyt-media-worker" /out/sproyt-media-worker

# Native build tools cross-compile only the codecs used for local previews.
FROM --platform=$BUILDPLATFORM alpine:3.24.2@sha256:294b683cb724975bec92580e1e685676bd4b50bda910ddb8c51d4cabeaec77e6 AS media-runtime-builder
ARG TARGETARCH
COPY tools/build-media-runtime.sh /tmp/build-media-runtime.sh
RUN sh /tmp/build-media-runtime.sh "$TARGETARCH"

FROM scratch AS media-worker
ARG VCS_REF=unknown
LABEL org.opencontainers.image.source="https://github.com/hbjoroy/sproyt" \
      org.opencontainers.image.revision="$VCS_REF"
COPY --from=media-runtime-builder /worker-root/ /
COPY --from=worker-builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=worker-builder /out/sproyt-media-worker /app/sproyt-media-worker
USER 65532:65532
ENV SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt SPROYT_LOG_FORMAT=json
ENTRYPOINT ["/app/sproyt-media-worker"]
