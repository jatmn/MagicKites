import { hostname } from "node:os";
import { createApiUsage } from "../../../packages/control/store/api-usage.ts";
import { BunnyControlStore } from "../../../packages/control/store/bunny.ts";
import {
  BunnyClient,
  BunnyWriteClient,
} from "../../../packages/providers/bunny.ts";
import {
  BootstrapExhaustedError,
  bootstrapWithBackoff,
  createStartingHandler,
  loadAssets,
} from "./app.ts";
import { ConfigError, readConfig, type ManagerConfig } from "./config.ts";
import { buildkiteProviders, createManager } from "./manager.ts";

// Events carry names and counts only, never request data or provider bodies.
function log(
  event: string,
  detail: Record<string, string | number> = {},
): void {
  const line = JSON.stringify({
    time: new Date().toISOString(),
    event,
    ...detail,
  });
  if (detail.level === "error") console.error(line);
  else if (detail.level === "warn") console.warn(line);
  else console.log(line);
}

let config: ManagerConfig;
try {
  config = readConfig(process.env);
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  console.error(`manager: ${error.message}`);
  process.exit(64);
}

// Open the HTTP listener before database bootstrap so probes and browsers get
// immediate 503 "starting" answers while the database connection retries.
let databaseFailed = false;
const starting = createStartingHandler(
  config.publicUrl,
  () => databaseFailed,
  config.extraHosts,
);
let stopUsage: (() => Promise<void>) | undefined;
let activeManager: ReturnType<typeof createManager> | null = null;

const server = Bun.serve({
  port: config.port,
  maxRequestBodySize: 64 * 1024,
  // Longer than the fleet reader's response budget, so a slow read still answers.
  idleTimeout: 30,
  fetch: (request, server) =>
    activeManager
      ? activeManager.app(
          request,
          server.requestIP(request)?.address ?? "unknown",
        )
      : starting(request),
});
log("listening", {
  port: config.port,
  writes: config.writesEnabled ? "on" : "off",
  status: "starting",
});
for (const variable of config.deprecatedVariables ?? []) {
  log("deprecated-variable", {
    level: "warn",
    variable,
    message: `${variable} is deprecated and ignored: every pool runs the shared runner image. Remove it; a later release drops it.`,
  });
}

const assets = await loadAssets(config.assetsDirectory);
const bootstrapAbort = new AbortController();

const rawMaxWaitMs = process.env.BUNNY_BOOTSTRAP_MAX_WAIT_MS?.trim();
const parsedMaxWaitMs =
  rawMaxWaitMs && /^\d+$/.test(rawMaxWaitMs) ? Number(rawMaxWaitMs) : undefined;
const maxBootstrapWaitMs =
  parsedMaxWaitMs &&
  Number.isSafeInteger(parsedMaxWaitMs) &&
  parsedMaxWaitMs >= 1_000
    ? parsedMaxWaitMs
    : 10 * 60 * 1_000;

void (async () => {
  let store: BunnyControlStore | null;
  try {
    store = await bootstrapWithBackoff(
      () =>
        BunnyControlStore.open({
          url: config.databaseUrl,
          authToken: config.databaseAuthToken,
        }),
      {
        signal: bootstrapAbort.signal,
        maxWaitMs: maxBootstrapWaitMs,
        onRetry: (attempt, delayMs) => {
          databaseFailed = true;
          // Database errors can carry connection details, so report only the attempt and backoff.
          log("database-unavailable", {
            level: "warn",
            attempt,
            retryInMs: delayMs,
          });
        },
      },
    );
  } catch (error) {
    if (bootstrapAbort.signal.aborted) return;
    log("database-unavailable", {
      level: "error",
      reason: "bootstrap-timeout",
      attempts: error instanceof BootstrapExhaustedError ? error.attempts : 0,
      maxWaitMs: maxBootstrapWaitMs,
    });
    await server.stop(true).catch(() => {});
    process.exit(1);
  }
  if (!store || bootstrapAbort.signal.aborted) return;

  const usage = createApiUsage(store);
  const bunnyCredentials = {
    accessKey: config.bunnyApiKey,
    meter: usage.client("Bunny"),
  };
  const manager = createManager({
    config,
    store,
    bunny: new BunnyClient(bunnyCredentials),
    bunnyWrite: new BunnyWriteClient(bunnyCredentials),
    ...buildkiteProviders(config, usage.client("Buildkite")),
    assets,
    holderId: `${process.env.BUNNYNET_MC_PODID || hostname()}:${crypto.randomUUID()}`,
    log,
  });
  activeManager = manager;
  const flush = () =>
    usage.flush().catch(() => log("api-usage-save-failed", { level: "warn" }));
  const timer = setInterval(flush, 15_000);
  stopUsage = () => {
    clearInterval(timer);
    return flush();
  };
  // The dashboard remains available when Bunny's app inventory is down or the key is mis-scoped.
  void manager.checkInventoryAtStartup();
  void manager.checkJobsAtStartup();
  manager.lease.start(() => {
    log("incompatible-migration-history");
    process.exit(1);
  });
  manager.pump.start();
  manager.loop.start();
  manager.releaseWatcher.start();
  log("database-ready", { port: config.port });
})();

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log("stopping", { signal });
  bootstrapAbort.abort();
  const manager = activeManager;
  if (manager) {
    // Release the lease first so a slow request can't delay the replacement
    // manager, then give in-flight reads part of Bunny's 30-second grace period.
    // Give the pass and the operation step in flight a bounded wait, so the
    // lease is released well inside Bunny's 30-second grace period. A step cut
    // short leaves its intent recorded for the next holder to read back.
    manager.releaseWatcher.stop();
    await manager.loop.stop(5_000).catch(() => log("loop-stop-failed"));
    await manager.pump.stop(12_000).catch(() => log("pump-stop-failed"));
    await manager.lease.stop().catch(() => log("lease-release-failed"));
  }
  const drained = await Promise.race([
    server.stop().then(() => true),
    new Promise<false>((resolve) => setTimeout(resolve, 8_000, false)),
  ]);
  if (!drained) await server.stop(true);
  if (stopUsage)
    await Promise.race([
      stopUsage(),
      new Promise((resolve) => setTimeout(resolve, 2_000)),
    ]);
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
