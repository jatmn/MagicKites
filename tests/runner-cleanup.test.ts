import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const cleanupScript = resolve(import.meta.dir, "../runner/cleanup-job.sh");
const telemetryScript = resolve(import.meta.dir, "../runner/telemetry.sh");
const preExitHook = resolve(import.meta.dir, "../runner/hooks/pre-exit");
const environmentHook = resolve(import.meta.dir, "../runner/hooks/environment");

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0).reverse()) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createSandbox() {
  const root = mkdtempSync(join(tmpdir(), "runner-cleanup-"));
  tempDirs.push(root);
  const builds = join(root, "builds");
  const tmp = join(root, "tmp");
  const jobTmp = join(tmp, "job");
  const sysTmp = join(root, "sys-tmp");
  const home = join(root, "home");
  const state = join(root, "telemetry");
  const toolchain = join(root, "preinstalled-toolchain");
  for (const dir of [builds, jobTmp, sysTmp, home, state, toolchain]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(toolchain, "bun"), "preinstalled-binary");
  return { root, builds, tmp, jobTmp, sysTmp, home, state, toolchain };
}

function runCleanup(args: string[], env: Record<string, string>) {
  return Bun.spawnSync(["/bin/sh", cleanupScript, ...args], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
}

test("post-job cleanup wipes build checkout (including read-only files), job tmp, and workspace caches without touching preinstalled files or mirror dir", () => {
  const box = createSandbox();
  const checkout = join(box.builds, "org", "repo");
  const readonlyDir = join(checkout, "readonly-mod");
  mkdirSync(readonlyDir, { recursive: true });
  writeFileSync(join(readonlyDir, "artifact.bin"), "x".repeat(64 * 1024));
  chmodSync(join(readonlyDir, "artifact.bin"), 0o444);
  chmodSync(readonlyDir, 0o555);

  writeFileSync(join(box.jobTmp, "scratch.tmp"), "y".repeat(32 * 1024));
  writeFileSync(join(box.sysTmp, "owned.tmp"), "z".repeat(16 * 1024));

  const npmCache = join(box.home, ".npm");
  const goModCache = join(box.home, "go", "pkg", "mod");
  const dotCache = join(box.home, ".cache", "bun");
  const gitMirrors = join(box.home, "git-mirrors");
  for (const dir of [npmCache, goModCache, dotCache, gitMirrors]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(npmCache, "pkg.tgz"), "n".repeat(16 * 1024));
  writeFileSync(join(goModCache, "mod.zip"), "g".repeat(16 * 1024));
  chmodSync(join(goModCache, "mod.zip"), 0o444);
  writeFileSync(join(dotCache, "bun.bin"), "b".repeat(16 * 1024));
  writeFileSync(join(gitMirrors, "repo.git"), "mirror-data");

  const res = runCleanup(["--post-job"], {
    HOME: box.home,
    BK_BUNNY_TELEMETRY_STATE: box.state,
    BK_BUNNY_BUILDS_DIR: box.builds,
    BK_BUNNY_TMP_DIR: box.tmp,
    BK_BUNNY_JOB_TMP_DIR: box.jobTmp,
    BK_BUNNY_SYSTEM_TMP_DIR: box.sysTmp,
    BK_BUNNY_CHECKOUT: "mirror",
    BUILDKITE_BUILD_CHECKOUT_PATH: checkout,
  });
  expect(res.exitCode).toBe(0);

  // Build checkout, job tmp, owned /tmp, and workspace caches are wiped.
  expect(existsSync(checkout)).toBe(false);
  expect(existsSync(join(box.jobTmp, "scratch.tmp"))).toBe(false);
  expect(existsSync(join(box.sysTmp, "owned.tmp"))).toBe(false);
  expect(existsSync(join(npmCache, "pkg.tgz"))).toBe(false);
  expect(existsSync(join(goModCache, "mod.zip"))).toBe(false);
  expect(existsSync(join(dotCache, "bun.bin"))).toBe(false);

  // Preinstalled layer and opted-in git mirror stay intact.
  expect(readFileSync(join(box.toolchain, "bun"), "utf8")).toBe(
    "preinstalled-binary",
  );
  expect(readFileSync(join(gitMirrors, "repo.git"), "utf8")).toBe(
    "mirror-data",
  );

  // Cleanup state records ok outcome and post-cleanup byte count.
  const stateText = readFileSync(join(box.state, "cleanup.state"), "utf8");
  expect(stateText).toContain("outcome=ok");
  expect(stateText).toMatch(/post_cleanup_bytes=\d+/);
  expect(stateText).toMatch(/ephemeral_used_bytes=\d+/);
  expect(stateText).toContain("disk_guard=ok");
});

test("post-job cleanup lets Buildkite finish its pre-exit wrapper while removing other job files", () => {
  const box = createSandbox();
  const active = mkdtempSync(join(box.jobTmp, "tmp."));
  const wrapper = join(active, "buildkite-agent-hook-wrapper123");
  const stale = join(box.jobTmp, "tmp.previous");
  mkdirSync(wrapper);
  mkdirSync(join(stale, "buildkite-agent-hook-wrapper456"), {
    recursive: true,
  });
  writeFileSync(join(wrapper, "hook-before-env"), "before");
  writeFileSync(join(active, ".scratch"), "job data");
  writeFileSync(join(box.jobTmp, "scratch.tmp"), "job data");

  const result = runCleanup(["--post-job"], {
    HOME: box.home,
    TMPDIR: `${active}/`,
    BK_BUNNY_TELEMETRY_STATE: box.state,
    BK_BUNNY_BUILDS_DIR: box.builds,
    BK_BUNNY_TMP_DIR: box.tmp,
    BK_BUNNY_JOB_TMP_DIR: box.jobTmp,
    BK_BUNNY_SYSTEM_TMP_DIR: box.sysTmp,
  });
  expect(result.exitCode).toBe(0);
  writeFileSync(join(wrapper, "hook-after-env"), "after");
  expect(readFileSync(join(wrapper, "hook-before-env"), "utf8")).toBe("before");
  expect(existsSync(join(active, ".scratch"))).toBe(false);
  expect(existsSync(join(box.jobTmp, "scratch.tmp"))).toBe(false);
  expect(existsSync(stale)).toBe(false);
});

test("pre-job ephemeral usage guard cleans recoverable leftovers and refuses jobs when usage stays at or above 90%", () => {
  const box = createSandbox();
  // Seed 200 KiB in builds and set a 200 KiB limit -> >=90%, so emergency cleanup clears it!
  writeFileSync(join(box.builds, "leftover.bin"), "x".repeat(200 * 1024));
  const recovered = runCleanup(["--pre-job"], {
    HOME: box.home,
    BK_BUNNY_TELEMETRY_STATE: box.state,
    BK_BUNNY_BUILDS_DIR: box.builds,
    BK_BUNNY_TMP_DIR: box.tmp,
    BK_BUNNY_JOB_TMP_DIR: box.jobTmp,
    BK_BUNNY_SYSTEM_TMP_DIR: box.sysTmp,
    BK_BUNNY_EPHEMERAL_LIMIT_BYTES: String(200 * 1024),
  });
  expect(recovered.exitCode).toBe(0);
  expect(existsSync(join(box.builds, "leftover.bin"))).toBe(false);

  // Seed unrecoverable usage in mirror directory (kept when BK_BUNNY_CHECKOUT=mirror) above 90% of tiny test cap -> refuses job!
  const mirrors = join(box.home, "git-mirrors");
  mkdirSync(mirrors, { recursive: true });
  writeFileSync(join(mirrors, "huge.pack"), "m".repeat(120 * 1024));
  const refused = runCleanup(["--pre-job"], {
    HOME: box.home,
    BK_BUNNY_TELEMETRY_STATE: box.state,
    BK_BUNNY_BUILDS_DIR: box.builds,
    BK_BUNNY_TMP_DIR: box.tmp,
    BK_BUNNY_JOB_TMP_DIR: box.jobTmp,
    BK_BUNNY_SYSTEM_TMP_DIR: box.sysTmp,
    BK_BUNNY_CHECKOUT: "mirror",
    BK_BUNNY_EPHEMERAL_LIMIT_BYTES: String(100 * 1024),
  });
  expect(refused.exitCode).toBe(1);
  expect(refused.stderr.toString()).toContain(
    "refusing job to avoid pod eviction",
  );
  expect(readFileSync(join(box.state, "cleanup.state"), "utf8")).toContain(
    "disk_guard=exceeded",
  );
});

test("telemetry reporter includes cleanupOutcome, postCleanupBytes, and ephemeralUsedBytes after post-job cleanup", async () => {
  const box = createSandbox();
  const reports: unknown[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      reports.push(await request.json());
      return new Response(null, { status: 204 });
    },
  });
  try {
    const clean = runCleanup(["--post-job"], {
      HOME: box.home,
      BK_BUNNY_TELEMETRY_STATE: box.state,
      BK_BUNNY_BUILDS_DIR: box.builds,
      BK_BUNNY_TMP_DIR: box.tmp,
      BK_BUNNY_JOB_TMP_DIR: box.jobTmp,
      BK_BUNNY_SYSTEM_TMP_DIR: box.sysTmp,
    });
    expect(clean.exitCode).toBe(0);

    const proc = Bun.spawn(["/bin/sh", telemetryScript], {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        BK_BUNNY_TELEMETRY_URL: `http://127.0.0.1:${server.port}/v1/telemetry`,
        BK_BUNNY_TELEMETRY_TOKEN: "A".repeat(43),
        BUNNYNET_MC_PODID: "pod-clean-1",
        BK_BUNNY_TELEMETRY_STATE: box.state,
        BK_BUNNY_TELEMETRY_CGROUP: join(box.root, "no-cgroup"),
        BK_BUNNY_TELEMETRY_PROC: join(box.root, "no-proc"),
        BK_BUNNY_TELEMETRY_BUILDS: box.builds,
        BK_BUNNY_TELEMETRY_ROUNDS: "1",
        BK_BUNNY_TELEMETRY_INTERVAL: "0",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await proc.exited).toBe(0);
    expect(reports).toHaveLength(1);
    const report = reports[0] as {
      sample: {
        cleanupOutcome?: string;
        postCleanupBytes?: number;
        ephemeralUsedBytes?: number;
      };
    };
    expect(report.sample.cleanupOutcome).toBe("ok");
    expect(typeof report.sample.postCleanupBytes).toBe("number");
    expect(typeof report.sample.ephemeralUsedBytes).toBe("number");
  } finally {
    server.stop(true);
  }
});

