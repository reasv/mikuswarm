# syntax=docker/dockerfile:1.7
#
# MikuSwarm image. Encapsulates the full build: native npm modules
# (better-sqlite3, sharp, onnxruntime-node/fastembed) AND the Rust NAPI matrix
# module (native/crates/matrix-core → npm/). The TypeScript is compiled to
# dist/ in the builder and the runtime runs it with plain node, so a fresh
# container never transpiles the codebase at boot (dev runs keep using tsx).
#
# Two stages on the SAME Debian/glibc base — the compiled .node artifacts are
# ABI-specific, so builder and runtime must share libc and the Node major.
# Do NOT switch to Alpine/musl.
#
# See ARCHITECTURE.md "Running in Docker" and docker-compose.yml.

# yt-dlp standalone binary version (single file, no Python runtime required).
# Bump this ARG to update; the default is the pinned known-good release.
# The SHA256 is the official yt-dlp_linux digest from the release's
# SHA2-256SUMS file — bump both ARGs together (supply-chain integrity).
ARG YT_DLP_VERSION=2026.11.23
ARG YT_DLP_SHA256=249ddb058234276bc449b9cd9492aad9f133bda5923c61a9e39983ae114ef17d

# -----------------------------------------------------------------------------
# Builder — toolchains + compile native artifacts. None of this ships to runtime.
# -----------------------------------------------------------------------------
FROM node:24.23.0-trixie AS builder

