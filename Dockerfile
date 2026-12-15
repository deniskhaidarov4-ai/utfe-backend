# syntax=docker/dockerfile:1.7
# Transit layout backend: Node gateway + LOOM (topo, loom, octi) without Gurobi.
# Builder and runtime share Debian bookworm so the compiled binaries find a
# matching glibc and runtime libraries.

ARG LOOM_COMMIT=1e4757838104d1e4d22186c9b77d5fc4b98681a0

# ---------------------------------------------------------------------------
# Stage 1: build LOOM
# ---------------------------------------------------------------------------
FROM debian:bookworm AS loom-builder

ARG LOOM_COMMIT
ENV DEBIAN_FRONTEND=noninteractive

RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates git cmake make g++ pkg-config \
      libglpk-dev coinor-libcbc-dev zlib1g-dev libltdl-dev libzip-dev \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /src
RUN git clone --recurse-submodules https://github.com/ad-freiburg/loom.git /src/loom \
    && cd /src/loom \
    && git checkout --detach "${LOOM_COMMIT}" \
    && git submodule update --init --recursive

WORKDIR /src/loom/build
RUN --mount=type=cache,target=/src/loom/build-cache,sharing=locked \
    cmake .. -DCMAKE_BUILD_TYPE=RELEASE -DCMAKE_CXX_FLAGS_RELEASE="-O2 -DNDEBUG -DLOGLEVEL=2" \
    && make -j"$(nproc)" topo loom octi

# ---------------------------------------------------------------------------
# Stage 2: runtime
# ---------------------------------------------------------------------------
FROM node:20-bookworm-slim AS runtime

ENV DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production \
    LOOM_BIN_DIR=/opt/loom/bin \
    NODE_TIER=cloud-free

RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    # The image build links `loom` against the COIN-OR CBC libraries that the
    # builder stage installs (coinor-libcbc-dev), so the runtime needs them too.
    # coinor-libcbc3 pulls in libCbcSolver, libCgl, libClp, libOsi and libCoinUtils.
    apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates libglpk40 libgmp10 libltdl7 zlib1g coinor-libcbc3 \
      python3 python3-numpy python3-scipy \
    && rm -rf /var/lib/apt/lists/*

COPY --from=loom-builder /src/loom/build/topo /opt/loom/bin/topo
COPY --from=loom-builder /src/loom/build/loom /opt/loom/bin/loom
COPY --from=loom-builder /src/loom/build/octi /opt/loom/bin/octi
RUN chmod 0755 /opt/loom/bin/topo /opt/loom/bin/loom /opt/loom/bin/octi \
    && test -x /opt/loom/bin/topo && test -x /opt/loom/bin/loom && test -x /opt/loom/bin/octi

WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev && npm cache clean --force
COPY server.js ./
COPY src ./src

RUN useradd --system --uid 10001 --create-home appuser \
    && chown -R appuser:appuser /app
USER appuser

EXPOSE 7860
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||7860)+'/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
