# Nadebook: the site, the lineups API and the capture API in one small image.
#   docker build -t nadebook .
#   docker run -p 8080:8080 -v nadebook-data:/data -e NADEBOOK_ADMIN=yourname nadebook
# Settings: see README.md. For other computers than this one: --platform linux/amd64,linux/arm64

# The images are pinned, so a build always uses the same ones. For newer ones:
#   docker buildx imagetools inspect node:24-alpine      # prints the digest

# The site, and the capture program. For a capture program of your own, that updates from your site:
#   --build-arg NADEBOOK_APP_SOURCE=https://nades.example.com, and run it with NADEBOOK_APP=own
FROM --platform=$BUILDPLATFORM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS site
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html tsconfig.json vite.config.ts ./
COPY public ./public
COPY src ./src
COPY tools/build-app.mjs ./tools/
COPY tools/capture/app.json tools/capture/install.ps1 tools/capture/nadebook.ps1 tools/capture/recorder.cs tools/capture/nadebook.vbs tools/capture/nadebook.ico tools/capture/spawns.json ./tools/capture/
COPY tools/capture/cfg ./tools/capture/cfg
ARG NADEBOOK_APP_SOURCE=
RUN npm run build && mkdir /data

# The server: one file that needs nothing else. Zig is the C compiler for the other kind of processor.
FROM --platform=$BUILDPLATFORM ghcr.io/rust-cross/cargo-zigbuild:latest@sha256:e98041d7748fa23021dc2ceabd710cf86548bdec7e934da7cc6c152f15566e69 AS server
ARG TARGETARCH
WORKDIR /src/server
RUN case "$TARGETARCH" in arm64) echo aarch64 ;; *) echo x86_64 ;; esac > /arch && rustup target add "$(cat /arch)-unknown-linux-musl"
COPY server/Cargo.toml server/Cargo.lock ./
RUN mkdir src && echo 'fn main() {}' > src/main.rs && cargo zigbuild --release --locked --target "$(cat /arch)-unknown-linux-musl"
COPY src/maps.json /src/src/maps.json
COPY server/src ./src
RUN touch src/main.rs && cargo zigbuild --release --locked --target "$(cat /arch)-unknown-linux-musl" && cp "target/$(cat /arch)-unknown-linux-musl/release/nadebook" /nadebook

FROM alpine:3@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e
WORKDIR /app
ENV PORT=8080 NADEBOOK_DATA=/data
COPY --from=server /nadebook /usr/local/bin/nadebook
COPY --from=site /src/dist ./dist
COPY --from=site /src/dist-app ./dist-app
COPY --from=site --chown=1000:1000 /data /data
USER 1000:1000
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- "http://127.0.0.1:${PORT}/healthz" >/dev/null || exit 1
CMD ["nadebook"]
