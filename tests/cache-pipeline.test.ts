import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const pipeline = Bun.YAML.parse(
  readFileSync(
    new URL("../examples/cache/.buildkite/pipeline.yml", import.meta.url),
    "utf8",
  ),
) as {
  steps: { agents: { queue: string }; command: string }[];
};
const step = pipeline.steps[0]!;

// Run the example verbatim with local stand-ins. Failed restores leave partial files.
const standIns = `
git() { echo fixture; }
buildkite-agent() {
  local action=$2
  while [ "$1" != --name ]; do shift; done
  echo "$action $2"
  if [ "$action" = save ]; then return 1; fi
  if [ "$2" = web_dist ] && [ "$SCENARIO" = hit ]; then
    mkdir -p dist && echo cached >dist/index.html
  elif [ "$SCENARIO" = "$2" ]; then
    if [ "$2" = web_dist ]; then
      mkdir -p dist && echo partial >dist/index.html
    else
      mkdir -p .cache/bun && touch .cache/bun/partial
    fi
    return 1
  fi
}
bun() {
  echo "$1"
  if [ -f dist/index.html ] || [ -f .cache/bun/partial ]; then return 2; fi
  if [ "$1" = install ]; then mkdir -p .cache/bun; fi
  if [ "$SCENARIO" = build_failure ] && [ "$1" = run ]; then return 23; fi
  return 0
}
`;

test.each([
  ["no_store", 0, "install,run"],
  ["downloads_only", 0, "restore bun_downloads,install,save bun_downloads,run"],
  ["web_dist", 0, "restore web_dist,install,run"],
  ["bun_downloads", 0, "restore web_dist,restore bun_downloads,install,run"],
  [
    "miss",
    0,
    "restore web_dist,restore bun_downloads,install,save bun_downloads,run,save web_dist",
  ],
  ["hit", 0, "restore web_dist"],
  [
    "build_failure",
    23,
    "restore web_dist,restore bun_downloads,install,save bun_downloads,run",
  ],
] as const)("trusted cache pipeline handles %s", (scenario, status, calls) => {
  expect(step.agents.queue).toBe("trusted-cache");
  const cwd = mkdtempSync(join(tmpdir(), "cache-example-"));
  try {
    mkdirSync(join(cwd, "apps/web"), { recursive: true });
    const result = Bun.spawnSync(["bash", "-c", standIns + step.command], {
      cwd,
      env: {
        PATH: process.env.PATH,
        SCENARIO: scenario,
        BUILDKITE_COMMIT: "fixture",
        BUILDKITE_AGENT_CACHE_STORE_URL:
          scenario === "no_store" ? "" : "fixture",
        BK_BUNNY_CACHE_WEB_DIST: scenario === "downloads_only" ? "off" : "on",
      },
    });
    expect(result.exitCode).toBe(status);
    expect(result.stdout.toString().trim().split("\n")).toEqual(
      calls.split(","),
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
