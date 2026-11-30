import { hostname } from "node:os";
import { BunnyControlStore } from "../../../packages/control/store/bunny.ts";
import { BuildkiteReadClient, BuildkiteWriteClient } from "../../../packages/providers/buildkite.ts";
import { BuildkiteUpgradeSmoke } from "../../../packages/providers/upgrade-smoke.ts";
import { BunnyClient, BunnyWriteClient } from "../../../packages/providers/bunny.ts";
import { loadAssets } from "./app.ts";
import { ConfigError, readConfig, type ManagerConfig } from "./config.ts";
import { createManager } from "./manager.ts";

// Events carry names and counts only, never request data or provider bodies.
function log(event: string, detail: Record<string, string | number> = {}): void {
  const line = JSON.stringify({ time: new Date().toISOString(), event, ...detail });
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

let store: BunnyControlStore;
try {
  store = await BunnyControlStore.open({ url: config.databaseUrl, authToken: config.databaseAuthToken });
} catch {
  // Database errors can carry connection details, so report only the failure.
  log("database-unavailable");
  process.exit(1);
}
const buildkiteCredentials = { organization: config.buildkiteOrg, token: config.buildkiteApiToken };
const { app, lease, pump, loop, releaseWatcher, checkInventoryAtStartup } = createManager({
  config,
  store,
  bunny: new BunnyClient({ accessKey: config.bunnyApiKey }),
  buildkite: new BuildkiteReadClient(buildkiteCredentials),
  bunnyWrite: new BunnyWriteClient({ accessKey: config.bunnyApiKey }),
  buildkiteWrite: new BuildkiteWriteClient(buildkiteCredentials),
  upgradeSmoke: config.upgradeSmokePipeline
    ? new BuildkiteUpgradeSmoke({ ...buildkiteCredentials, pipeline: config.upgradeSmokePipeline }) : undefined,
  assets: await loadAssets(config.assetsDirectory),
  holderId: `${process.env.BUNNYNET_MC_PODID || hostname()}:${crypto.randomUUID()}`,
  log,
});
// The dashboard remains available when Bunny's app inventory is down or the key is mis-scoped.
void checkInventoryAtStartup();

const server = Bun.serve({
  port: config.port,
  maxRequestBodySize: 64 * 1024,
  // Longer than the fleet reader's response budget, so a slow read still answers.
  idleTimeout: 30,
  fetch: (request, server) => app(request, server.requestIP(request)?.address ?? "unknown"),
});
lease.start(() => {
  log("incompatible-migration-history");
  process.exit(1);
});
pump.start();
loop.start();
releaseWatcher.start();
log("listening", { port: config.port, writes: config.writesEnabled ? "on" : "off" });

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log("stopping", { signal });
  // Release the lease first so a slow request can't delay the replacement
  // manager, then give in-flight reads part of Bunny's 30-second grace period.
  // Give the pass and the operation step in flight a bounded wait, so the
  // lease is released well inside Bunny's 30-second grace period. A step cut
  // short leaves its intent recorded for the next holder to read back.
  releaseWatcher.stop();
  await loop.stop(5_000).catch(() => log("loop-stop-failed"));
  await pump.stop(12_000).catch(() => log("pump-stop-failed"));
  await lease.stop().catch(() => log("lease-release-failed"));
  const drained = await Promise.race([
    server.stop().then(() => true),
    new Promise<false>((resolve) => setTimeout(resolve, 8_000, false)),
  ]);
  if (!drained) await server.stop(true);
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
