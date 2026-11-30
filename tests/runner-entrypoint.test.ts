import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const wrapperSource = new URL("../runner/entrypoint.sh", import.meta.url);
let fixtureDir: string;
let wrapper: string;

beforeAll(() => {
  fixtureDir = mkdtempSync(join(tmpdir(), "runner-entrypoint-"));
  wrapper = join(fixtureDir, "entrypoint");
  const original = readFileSync(wrapperSource, "utf8");
  expect(original).toContain("$(</etc/buildkite-agent/runner-release)");
  expect(original).toContain("exec /usr/local/bin/buildkite-agent-entrypoint");

  // Substitute image-owned paths so the same wrapper can run on a host without Docker.
  writeFileSync(
    wrapper,
    original
      .replace("$(</etc/buildkite-agent/runner-release)", '$(<"$TEST_RUNNER_RELEASE_FILE")')
      .replace("exec /usr/local/bin/buildkite-agent-entrypoint", 'exec "$TEST_UPSTREAM_ENTRYPOINT"')
      .replace("/usr/local/bin/bunny-telemetry-reporter", '"$TEST_REPORTER"')
      .replace("mount=/sys/fs/cgroup", 'mount="$TEST_CGROUP_MOUNT"')
      .replaceAll("/proc/self/cgroup", '"$TEST_CGROUP_MEMBERSHIP"'),
  );
  const testBin = join(fixtureDir, "bin");
  mkdirSync(testBin);
  writeFileSync(join(testBin, "stat"), '#!/bin/sh\n[ "$TEST_CGROUP_MODE" != unavailable ] && printf "cgroup2fs\\n"\n', { mode: 0o755 });
  writeFileSync(join(testBin, "mktemp"), [
    "#!/bin/sh",
    'directory=$(command -p mktemp "$@") || exit 1',
    'touch "$directory/cgroup.procs" "$directory/cpu.max"',
    '[ "$TEST_CGROUP_MODE" = full ] && touch "$directory/memory.max"',
    'printf "%s\\n" "$directory"',
  ].join("\n"), { mode: 0o755 });
  writeFileSync(join(fixtureDir, "membership"), "0::/\n");
  writeFileSync(join(fixtureDir, "runner-release"), "0.1.0-pilot.1\n");
  // The fake reporter records that it started and whether it received the token.
  writeFileSync(join(fixtureDir, "reporter"), '#!/bin/sh\nprintf "token=%s\\n" "${BK_BUNNY_TELEMETRY_TOKEN-}" > "$TEST_REPORTER_LOG"\n', { mode: 0o755 });
  writeFileSync(
    join(fixtureDir, "upstream"),
    [
      "#!/bin/bash",
      'printf "name=%s\\n" "${BUILDKITE_AGENT_NAME-}"',
      'printf "tags=%s\\n" "${BUILDKITE_AGENT_TAGS-}"',
      'printf "spawn=%s\\n" "${BUILDKITE_AGENT_SPAWN-}"',
      'printf "spawn-per-cpu=%s\\n" "${BUILDKITE_AGENT_SPAWN_PER_CPU-}"',
      'printf "telemetry-token=%s\\n" "${BK_BUNNY_TELEMETRY_TOKEN-}"',
      'printf "arg=%s\\n" "$@"',
    ].join("\n"),
    { mode: 0o755 },
  );
});

afterAll(() => {
  if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
});

const credentials = {
  BUILDKITE_AGENT_TOKEN: "fixture-token",
  BUILDKITE_AGENT_QUEUE: "ci-linux",
};

function run(args: string[], env: Record<string, string> = {}, mode: "unavailable" | "full" | "cpu-only" = "unavailable") {
  const mount = mkdtempSync(join(fixtureDir, "cgroup-"));
  writeFileSync(join(mount, "cgroup.procs"), "");
  const result = Bun.spawnSync(["bash", wrapper, ...args], {
    env: {
      PATH: `${join(fixtureDir, "bin")}:${process.env.PATH}`,
      TEST_CGROUP_MOUNT: mount,
      TEST_CGROUP_MEMBERSHIP: join(fixtureDir, "membership"),
      TEST_CGROUP_MODE: mode,
      TEST_RUNNER_RELEASE_FILE: join(fixtureDir, "runner-release"),
      TEST_UPSTREAM_ENTRYPOINT: join(fixtureDir, "upstream"),
      TEST_REPORTER: join(fixtureDir, "reporter"),
      TEST_REPORTER_LOG: join(fixtureDir, "reporter.log"),
      ...env,
    },
  });
  const groups = readdirSync(mount, { withFileTypes: true }).filter((item) => item.isDirectory());
  const group = groups[0] && join(mount, groups[0].name);
  const limit = (file: string) => group && existsSync(join(group, file)) ? readFileSync(join(group, file), "utf8").trim() : undefined;
  return {
    limits: { cpu: limit("cpu.max"), memory: limit("memory.max"), pid: limit("cgroup.procs") },
    code: result.exitCode,
    out: result.stdout.toString(),
    error: result.stderr.toString(),
  };
}

test("passes inspection commands through without credentials", () => {
  const result = run(["--version"]);
  expect(result.code).toBe(0);
  expect(result.out).toContain("arg=--version\n");
});

test("rejects start without credentials before calling upstream", () => {
  const result = run(["start"]);
  expect(result.code).toBe(64);
  expect(result.out).toBe("");
  expect(result.error).toContain("BUILDKITE_AGENT_TOKEN BUILDKITE_AGENT_QUEUE");
});

