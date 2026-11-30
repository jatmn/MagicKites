# Build from the repository root:
#   docker buildx build --platform linux/amd64 -f apps/manager/Dockerfile .
FROM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4 AS build

WORKDIR /src
COPY packages/control/store/package.json packages/control/store/bun.lock packages/control/store/
RUN cd packages/control/store && bun install --frozen-lockfile --production
COPY apps/web/package.json apps/web/bun.lock apps/web/
RUN cd apps/web && bun install --frozen-lockfile --production
# The server imports most packages; node_modules stay out through the .dockerignore.
COPY packages packages
COPY apps/manager/auth apps/manager/auth
COPY apps/manager/fleet apps/manager/fleet
COPY apps/manager/server apps/manager/server
COPY apps/web apps/web
# One bundle for the server and content-hashed files for the UI.
RUN bun apps/web/build.ts /out/web \
    && bun build apps/manager/server/main.ts --target bun --outfile /out/server.js

FROM oven/bun:1.4.4-distroless@sha256:153a951ae40106e125898103e6e990ee0f38e6aee7f561029e26cf9fbed23470

ARG MANAGER_RELEASE=dev
LABEL org.opencontainers.image.version="${MANAGER_RELEASE}"
# The update check compares this with the latest published release.
ENV BK_BUNNY_MANAGER_RELEASE=${MANAGER_RELEASE}

COPY --from=build --chmod=0444 /out/server.js /app/server.js
COPY --from=build --chmod=0444 /out/web /app/web
COPY --chmod=0444 LICENSE.md /usr/share/doc/magickites/LICENSE.md

ENV NODE_ENV=production PORT=3000 MANAGER_ASSETS_DIR=/app/web
USER 65532:65532
EXPOSE 3000
ENTRYPOINT ["bun", "/app/server.js"]