ENV PATH=/root/.cargo/bin:$PATH
WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
       build-essential \
       pkg-config \
       python3 \
       curl \
       ca-certificates \
       git \
  && rm -rf /var/lib/apt/lists/*

# Rust toolchain pinned to match rust-toolchain.toml (channel 1.93.0). napi build
# invokes cargo; the pin keeps the matrix module's compiler identical to dev.
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
  | sh -s -- -y --profile minimal --default-toolchain 1.93.0

# pnpm via corepack, pinned to packageManager in package.json.
RUN corepack enable && corepack prepare pnpm@10.11.0 --activate

# JS deps first (cached until manifests change). This compiles the native npm
# modules listed under pnpm.onlyBuiltDependencies (better-sqlite3, sharp,
# onnxruntime-node, esbuild).
COPY package.json pnpm-lock.yaml ./
# pnpm.patchedDependencies (package.json) are applied at install time from ./patches.
COPY patches ./patches
# onnxruntime-node's postinstall also fetches its optional CUDA execution
# provider from GitHub; the image only runs ONNX on the CPU, and that download
# has started returning 404 for 1.21.0, so skip it.
ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip
RUN pnpm install --frozen-lockfile

# Build the Rust NAPI matrix module → /app/npm (needs rust-toolchain.toml at the
# repo root so the pinned toolchain is selected, and the @napi-rs/cli devDep).
# This emits only the platform .node binary (+ an empty index.d.ts); the JS loader
# wrapper (npm/index.js, npm/package.json) is a committed artifact added to the
# runtime stage below. Mirrors the project's own build:native (debug profile).
COPY rust-toolchain.toml ./
COPY native ./native
RUN pnpm build:native

# Fetch the GLM-5.1 tokenizer (20 MB, not committed — see scripts + .gitignore).
# Checksum-verified; idempotent. Lands at native/assets/glm-5.1/tokenizer.json,
# which `[tokenizer].glm_tokenizer_path` defaults to. The builder has curl + CA
# certs + network; the file is copied into the runtime stage below.
COPY scripts ./scripts
RUN pnpm fetch:tokenizer

# In-build verification — type-check + unit tests against the just-compiled native
# module. A failure fails the build, so a broken commit is NEVER pushed. This
# replaces a separate CI "verify" job, which would recompile the same Rust module
# a second time (GitHub Actions cache is per-git-ref, so a tag release can't reuse
# another tag's cache — the double compile was pure waste). ripgrep: the
# workspace-tool tests spawn `rg`. npm/index.js: the committed JS loader the tests
# require to reach the built .node. The heavyweight Docker integration tests
# (test/**/*.docker.test.ts) are excluded by the `npm test` glob (no daemon here).
COPY npm/index.js npm/package.json ./npm/
COPY tsconfig.json ./
COPY src ./src
COPY test ./test
# config/00-defaults.toml + docker/95-docker.toml are read by config-validation
# tests (copied from the repo root at REPO_ROOT); include them so the suite has
# the same tree the standalone CI checkout had.
COPY config ./config
COPY docker/95-docker.toml ./docker/95-docker.toml
# The workspace templates: skill-template tests parse the shipped SKILL.md files.
COPY templates ./templates
RUN apt-get update \
  && apt-get install -y --no-install-recommends ripgrep \
  && rm -rf /var/lib/apt/lists/* \
  && npx tsc --declaration false \
  && npm test

# -----------------------------------------------------------------------------
# Runtime — slim base + only what the agent needs at run time.
# -----------------------------------------------------------------------------
FROM node:24.23.0-trixie-slim AS runtime

ENV NODE_ENV=production
WORKDIR /app

# Runtime system deps:
#  - ffmpeg/ffprobe : media transcode + probe (src/media/*, captioning/animated)
#  - ripgrep        : host fallback for search_files when the sandbox is disabled
#  - docker-ce-cli  : the agent shells out to `docker` to create/exec the sandbox
#                     container (no daemon here — it talks to the mounted socket)
#  - tini           : PID 1 / signal forwarding for clean shutdown
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
       ca-certificates \
       curl \
       gnupg \
       tini \
       ffmpeg \
       ripgrep \
  && install -m 0755 -d /etc/apt/keyrings \
  && curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc \
  && chmod a+r /etc/apt/keyrings/docker.asc \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian trixie stable" \
       > /etc/apt/sources.list.d/docker.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends docker-ce-cli \
  && rm -rf /var/lib/apt/lists/*

# yt-dlp standalone binary (no Python runtime required). Used by src/youtube/
# for YouTube enrichment (T1), youtube_fetch (T2), and media YouTube routing
# (T3). Pinned via YT_DLP_VERSION build-arg above so bumps are deliberate.
ARG YT_DLP_VERSION
ARG YT_DLP_SHA256
RUN curl -fsSL \
      "https://github.com/yt-dlp/yt-dlp/releases/download/${YT_DLP_VERSION}/yt-dlp_linux" \
      -o /usr/local/bin/yt-dlp \
  && echo "${YT_DLP_SHA256}  /usr/local/bin/yt-dlp" | sha256sum -c - \
  && chmod +x /usr/local/bin/yt-dlp

# Compiled deps + native matrix module from the builder (same glibc/Node ABI).
COPY --from=builder /app/node_modules ./node_modules
# Built .node + empty index.d.ts from the builder, then the committed JS loader
# wrapper (index.js + package.json) from context — native-binding.ts requires
# "../../npm/index.js" at runtime, and `napi build` does not emit it.
COPY --from=builder /app/npm ./npm
COPY npm/index.js npm/package.json ./npm/

# Compiled app (tsc → dist/ in the builder, type-checked by the same pass; source
# maps map stack traces back to the .ts sources) + manifests ("type": "module"
# makes dist/*.js ESM; lockfile kept for parity).
COPY package.json pnpm-lock.yaml ./
COPY --from=builder /app/dist ./dist

# First-run seeding templates (ARCHITECTURE.md §4): seedWorkspace/seedFeatureSkills
# resolve <cwd>/templates at runtime. Without this, seeding is a silent no-op in
# the container and a fresh workspace (e.g. a new [agents.*] root) never gets its
# AGENTS.md/SOUL.md/skills — the agent falls back to the fallback prompt.
COPY templates ./templates

# Fetched GLM-5.1 tokenizer + its MIT LICENSE/README, from the builder. Path-stable
# at /app/native/assets/glm-5.1/ so `[tokenizer].glm_tokenizer_path` resolves under
# the runtime CWD when a `glm` selection is active (inert under the gpt default).
COPY --from=builder /app/native/assets ./native/assets

# Baked config: shipped defaults + the container-infrastructure overlay. The
# operator's identity config (config/90-local.toml — models/matrix/captioning)
# is bind-mounted in by docker-compose. Lexicographic merge:
#   00-defaults.toml < 90-local.toml(mounted) < 95-docker.toml
COPY config/00-defaults.toml ./config/00-defaults.toml
COPY docker/95-docker.toml ./config/95-docker.toml

# No USER directive: the runtime user is set by docker-compose (`user:
# "${MIKUSWARM_UID}:${MIKUSWARM_GID}"` + `group_add: ${DOCKER_GID}` for the mounted
# docker socket), so files written into the binds (./var, ./workspaces/miku,
# ./debug) are host-user-owned and the sandbox container — which runs as the
# agent's own uid:gid via process.getuid() — aligns automatically. The image
# needs no writable paths of its own (all state lives under the binds; HOME is
# pointed at /tmp by compose since the arbitrary uid has no passwd entry).
# Build revision for the model behaviour page's code-change markers (spec
# REFUSAL-HANDLING §12.4): pass `--build-arg MIKUSWARM_BUILD_REVISION=<commit>`;
# the snapshot records "<package version>+<revision>" ("unknown" when not passed).
# Declared last so changing it does not invalidate the cached layers above.
ARG MIKUSWARM_BUILD_REVISION=unknown
ENV MIKUSWARM_BUILD_REVISION=${MIKUSWARM_BUILD_REVISION}

ENTRYPOINT ["tini", "--"]
CMD ["node", "--enable-source-maps", "dist/index.js"]
