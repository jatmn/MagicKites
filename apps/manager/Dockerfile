# Build from the repository root:
#   docker buildx build --platform linux/amd64 -f apps/manager/Dockerfile .
FROM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4 AS web-build

WORKDIR /src
COPY apps/web/package.json apps/web/bun.lock apps/web/
RUN --mount=type=cache,target=/root/.bun/install/cache \
    cd apps/web && bun install --frozen-lockfile --production
COPY packages packages
COPY apps/manager/fleet apps/manager/fleet
COPY apps/web apps/web
RUN bun apps/web/build.ts /out/web \
    && find /out/web -type d -exec chmod 0755 {} + \
    && find /out/web -type f -exec chmod 0444 {} +

FROM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4 AS server-build

WORKDIR /src
COPY packages/control/store/package.json packages/control/store/bun.lock packages/control/store/
RUN --mount=type=cache,target=/root/.bun/install/cache \
    cd packages/control/store && bun install --frozen-lockfile --production
# The server imports most packages; node_modules stay out through the .dockerignore.
COPY packages packages
COPY apps/manager/auth apps/manager/auth
COPY apps/manager/fleet apps/manager/fleet
COPY apps/manager/server apps/manager/server
COPY LICENSE.md /out/doc/magickites/LICENSE.md
RUN bun build apps/manager/server/main.ts --target bun --outfile /out/app/server.js \
    && chmod 0755 /out/app /out/doc /out/doc/magickites \
    && chmod 0444 /out/app/server.js /out/doc/magickites/LICENSE.md

FROM oven/bun:1.4.4-distroless@sha256:153a951ae40106e125898103e6e990ee0f38e6aee7f561029e26cf9fbed23470

COPY --from=server-build /out/app /app
COPY --from=web-build /out/web /app/web
COPY --from=server-build /out/doc/magickites /usr/share/doc/magickites

ARG MANAGER_RELEASE=dev
LABEL org.opencontainers.image.version="${MANAGER_RELEASE}"
# The update check compares this with the latest published release.
ENV BK_BUNNY_MANAGER_RELEASE=${MANAGER_RELEASE} \
    NODE_ENV=production \
    PORT=3000 \
    MANAGER_ASSETS_DIR=/app/web
USER 65532:65532
EXPOSE 3000
ENTRYPOINT ["bun", "/app/server.js"]