test("forwards an exact name and appends Bunny and release tags", () => {
  const result = run(["start", "--debug"], {
    ...credentials,
    BUILDKITE_AGENT_NAME: "ci-linux-01",
    BUILDKITE_AGENT_TAGS: "trusted,pilot-runner=one",
    BUILDKITE_AGENT_SPAWN: "3",
    BUILDKITE_AGENT_SPAWN_PER_CPU: "2",
    BUNNYNET_MC_APPID: "123",
    BUNNYNET_MC_PODID: "pod-1",
    BUNNYNET_MC_REGION: "de",
  });
  expect(result.code).toBe(0);
  expect(result.out.trim().split("\n")).toEqual([
    "name=ci-linux-01",
    "tags=trusted,pilot-runner=one,bunny-app-id=123,bunny-pod-id=pod-1,bunny-region=de,runner-release=0.1.0-pilot.1",
    "spawn=1",
    "spawn-per-cpu=",
    "telemetry-token=",
    "arg=start",
    "arg=--debug",
  ]);
});

test("defaults the name and works without Bunny metadata", () => {
  const result = run(["start"], credentials);
  expect(result.code).toBe(0);
  expect(result.out).toContain("name=bunny-%random\n");
  expect(result.out).toContain("tags=runner-release=0.1.0-pilot.1\n");
});

test.each(["bunny-pod-id=hidden", "RUNNER-RELEASE=hidden", "queue=hidden", "x=bad=value"])(
  "rejects reserved or malformed user tags with a value-free diagnostic",
  (tags) => {
    const result = run(["start"], { ...credentials, BUILDKITE_AGENT_TAGS: tags });
    expect(result.code).toBe(64);
    expect(result.out).toBe("");
    expect(result.error).toContain("BUILDKITE_AGENT_TAGS");
    expect(result.error).not.toContain(tags);
    expect(result.error).not.toContain(credentials.BUILDKITE_AGENT_TOKEN);
  },
);

test("rejects Bunny metadata containing tag delimiters", () => {
  const result = run(["start"], { ...credentials, BUNNYNET_MC_REGION: "de,queue=other" });
  expect(result.code).toBe(64);
  expect(result.out).toBe("");
  expect(result.error).toContain("BUNNYNET_MC_REGION");
  expect(result.error).not.toContain("queue=other");
});

test("starts the telemetry reporter only when the manager set it up, and keeps the token from the agent", async () => {
  const log = join(fixtureDir, "reporter.log");
  rmSync(log, { force: true });
  const telemetry = { BK_BUNNY_TELEMETRY_URL: "https://ci-admin.example.test/v1/telemetry", BK_BUNNY_TELEMETRY_TOKEN: "fixture-telemetry-token" };
  const withoutPod = run(["start"], { ...credentials, ...telemetry });
  expect(withoutPod.out).toContain("telemetry-token=\n");
  await Bun.sleep(100);
  expect(existsSync(log)).toBe(false);

  const started = run(["start"], { ...credentials, ...telemetry, BUNNYNET_MC_PODID: "pod-1" });
  expect(started.code).toBe(0);
  expect(started.out).toContain("telemetry-token=\n");
  for (let n = 0; n < 20 && !existsSync(log); n++) await Bun.sleep(50);
  expect(readFileSync(log, "utf8")).toBe("token=fixture-telemetry-token\n");
});

test.each(["1", "500", "1000", "3999"])("keeps one agent per pod within a CPU limit of %s millicores", (cpu) => {
  const result = run(["start"], { ...credentials, BK_BUNNY_JOB_CPU_MILLIS: cpu, BUILDKITE_AGENT_SPAWN: "8" });
  expect(result.code).toBe(0);
  expect(result.out).toContain("spawn=1\n");
  expect(result.error).toContain("configured native job CPU limit could not be enforced");
  expect(result.error).not.toContain("configured native job memory limit");
});

test("puts the agent and its native job descendants in a child with both requested limits", () => {
  const result = run(["start"], { ...credentials, BK_BUNNY_JOB_CPU_MILLIS: "1500", BK_BUNNY_JOB_MEMORY_MIB: "512" }, "full");
  expect(result.code).toBe(0);
  expect(result.error).toBe("");
  expect(result.limits).toEqual({ cpu: `${1_500 * 1_000} ${1_000 ** 2}`, memory: String(512 * 2 ** 20), pid: expect.stringMatching(/^\d+$/) });
});

test("warns only for the unavailable controller when runtime support is partial", () => {
  const result = run(["start"], { ...credentials, BK_BUNNY_JOB_CPU_MILLIS: "250", BK_BUNNY_JOB_MEMORY_MIB: "128" }, "cpu-only");
  expect(result.code).toBe(0);
  expect(result.error).toContain("configured native job memory limit could not be enforced");
  expect(result.error).not.toContain("configured native job CPU limit");
  expect(result.limits.cpu).toBe(`${250 * 1_000} ${1_000 ** 2}`);
});

test("rejects malformed resource settings and skips enforcement for help", () => {
  const env = { ...credentials, BK_BUNNY_JOB_MEMORY_MIB: "invalid-fixture" };
  const started = run(["start"], env);
  expect(started.code).toBe(64);
  expect(started.error).toContain("memory limit in MiB must be a positive whole number");
  expect(started.error).not.toContain(env.BK_BUNNY_JOB_MEMORY_MIB);
  const help = run(["start", "--help"], env);
  expect(help.code).toBe(0);
  expect(help.error).toBe("");
  expect(help.out).toContain("arg=--help\n");
});