test("global pre-exit and environment hooks wire bunny-cleanup-job cleanly", () => {
  expect(readFileSync(preExitHook, "utf8")).toContain(
    "/usr/local/bin/bunny-cleanup-job --post-job",
  );
  expect(readFileSync(environmentHook, "utf8")).toContain(
    "/usr/local/bin/bunny-cleanup-job --pre-job",
  );
});

test("pre-job guard counts installed toolchains and plugins and post-job cleanup keeps them", () => {
  const box = createSandbox();
  // Bunny counts these writes toward the 10 GiB disk. 60 KiB in each of the four install dirs crosses
  // 90% of a 260 KiB cap only when all four are measured.
  const installs = {
    RUSTUP_HOME: join(box.home, ".rustup"),
    MISE_DATA_DIR: join(box.home, ".local", "share", "mise"),
    RUNNER_TOOL_CACHE: join(box.root, "hostedtoolcache"),
    BUILDKITE_PLUGINS_PATH: join(box.root, "plugins"),
  };
  for (const dir of Object.values(installs)) {
    mkdirSync(join(dir, "toolchain"), { recursive: true });
    writeFileSync(join(dir, "toolchain", "bin"), "t".repeat(60 * 1024));
  }
  const env = {
    HOME: box.home,
    BK_BUNNY_TELEMETRY_STATE: box.state,
    BK_BUNNY_BUILDS_DIR: box.builds,
    BK_BUNNY_TMP_DIR: box.tmp,
    BK_BUNNY_JOB_TMP_DIR: box.jobTmp,
    BK_BUNNY_SYSTEM_TMP_DIR: box.sysTmp,
    BK_BUNNY_EPHEMERAL_LIMIT_BYTES: String(260 * 1024),
    ...installs,
  };

  const cleaned = runCleanup(["--post-job"], env);
  expect(cleaned.exitCode).toBe(0);
  for (const dir of Object.values(installs)) {
    expect(existsSync(join(dir, "toolchain", "bin"))).toBe(true);
  }

  const refused = runCleanup(["--pre-job"], env);
  expect(refused.exitCode).toBe(1);
  expect(refused.stderr.toString()).toContain(
    "refusing job to avoid pod eviction",
  );
});

