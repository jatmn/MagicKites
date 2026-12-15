import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const wrapperSource = new URL("../runner/entrypoint.sh", import.meta.url);
const bootstrapSource = new URL("../runner/bootstrap.sh", import.meta.url);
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
  writeFileSync(join(fixtureDir, "bootstrap"), readFileSync(bootstrapSource, "utf8")
    .replace(/^job_tmp_root=.*$/m, 'job_tmp_root="$TEST_JOB_TMP/job"')
    .replace('exec /usr/local/bin/buildkite-agent bootstrap', 'exec "$TEST_JOB_PAYLOAD" bootstrap'));
  writeFileSync(join(fixtureDir, "job-payload"), [
    "#!/bin/bash",
    'printf "job=%s\\n" "$$"',
    'printf "job-cpu-cgroup=%s\\n" "${BK_BUNNY_JOB_CPU_CGROUP-}"',
    'printf "job-arg=%s\\n" "$@"',
  ].join("\n"), { mode: 0o755 });
  const testBin = join(fixtureDir, "bin");
  mkdirSync(testBin);
  writeFileSync(join(testBin, "stat"), '#!/bin/sh\n[ "$TEST_CGROUP_MODE" != unavailable ] && printf "cgroup2fs\\n"\n', { mode: 0o755 });
  writeFileSync(join(testBin, "mktemp"), [
    "#!/bin/sh",
    'directory=$(command -p mktemp "$@") || exit 1',
    'touch "$directory/cgroup.procs" "$directory/cpu.max"',
    '[ "$TEST_CGROUP_MODE" = full ] && touch "$directory/memory.max" "$directory/memory.oom.group"',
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
      'if [[ ${BK_BUNNY_CHECKOUT-} == mirror ]]; then',
      '    printf "clone=%s\\nmirror=%s\\nfetch=%s\\n" "$BUILDKITE_GIT_CLONE_FLAGS" "$BUILDKITE_GIT_CLONE_MIRROR_FLAGS" "$BUILDKITE_GIT_FETCH_FLAGS"',
      'fi',
      'if [[ ${TEST_RUN_JOB-} ]]; then',
      '    printf "agent=%s\\n" "$$"',
      '    printf "agent-job-cpu-cgroup=%s\\n" "${BK_BUNNY_JOB_CPU_CGROUP-}"',
      '    prefix="/usr/local/bin/bunny-buildkite-bootstrap --job-cgroup "',
      '    supervisor="/usr/local/bin/bunny-supervise-bootstrap "',
      '    launch=${BUILDKITE_BOOTSTRAP_SCRIPT_PATH-}',
      '    if [[ $launch == "$supervisor"* ]]; then launch=$prefix${launch#*" $prefix"}; fi',
      '    [[ $launch == "$prefix"* ]] || exit 65',
      '    quoted_group=${launch#"$prefix"}',
      '    flags=()',
      '    if [[ $quoted_group == *" --require-memory-cgroup" ]]; then',
      '      quoted_group=${quoted_group% --require-memory-cgroup}',
      '      [[ $BUILDKITE_BOOTSTRAP_SCRIPT_PATH == "$supervisor$quoted_group $launch" ]] || exit 65',
      '      flags+=(--require-memory-cgroup)',
      '    fi',
      '    group=${quoted_group:1:-1}',
      '    if [[ ${TEST_JOB_JOIN_FAIL-} ]]; then rm "$group/cgroup.procs"; fi',
      '    BK_BUNNY_JOB_CPU_CGROUP=fixture-override bash "$TEST_BOOTSTRAP" --job-cgroup "$group" "${flags[@]}" fixture-arg',
      'fi',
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
      TEST_BOOTSTRAP: join(fixtureDir, "bootstrap"),
      TEST_JOB_PAYLOAD: join(fixtureDir, "job-payload"),
      TEST_JOB_TMP: mount,
      TEST_RUNNER_RELEASE_FILE: join(fixtureDir, "runner-release"),
      TEST_UPSTREAM_ENTRYPOINT: join(fixtureDir, "upstream"),
      TEST_REPORTER: join(fixtureDir, "reporter"),
      TEST_REPORTER_LOG: join(fixtureDir, "reporter.log"),
      ...env,
    },
  });
  const groups = readdirSync(mount, { withFileTypes: true }).filter((item) => item.isDirectory());
  const path = (role: "agent" | "jobs") => {
    const group = groups.find(({ name }) => name.startsWith(`magickites-${role}.`));
    return group && join(mount, group.name);
  };
  const group = path("jobs");
  const agentGroup = path("agent");
  const limit = (group: string | undefined, file: string) =>
    group && existsSync(join(group, file)) ? readFileSync(join(group, file), "utf8").trim() : undefined;
  return {
    jobGroup: group,
    oomGroup: limit(group, "memory.oom.group"),
    limits: { cpu: limit(group, "cpu.max"), memory: limit(group, "memory.max"), pid: limit(group, "cgroup.procs") },
    agent: { cpu: limit(agentGroup, "cpu.max"), memory: limit(agentGroup, "memory.max"), pid: limit(agentGroup, "cgroup.procs") },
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

test("mirror checkout replaces inherited shallow flags for both clones and fetches", () => {
  const result = run(["start"], {
    ...credentials, HOME: mkdtempSync(join(fixtureDir, "home-")), BK_BUNNY_CHECKOUT: "mirror",
    BUILDKITE_GIT_CLONE_FLAGS: "--depth 5", BUILDKITE_GIT_CLONE_MIRROR_FLAGS: "--depth=1",
    BUILDKITE_GIT_FETCH_FLAGS: "--prune --depth=10",
  });
  expect(result.code).toBe(0);
  expect(result.out).toContain("clone=-v\nmirror=-v\nfetch=-v --prune\n");
});

test("rejects an unusable mirror directory before calling upstream", () => {
  const home = mkdtempSync(join(fixtureDir, "home-"));
  writeFileSync(join(home, "git-mirrors"), "not a directory");
  const result = run(["start"], { ...credentials, HOME: home, BK_BUNNY_CHECKOUT: "mirror" });
  expect(result.code).toBe(64);
  expect(result.out).toBe("");
  expect(result.error).toContain("could not create Git mirror directory");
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
  await Bun.sleep(50);
  expect(existsSync(log)).toBe(false);

  const started = run(["start"], { ...credentials, ...telemetry, BUNNYNET_MC_PODID: "pod-1" });
  expect(started.code).toBe(0);
  expect(started.out).toContain("telemetry-token=\n");
  // Wait for the reporter to finish writing its line, not just create the 0-byte redirected file.
  for (let n = 0; n < 100 && (!existsSync(log) || !readFileSync(log, "utf8").endsWith("\n")); n++) await Bun.sleep(10);
  expect(readFileSync(log, "utf8")).toBe("token=fixture-telemetry-token\n");
});

test.each(["1", "500", "1000", "3999"])("keeps one agent per pod within a CPU limit of %s millicores", (cpu) => {
  const result = run(["start"], { ...credentials, BK_BUNNY_JOB_CPU_MILLIS: cpu, BUILDKITE_AGENT_SPAWN: "8" });
  expect(result.code).toBe(0);
  expect(result.out).toContain("spawn=1\n");
  expect(result.error).toContain("configured native job CPU limit could not be enforced");
  expect(result.error).not.toContain("configured native job memory limit");
});

test("places the job bootstrap in a limited sibling and keeps the agent outside a low memory cap", () => {
  const env = { ...credentials, BK_BUNNY_JOB_CPU_MILLIS: "1500", BK_BUNNY_JOB_MEMORY_MIB: "1" };
  const idle = run(["start"], env, "full");
  expect(idle.code).toBe(0);
  expect(idle.error).toBe("");
  expect(idle.limits.pid).toBe("");
  expect(idle.agent.pid).toMatch(/^\d+$/);

  const running = run(["start"], { ...env, TEST_RUN_JOB: "1" }, "full");
  expect(running.code).toBe(0);
  expect(running.error).toBe("");
  expect(running.oomGroup).toBe("1");
  expect(running.limits).toEqual({ cpu: `${1_500 * 1_000} ${1_000 ** 2}`, memory: String(2 ** 20), pid: expect.stringMatching(/^\d+$/) });
  expect(running.agent.cpu).toBe("");
  expect(running.agent.memory).toBe("");
  expect(running.agent.pid).not.toBe(running.limits.pid);
  expect(running.out).toContain(`agent=${running.agent.pid}\n`);
  expect(running.out).toContain(`job=${running.limits.pid}\n`);
  expect(running.out).toContain("agent-job-cpu-cgroup=\n");
  expect(running.out).toContain(`job-cpu-cgroup=${running.jobGroup}\n`);
  expect(running.out).toContain("job-arg=bootstrap\njob-arg=fixture-arg\n");
});

test("warns and keeps the job's telemetry on the pod cgroup if attachment fails", () => {
  const result = run(["start"], {
    ...credentials, BK_BUNNY_JOB_CPU_MILLIS: "500", TEST_RUN_JOB: "1", TEST_JOB_JOIN_FAIL: "1",
  }, "full");
  expect(result.code).toBe(0);
  expect(result.error).toContain("job could not join its resource cgroup");
  expect(result.limits.pid).toBeUndefined();
  expect(result.out).toContain("job-cpu-cgroup=\njob-arg=bootstrap\n");
});

test("requires attachment to the configured memory cgroup before launching the job", () => {
  const result = run(["start"], {
    ...credentials, BK_BUNNY_JOB_MEMORY_MIB: "64", TEST_RUN_JOB: "1", TEST_JOB_JOIN_FAIL: "1",
  }, "full");
  expect(result.oomGroup).toBe("1");
  expect(result.code).toBe(1);
  expect(result.error).toContain("job failed before launch because it could not join its required memory cgroup");
  expect(result.out).not.toContain("job-arg=bootstrap");
});

test("warns when a custom bootstrap would bypass native job enforcement", () => {
  const result = run(["start", "--bootstrap-script=fixture-custom"], { ...credentials, BK_BUNNY_JOB_MEMORY_MIB: "8" }, "full");
  expect(result.code).toBe(0);
  expect(result.error).toContain("configured native job memory limit could not be enforced");
  expect(result.jobGroup).toBeUndefined();
  expect(result.out).toContain("arg=--bootstrap-script=fixture-custom\n");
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
