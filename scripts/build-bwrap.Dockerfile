# 러너 묶음에 싣는 bubblewrap 정적 실행 파일(tools/bwrap/). 의존 라이브러리 없이 amd64, arm64 를 한 번에 만든다.
#   docker build -f scripts/build-bwrap.Dockerfile -o tools/bwrap scripts
#   (cd tools/bwrap && sha256sum bwrap-x64 bwrap-arm64 > SHA256SUMS)
# 소스는 고치지 않은 상류 태그 그대로다. 판을 올릴 때 BWRAP_COMMIT 과 tools/bwrap/README.md 를 함께 고친다.
FROM debian:bookworm-slim AS build
ARG BWRAP_COMMIT=362936aea0d5c6e70f7af75d2d44b5a914cb4ba2
RUN dpkg --add-architecture arm64 && apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates git meson ninja-build pkg-config gcc libc6-dev libcap-dev \
    gcc-aarch64-linux-gnu libc6-dev-arm64-cross libcap-dev:arm64
RUN git clone -q https://github.com/containers/bubblewrap.git /src && git -C /src checkout -q "$BWRAP_COMMIT"
RUN printf '%s\n' '[binaries]' "c = 'aarch64-linux-gnu-gcc'" "strip = 'aarch64-linux-gnu-strip'" "pkgconfig = 'pkg-config'" \
    '[properties]' "pkg_config_libdir = '/usr/lib/aarch64-linux-gnu/pkgconfig'" \
    '[host_machine]' "system = 'linux'" "cpu_family = 'aarch64'" "cpu = 'aarch64'" "endian = 'little'" > /arm64.ini
RUN set -e; O="--buildtype=release -Dselinux=disabled -Dman=disabled -Dtests=false -Dprefer_static=true -Dc_link_args=-static"; \
    meson setup /x64 /src $O; ninja -C /x64 bwrap; strip /x64/bwrap; \
    meson setup /arm64 /src --cross-file /arm64.ini $O; ninja -C /arm64 bwrap; aarch64-linux-gnu-strip /arm64/bwrap; \
    /x64/bwrap --version

FROM scratch
COPY --from=build /x64/bwrap /bwrap-x64
COPY --from=build /arm64/bwrap /bwrap-arm64