test("measure_ephemeral_bytes counts /tmp by default even when BK_BUNNY_SYSTEM_TMP_DIR is unset", () => {
  const box = createSandbox();
  const fakeBin = join(box.root, "fake-bin");
  const duLog = join(box.root, "du-paths.log");
  mkdirSync(fakeBin, { recursive: true });
  // Intercept `du` calls inside the scratch PATH so we verify `/tmp` is measured without writing to host `/tmp`.
  const duStub = join(fakeBin, "du");
  writeFileSync(
    duStub,
    `#!/bin/sh\nfor arg in "$@"; do case "$arg" in -*) ;; *) printf '%s\\n' "$arg" >> "${duLog}" ;; esac; done\nprintf '0\\t/stub\\n'\n`,
  );
  chmodSync(duStub, 0o755);

  const res = runCleanup(["--pre-job"], {
    PATH: `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    HOME: box.home,
    BK_BUNNY_TELEMETRY_STATE: box.state,
    BK_BUNNY_BUILDS_DIR: box.builds,
    BK_BUNNY_TMP_DIR: box.tmp,
    BK_BUNNY_JOB_TMP_DIR: box.jobTmp,
    // Intentionally omit BK_BUNNY_SYSTEM_TMP_DIR so cleanup-job.sh uses its default `/tmp`.
  });
  expect(res.exitCode).toBe(0);
  const measuredPaths = readFileSync(duLog, "utf8").trim().split("\n");
  expect(measuredPaths).toContain("/tmp");
});
