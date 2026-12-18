# Build from the repository root:
#   docker buildx build --platform linux/amd64 -f apps/manager/Dockerfile .
FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS web-build

WORKDIR /src
COPY apps/web/package.json apps/web/bun.lock apps/web/
RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun install --cwd apps/web --frozen-lockfile --production
# Copy only the runtime modules outside apps/web that Bun bundles into the dashboard
# so unrelated server/control changes keep this stage cached.
COPY packages/control/activity/policy.ts packages/control/activity/policy.ts
COPY packages/control/budget/bunny-rates.ts packages/control/budget/bunny-rates.ts
COPY packages/control/store/runner-resources.ts packages/control/store/runner-resources.ts
COPY packages/metrics/analytics.ts packages/metrics/analytics.ts
COPY apps/manager/auth/grants.ts apps/manager/auth/grants.ts
COPY apps/manager/fleet/maintenance-preview.ts apps/manager/fleet/maintenance-preview.ts
COPY apps/web apps/web
RUN bun apps/web/build.ts /out/web \
    && find /out/web -type d -exec chmod 0755 {} + \
    && find /out/web -type f -exec chmod 0444 {} +

FROM oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS server-build

WORKDIR /src
COPY LICENSE.md /out/doc/magickites/LICENSE.md
RUN chmod 0755 /out /out/doc /out/doc/magickites && chmod 0444 /out/doc/magickites/LICENSE.md
COPY packages/control/store/package.json packages/control/store/bun.lock packages/control/store/
RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun install --cwd packages/control/store --frozen-lockfile --production
# The server imports most packages; node_modules stay out through the .dockerignore.
COPY packages packages
COPY apps/manager/auth apps/manager/auth
COPY apps/manager/fleet apps/manager/fleet
COPY apps/manager/server apps/manager/server
RUN bun build apps/manager/server/main.ts --target bun --minify --keep-names --outfile /out/app/server.js \
    && chmod 0755 /out/app \
    && chmod 0444 /out/app/server.js

FROM oven/bun:1.5.0-distroless@sha256:68cb4fac8a13b70a8f4921ef471fef7978959debf5b7381210665a873b354df2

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
