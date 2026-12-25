import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const wrapperSource = new URL("../runner/entrypoint.sh", import.meta.url);
const bootstrapSource = new URL("../runner/bootstrap.sh", import.meta.url);
const markSource = new URL("../runner/telemetry-mark.sh", import.meta.url);
const hooksDir = new URL("../runner/hooks/", import.meta.url).pathname;
let fixtureDir: string;
let wrapper: string;

beforeAll(() => {
  fixtureDir = mkdtempSync(join(tmpdir(), "runner-entrypoint-"));
  wrapper = join(fixtureDir, "entrypoint");
  const original = readFileSync(wrapperSource, "utf8");
  expect(original).toContain("< /etc/buildkite-agent/runner-release");
  expect(original).toContain("exec /usr/local/bin/buildkite-agent-entrypoint");

  // Substitute image-owned paths so the same wrapper can run on a host without Docker.
  writeFileSync(
    wrapper,
    original
      .replaceAll(
        "/etc/buildkite-agent/runner-release",
        '"$TEST_RUNNER_RELEASE_FILE"',
      )
      .replace(
        "exec /usr/local/bin/buildkite-agent-entrypoint",
        'exec "$TEST_UPSTREAM_ENTRYPOINT"',
      )
      .replace("/usr/local/bin/bunny-telemetry-reporter", '"$TEST_REPORTER"')
      .replace("mount=/sys/fs/cgroup", 'mount="$TEST_CGROUP_MOUNT"')
      .replace(
        "limit_job=/usr/local/bin/bunny-limit-job",
        'limit_job="$TEST_LIMIT_JOB"',
      )
      .replaceAll("/proc/self/cgroup", '"$TEST_CGROUP_MEMBERSHIP"'),
  );
  writeFileSync(join(fixtureDir, "limit-job"), "#!/bin/sh\nexit 0\n", {
    mode: 0o755,
  });
  writeFileSync(
    join(fixtureDir, "bootstrap"),
    readFileSync(bootstrapSource, "utf8")
      .replace(/^job_tmp_root=.*$/m, 'job_tmp_root="$TEST_JOB_TMP/job"')
      .replace(
        "exec /usr/local/bin/buildkite-agent bootstrap",
        'exec "$TEST_JOB_PAYLOAD" bootstrap',
      ),
  );
  writeFileSync(
    join(fixtureDir, "job-payload"),
    [
      "#!/bin/bash",
      'printf "job=%s\\n" "$$"',
      'printf "job-cpu-cgroup=%s\\n" "${BK_BUNNY_JOB_CPU_CGROUP-}"',
      'printf "job-arg=%s\\n" "$@"',
    ].join("\n"),
    { mode: 0o755 },
  );
  const testBin = join(fixtureDir, "bin");
  mkdirSync(testBin);
  writeFileSync(
    join(testBin, "stat"),
    '#!/bin/sh\n[ "$TEST_CGROUP_MODE" != unavailable ] && printf "cgroup2fs\\n"\n',
    { mode: 0o755 },
  );
  writeFileSync(
    join(testBin, "mktemp"),
    [
      "#!/bin/sh",
      'directory=$(command -p mktemp "$@") || exit 1',
      'touch "$directory/cgroup.procs" "$directory/cpu.max"',
      '[ "$TEST_CGROUP_MODE" = full ] && touch "$directory/memory.max" "$directory/memory.oom.group"',
      'printf "%s\\n" "$directory"',
    ].join("\n"),
    { mode: 0o755 },
  );
  writeFileSync(join(fixtureDir, "membership"), "0::/\n");
  writeFileSync(join(fixtureDir, "runner-release"), "0.1.0-pilot.1\n");
  // The fake reporter records that it started and whether it received the token.
  writeFileSync(
    join(fixtureDir, "reporter"),
    [
      "#!/bin/sh",
      'test -z "${MAGICKITES_RUNNER_TOKEN-}${MAGICKITES_RUNNER_FD-}" || exit 99',
      "token=${BK_BUNNY_TELEMETRY_TOKEN-}",
      'if [ "${1-}" = --supervisor ]; then IFS= read -r token || exit 98; fi',
      'printf "token=%s\\n" "$token" > "$TEST_REPORTER_LOG"',
    ].join("\n"),
    { mode: 0o755 },
  );
  writeFileSync(
    join(fixtureDir, "upstream"),
    [
      "#!/bin/bash",
      'printf "name=%s\\n" "${BUILDKITE_AGENT_NAME-}"',
      'printf "tags=%s\\n" "${BUILDKITE_AGENT_TAGS-}"',
      'printf "spawn=%s\\n" "${BUILDKITE_AGENT_SPAWN-}"',
      'printf "spawn-per-cpu=%s\\n" "${BUILDKITE_AGENT_SPAWN_PER_CPU-}"',
      'printf "telemetry-token=%s\\n" "${BK_BUNNY_TELEMETRY_TOKEN-}"',
      "if [[ -n ${MAGICKITES_RUNNER_TOKEN-} ]]; then exit 99; fi",
      'if [[ -n ${BK_BUNNY_LIMIT_ENFORCEMENT-} ]]; then printf "limit-enforcement=%s\\n" "$BK_BUNNY_LIMIT_ENFORCEMENT"; fi',
      'if [[ -n ${TEST_PRINT_BOOTSTRAP-} ]]; then printf "bootstrap=%s\\n" "${BUILDKITE_BOOTSTRAP_SCRIPT_PATH-}"; fi',
      'printf "arg=%s\\n" "$@"',
      "if [[ ${BK_BUNNY_CHECKOUT-} == mirror ]]; then",
      '    printf "clone=%s\\nmirror=%s\\nfetch=%s\\n" "$BUILDKITE_GIT_CLONE_FLAGS" "$BUILDKITE_GIT_CLONE_MIRROR_FLAGS" "$BUILDKITE_GIT_FETCH_FLAGS"',
      "fi",
      "if [[ ${TEST_RUN_JOB-} ]]; then",
      '    printf "agent=%s\\n" "$$"',
      '    printf "agent-job-cpu-cgroup=%s\\n" "${BK_BUNNY_JOB_CPU_CGROUP-}"',
      '    prefix="/usr/local/bin/bunny-buildkite-bootstrap --job-cgroup "',
      '    supervisor="/usr/local/bin/bunny-supervise-bootstrap "',
      "    launch=${BUILDKITE_BOOTSTRAP_SCRIPT_PATH-}",
      '    if [[ $launch == "$supervisor"* ]]; then launch=$prefix${launch#*" $prefix"}; fi',
      '    [[ $launch == "$prefix"* ]] || exit 65',
      '    quoted_group=${launch#"$prefix"}',
      "    flags=()",
      '    if [[ $quoted_group == *" --require-memory-cgroup" ]]; then',
      "      quoted_group=${quoted_group% --require-memory-cgroup}",
      '      [[ $BUILDKITE_BOOTSTRAP_SCRIPT_PATH == "$supervisor$quoted_group $launch" ]] || exit 65',
      "      flags+=(--require-memory-cgroup)",
      "    fi",
      "    group=${quoted_group:1:-1}",
      '    if [[ ${TEST_JOB_JOIN_FAIL-} ]]; then rm "$group/cgroup.procs"; fi',
      '    BK_BUNNY_JOB_CPU_CGROUP=fixture-override bash "$TEST_BOOTSTRAP" --job-cgroup "$group" "${flags[@]}" fixture-arg',
      "fi",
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

function run(
  args: string[],
  env: Record<string, string> = {},
  mode: "unavailable" | "full" | "cpu-only" = "unavailable",
  hasLimitJob = true,
) {
  const mount = mkdtempSync(join(fixtureDir, "cgroup-"));
  writeFileSync(join(mount, "cgroup.procs"), "");
  const result = Bun.spawnSync(["bash", wrapper, ...args], {
    env: {
      PATH: `${join(fixtureDir, "bin")}:${process.env.PATH}`,
      TEST_CGROUP_MOUNT: mount,
      TEST_CGROUP_MEMBERSHIP: join(fixtureDir, "membership"),
      TEST_CGROUP_MODE: mode,
      TEST_LIMIT_JOB: hasLimitJob
        ? join(fixtureDir, "limit-job")
        : join(fixtureDir, "missing-limit-job"),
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
  const groups = readdirSync(mount, { withFileTypes: true }).filter((item) =>
    item.isDirectory(),
  );
  const path = (role: "agent" | "jobs") => {
    const group = groups.find(({ name }) =>
      name.startsWith(`magickites-${role}.`),
    );
    return group && join(mount, group.name);
  };
  const group = path("jobs");
  const agentGroup = path("agent");
  const limit = (group: string | undefined, file: string) =>
    group && existsSync(join(group, file))
      ? readFileSync(join(group, file), "utf8").trim()
      : undefined;
  return {
    jobGroup: group,
    oomGroup: limit(group, "memory.oom.group"),
    limits: {
      cpu: limit(group, "cpu.max"),
      memory: limit(group, "memory.max"),
      pid: limit(group, "cgroup.procs"),
    },
    agent: {
      cpu: limit(agentGroup, "cpu.max"),
      memory: limit(agentGroup, "memory.max"),
      pid: limit(agentGroup, "cgroup.procs"),
    },
    code: result.exitCode,
    out: result.stdout.toString(),
    error: result.stderr.toString(),
  };
}

/** Start an agent with valid credentials. */
const start = (
  env: Record<string, string> = {},
  mode?: Parameters<typeof run>[2],
  hasLimitJob?: boolean,
) => run(["start"], { ...credentials, ...env }, mode, hasLimitJob);

/** The wrapper stopped with this reason, before upstream and without printing the token. */
function expectRefused(result: ReturnType<typeof run>, reason: string) {
  expect(result.code).toBe(64);
  expect(result.out).toBe("");
  expect(result.error).toContain(reason);
  expect(result.error).not.toContain(credentials.BUILDKITE_AGENT_TOKEN);
}

const newHome = () => mkdtempSync(join(fixtureDir, "home-"));

/** Wait for a complete line, not just the empty file a redirect creates. */
async function readLine(path: string) {
  for (
    let n = 0;
    n < 100 &&
    (!existsSync(path) || !readFileSync(path, "utf8").endsWith("\n"));
    n++
  )
    await Bun.sleep(10);
  return readFileSync(path, "utf8");
}

test("passes inspection commands through without credentials", () => {
  const result = run(["--version"]);
  expect(result.code).toBe(0);
  expect(result.out).toContain("arg=--version\n");
});

test("mirror checkout replaces inherited shallow flags for both clones and fetches", () => {
  const result = start({
    HOME: newHome(),
    BK_BUNNY_CHECKOUT: "mirror",
    BUILDKITE_GIT_CLONE_FLAGS: "--depth 5",
    BUILDKITE_GIT_CLONE_MIRROR_FLAGS: "--depth=1",
    BUILDKITE_GIT_FETCH_FLAGS: "--prune --depth=10",
  });
  expect(result.code).toBe(0);
  expect(result.out).toContain("clone=-v\nmirror=-v\nfetch=-v --prune\n");
});

test("rejects an unusable mirror directory before calling upstream", () => {
  const home = newHome();
  writeFileSync(join(home, "git-mirrors"), "not a directory");
  expectRefused(
    start({ HOME: home, BK_BUNNY_CHECKOUT: "mirror" }),
    "could not create Git mirror directory",
  );
});

test("rejects start without credentials before calling upstream", () => {
  expectRefused(run(["start"]), "BUILDKITE_AGENT_TOKEN BUILDKITE_AGENT_QUEUE");
});

test("forwards an exact name and appends Bunny and release tags", () => {
  const result = run(["start", "--debug"], {
    ...credentials,
    BUILDKITE_AGENT_NAME: "ci-linux-01",
    BUILDKITE_AGENT_TAGS: "trusted,pilot-runner=one",
    BUILDKITE_AGENT_SPAWN: "1",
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

test.each(["2", "3", "8", "0", "-1", "many"])(
  "rejects BUILDKITE_AGENT_SPAWN=%s to enforce one agent per container",
  (spawn) => {
    const result = start({ BUILDKITE_AGENT_SPAWN: spawn });
    expectRefused(result, "BUILDKITE_AGENT_SPAWN must be 1");
    expect(result.error).toContain("10 GiB ephemeral disk");
  },
);

test("rejects multi-agent spawn env vars and CLI flags", () => {
  for (const [name, value] of [
    ["BUILDKITE_AGENT_SPAWN_PER_CPU", "2"],
    ["BUILDKITE_AGENT_SPAWN_WITH_PRIORITY", "true"],
  ] as const)
    expectRefused(start({ [name]: value }), `${name} is not supported`);

  for (const args of [
    ["start", "--spawn=2"],
    ["start", "--spawn", "2"],
    ["start", "--spawn-per-cpu=2"],
    ["start", "--spawn-with-priority"],
  ])
    expectRefused(
      run(args, credentials),
      "multiple agents per container are not supported",
    );
});

test("defaults the name and works without Bunny metadata", () => {
  const result = start();
  expect(result.code).toBe(0);
  expect(result.out).toContain("name=bunny-%random\n");
  expect(result.out).toContain("tags=runner-release=0.1.0-pilot.1\n");
});

test.each([
  ["an empty", "", ""],
  ["an unterminated", "0.1.0-pilot.2", "0.1.0-pilot.2"],
])("allows %s runner-release file", (_name, content, release) => {
  const file = join(newHome(), "runner-release");
  writeFileSync(file, content);
  const result = start({ TEST_RUNNER_RELEASE_FILE: file });
  expect(result.code).toBe(0);
  expect(result.out).toContain(`tags=runner-release=${release}\n`);
});

test("aborts when the runner-release file is missing", () => {
  expectRefused(
    start({ TEST_RUNNER_RELEASE_FILE: join(newHome(), "runner-release") }),
    "missing runner-release metadata",
  );
});

test.each([
  "bunny-pod-id=hidden",
  "RUNNER-RELEASE=hidden",
  "queue=hidden",
  "x=bad=value",
])(
  "rejects reserved or malformed user tags with a value-free diagnostic",
  (tags) => {
    const result = start({ BUILDKITE_AGENT_TAGS: tags });
    expectRefused(result, "BUILDKITE_AGENT_TAGS");
    expect(result.error).not.toContain(tags);
  },
);

test("rejects Bunny metadata containing tag delimiters", () => {
  const result = start({ BUNNYNET_MC_REGION: "de,queue=other" });
  expectRefused(result, "BUNNYNET_MC_REGION");
  expect(result.error).not.toContain("queue=other");
});

test("starts the telemetry reporter only when the manager set it up, and keeps the token from the agent", async () => {
  const log = join(fixtureDir, "reporter.log");
  rmSync(log, { force: true });
  const telemetry = {
    BK_BUNNY_TELEMETRY_URL: "https://ci-admin.example.test/v1/telemetry",
    BK_BUNNY_TELEMETRY_TOKEN: "fixture-telemetry-token",
  };
  const withoutPod = start(telemetry);
  expect(withoutPod.out).toContain("telemetry-token=\n");
  await Bun.sleep(50);
  expect(existsSync(log)).toBe(false);

  const started = start({ ...telemetry, BUNNYNET_MC_PODID: "pod-1" });
  expect(started.code).toBe(0);
  expect(started.out).toContain("telemetry-token=\n");
  expect(await readLine(log)).toBe("token=fixture-telemetry-token\n");
});

test.each(["1", "500", "1000", "3999"])(
  "keeps one agent per container within a CPU limit of %s millicores and uses supervisor when cgroup v2 is unavailable",
  (cpu) => {
    const result = start({
      BK_BUNNY_JOB_CPU_MILLIS: cpu,
      TEST_PRINT_BOOTSTRAP: "1",
    });
    expect(result.code).toBe(0);
    expect(result.out).toContain("spawn=1\n");
    expect(result.out).toContain("limit-enforcement=supervisor\n");
    expect(result.out).toContain(
      `bootstrap=${join(fixtureDir, "limit-job")} --cpu-millis ${cpu} -- /usr/local/bin/bunny-buildkite-bootstrap\n`,
    );
    expect(result.error).toBe("");
  },
);

test("falls back to bunny-limit-job for both CPU and memory when cgroup v2 is unavailable, and warns only if supervisor is also missing", () => {
  const env = {
    BK_BUNNY_JOB_CPU_MILLIS: "1500",
    BK_BUNNY_JOB_MEMORY_MIB: "2048",
    TEST_PRINT_BOOTSTRAP: "1",
  };
  const supervised = start(env, "unavailable", true);
  expect(supervised.code).toBe(0);
  expect(supervised.error).toBe("");
  expect(supervised.out).toContain("limit-enforcement=supervisor\n");
  expect(supervised.out).toContain(
    `bootstrap=${join(fixtureDir, "limit-job")} --cpu-millis 1500 --memory-mib 2048 -- /usr/local/bin/bunny-buildkite-bootstrap\n`,
  );

  const unenforced = start(env, "unavailable", false);
  expect(unenforced.code).toBe(0);
  expect(unenforced.out).toContain("limit-enforcement=none\n");
  expect(unenforced.out).toContain("bootstrap=\n");
  expect(unenforced.error).toContain(
    "configured native job CPU limit could not be enforced",
  );
  expect(unenforced.error).toContain(
    "configured native job memory limit could not be enforced",
  );
});

test("places the job bootstrap in a limited sibling and keeps the agent outside a low memory cap", () => {
  const env = { BK_BUNNY_JOB_CPU_MILLIS: "1500", BK_BUNNY_JOB_MEMORY_MIB: "1" };
  const idle = start(env, "full");
  expect(idle.code).toBe(0);
  expect(idle.error).toBe("");
  expect(idle.limits.pid).toBe("");
  expect(idle.agent.pid).toMatch(/^\d+$/);

  const running = start({ ...env, TEST_RUN_JOB: "1" }, "full");
  expect(running.code).toBe(0);
  expect(running.error).toBe("");
  expect(running.oomGroup).toBe("1");
  expect(running.limits).toEqual({
    cpu: `${1_500 * 1_000} ${1_000 ** 2}`,
    memory: String(2 ** 20),
    pid: expect.stringMatching(/^\d+$/),
  });
  expect(running.agent.cpu).toBe("");
  expect(running.agent.memory).toBe("");
  expect(running.agent.pid).not.toBe(running.limits.pid);
  expect(running.out).toContain(`agent=${running.agent.pid}\n`);
  expect(running.out).toContain(`job=${running.limits.pid}\n`);
  expect(running.out).toContain("agent-job-cpu-cgroup=\n");
  expect(running.out).toContain(`job-cpu-cgroup=${running.jobGroup}\n`);
  expect(running.out).toContain("limit-enforcement=cgroup-v2\n");
  expect(running.out).toContain("job-arg=bootstrap\njob-arg=fixture-arg\n");
});

test("warns and keeps the job's telemetry on the pod cgroup if attachment fails", () => {
  const result = start(
    {
      BK_BUNNY_JOB_CPU_MILLIS: "500",
      TEST_RUN_JOB: "1",
      TEST_JOB_JOIN_FAIL: "1",
    },
    "full",
  );
  expect(result.code).toBe(0);
  expect(result.error).toContain("job could not join its resource cgroup");
  expect(result.limits.pid).toBeUndefined();
  expect(result.out).toContain("job-cpu-cgroup=\njob-arg=bootstrap\n");
});

test("requires attachment to the configured memory cgroup before launching the job", () => {
  const result = start(
    {
      BK_BUNNY_JOB_MEMORY_MIB: "64",
      TEST_RUN_JOB: "1",
      TEST_JOB_JOIN_FAIL: "1",
    },
    "full",
  );
  expect(result.oomGroup).toBe("1");
  expect(result.code).toBe(1);
  expect(result.error).toContain(
    "job failed before launch because it could not join its required memory cgroup",
  );
  expect(result.out).not.toContain("job-arg=bootstrap");
});

test("warns when a custom bootstrap would bypass native job enforcement", () => {
  const result = run(
    ["start", "--bootstrap-script=fixture-custom"],
    { ...credentials, BK_BUNNY_JOB_MEMORY_MIB: "8" },
    "full",
  );
  expect(result.code).toBe(0);
  expect(result.error).toContain(
    "configured native job memory limit could not be enforced",
  );
  expect(result.jobGroup).toBeUndefined();
  expect(result.out).toContain("limit-enforcement=none\n");
  expect(result.out).toContain("arg=--bootstrap-script=fixture-custom\n");
});

test("uses supervisor for missing memory controller when cgroup v2 is partial, and warns only if supervisor is unavailable", () => {
  const env = {
    BK_BUNNY_JOB_CPU_MILLIS: "250",
    BK_BUNNY_JOB_MEMORY_MIB: "128",
  };
  const hybrid = start({ ...env, TEST_PRINT_BOOTSTRAP: "1" }, "cpu-only", true);
  expect(hybrid.code).toBe(0);
  expect(hybrid.error).toBe("");
  expect(hybrid.limits.cpu).toBe(`${250 * 1_000} ${1_000 ** 2}`);
  expect(hybrid.out).toContain("limit-enforcement=supervisor\n");
  expect(hybrid.out).toContain(
    `bootstrap=${join(fixtureDir, "limit-job")} --memory-mib 128 -- /usr/local/bin/bunny-buildkite-bootstrap --job-cgroup '${hybrid.jobGroup}'\n`,
  );

  const partial = start(env, "cpu-only", false);
  expect(partial.code).toBe(0);
  expect(partial.error).toContain(
    "configured native job memory limit could not be enforced",
  );
  expect(partial.error).not.toContain("configured native job CPU limit");
  expect(partial.limits.cpu).toBe(`${250 * 1_000} ${1_000 ** 2}`);
  expect(partial.out).toContain("limit-enforcement=cgroup-v2\n");
});

test("rejects malformed resource settings and skips enforcement for help", () => {
  const env = { BK_BUNNY_JOB_MEMORY_MIB: "invalid-fixture" };
  const started = start(env);
  expect(started.code).toBe(64);
  expect(started.error).toContain(
    "memory limit in MiB must be a positive whole number",
  );
  expect(started.error).not.toContain(env.BK_BUNNY_JOB_MEMORY_MIB);
  const help = run(["start", "--help"], { ...credentials, ...env });
  expect(help.code).toBe(0);
  expect(help.error).toBe("");
  expect(help.out).toContain("arg=--help\n");
});

test("telemetry-mark records unsupervised and supervised lifecycles without grep or cat forks", async () => {
  const root = mkdtempSync(join(fixtureDir, "mark-"));
  const state = join(root, "state");
  const jobsDir = join(state, "jobs");
  const cgroup = join(root, "cgroup");
  const leaf = join(cgroup, "job");
  const minimalBin = join(root, "minimal-bin");
  mkdirSync(jobsDir, { recursive: true });
  mkdirSync(leaf, { recursive: true });
  mkdirSync(minimalBin);
  writeFileSync(join(state, "curl.conf"), "");
  writeFileSync(
    join(cgroup, "cpu.stat"),
    "usage_usec 5000000\nuser_usec 4000000\nthrottled_usec 1500000\n",
  );
  writeFileSync(join(cgroup, "memory.events"), "low 0\noom_kill 2\n");
  writeFileSync(join(leaf, "cpu.stat"), "throttled_usec 7500000\n");
  writeFileSync(join(leaf, "memory.events"), "oom_kill 3\n");

  // Provide only date, mv, and rm in PATH; grep and cat are absent and trapped.
  for (const tool of ["date", "mv", "rm"]) {
    const resolved = Bun.which(tool);
    expect(resolved).toBeTruthy();
    symlinkSync(resolved!, join(minimalBin, tool));
  }
  for (const forbidden of ["grep", "cat"]) {
    writeFileSync(
      join(minimalBin, forbidden),
      `#!/bin/sh\nprintf 'unexpected external fork: %s\\n' "${forbidden}" >&2\nexit 99\n`,
      { mode: 0o755 },
    );
  }

  /** Record one phase of a job without printing an error. */
  const mark = (
    job: string,
    args: string[],
    env: Record<string, string> = {},
    pathDir = minimalBin,
  ) => {
    const result = Bun.spawnSync(["/bin/sh", markSource.pathname, ...args], {
      env: {
        PATH: pathDir,
        BK_BUNNY_TELEMETRY_STATE: state,
        BK_BUNNY_TELEMETRY_CGROUP: cgroup,
        BUILDKITE_JOB_ID: job,
        ...env,
      },
    });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
  };

  // Unsupervised job: single-pass cpu.stat + current cleanup + reporter wakeup without grep/cat.
  const job1 = "0f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f";
  mark(job1, ["job-start"]);
  mark(job1, ["checkout-start"]);
  mark(job1, ["checkout-end"]);
  mark(job1, ["artifact-start"]);
  mark(job1, ["artifact-end"]);
  const pidFile = join(state, "reporter.pid");
  const reporterProc = Bun.spawn(
    [
      "/bin/sh",
      "-c",
      'sleep 5 & pid=$!; trap \'kill "$pid" 2>/dev/null; exit 42\' USR1; printf "%s\\n" "$$" > "$1"; wait "$pid"',
      "--",
      pidFile,
    ],
    { env: { PATH: process.env.PATH } },
  );
  try {
    await readLine(pidFile);
    mark(job1, ["finished"]);
    expect(await reporterProc.exited).toBe(42);
  } finally {
    reporterProc.kill();
  }
  rmSync(pidFile, { force: true });
  const lines1 = readFileSync(join(jobsDir, job1), "utf8").trim().split("\n");
  expect(lines1.map((line) => line.split("=")[0])).toEqual([
    "started",
    "checkout-start",
    "checkout-end",
    "artifact-start",
    "artifact-end",
    "cpu-usec",
    "oom-kill",
    "throttled-usec",
    "finished",
  ]);
  expect(lines1.slice(5, 8)).toEqual([
    "cpu-usec=5000000",
    "oom-kill=2",
    "throttled-usec=1500000",
  ]);
  expect(existsSync(join(state, "current"))).toBe(false);

  // Supervised job: pre-exit skips without even invoking date/grep/cat; supervisor finishes cleanly.
  const job2 = "1f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f";
  mark(job2, ["job-start"], {
    BK_BUNNY_JOB_CPU_CGROUP: leaf,
    BK_BUNNY_JOB_MEMORY_CGROUP: leaf,
  });

  const emptyBin = join(root, "empty-bin");
  mkdirSync(emptyBin);
  mark(job2, ["finished"], {}, emptyBin);
  expect(readFileSync(join(jobsDir, job2), "utf8")).not.toContain("finished=");

  writeFileSync(join(leaf, "memory.events"), "oom_kill 5\n");
  mark(job2, ["finished", leaf]);
  const record2 = readFileSync(join(jobsDir, job2), "utf8");
  expect(record2).toContain("job-cpu-quota=1\n");
  expect(record2).toContain("job-oom-start=3\n");
  expect(record2).toContain(
    "cpu-usec=5000000\noom-kill=2\nthrottled-usec=7500000\njob-oom-end=5\n",
  );
  expect(record2).toContain("finished=");
  expect(existsSync(join(state, "current"))).toBe(false);
});

const hookPhases: Record<string, string> = {
  environment: "job-start",
  "pre-checkout": "checkout-start",
  "post-checkout": "checkout-end",
  "pre-artifact": "artifact-start",
  "post-artifact": "artifact-end",
  "pre-exit": "finished",
};

/** An empty telemetry state and copies of the hooks that log their calls to a fake mark. */
function hookBox() {
  const root = mkdtempSync(join(fixtureDir, "hooks-"));
  const state = join(root, "state");
  mkdirSync(state);
  const callsLog = join(root, "calls.log");
  const fakeMark = join(root, "fake-mark");
  writeFileSync(
    fakeMark,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "${callsLog}"\nexit "\${FAKE_MARK_EXIT:-0}"\n`,
    { mode: 0o755 },
  );
  return {
    state,
    curlConfig: join(state, "curl.conf"),
    copyHook(name: string, original: string) {
      expect(original).toContain("/usr/local/bin/bunny-telemetry-mark");
      const copy = join(root, name);
      writeFileSync(
        copy,
        original.replace("/usr/local/bin/bunny-telemetry-mark", fakeMark),
        { mode: 0o755 },
      );
      return copy;
    },
    calls: () =>
      existsSync(callsLog)
        ? readFileSync(callsLog, "utf8").trim().split("\n")
        : [],
  };
}

function runHook(command: string[], env: Record<string, string> = {}) {
  const result = Bun.spawnSync(command, {
    env: { PATH: process.env.PATH, ...env },
  });
  return {
    code: result.exitCode,
    out: result.stdout.toString(),
    error: result.stderr.toString(),
  };
}

test("global hooks fast-path when telemetry is off and never fail a job when telemetry fails", () => {
  const { state, curlConfig, copyHook, calls } = hookBox();
  const env = { BK_BUNNY_TELEMETRY_STATE: state };
  const expectedCalls: string[] = [];
  for (const [hookName, phase] of Object.entries(hookPhases)) {
    const hook = copyHook(
      hookName,
      readFileSync(join(hooksDir, hookName), "utf8"),
    );
    const source = `. "$1"; printf 'survived\\n'`;
    const sourced = ["bash", "-e", "-c", source, "--", hook];

    // Telemetry off: neither executed nor sourced hook spawns bunny-telemetry-mark, and sourcing preserves the shell.
    expect(runHook(["sh", hook], env)).toEqual({ code: 0, out: "", error: "" });
    expect(runHook(sourced, env)).toEqual({
      code: 0,
      out: "survived\n",
      error: "",
    });
    expect(calls()).toEqual(expectedCalls);

    // Telemetry on with failing mark: warning is emitted, exit stays 0, sourced shell survives under set -e.
    writeFileSync(curlConfig, "");
    expect(runHook(sourced, { ...env, FAKE_MARK_EXIT: "1" })).toEqual({
      code: 0,
      out: "survived\n",
      error: `Runner telemetry could not record ${phase}.\n`,
    });
    rmSync(curlConfig);
    expectedCalls.push(phase);
  }
  expect(calls()).toEqual(expectedCalls);
});

test("global hooks match telemetry-mark's default state path when BK_BUNNY_TELEMETRY_STATE is unset", () => {
  const defaultStatePath = "/var/lib/buildkite-agent/telemetry";
  expect(readFileSync(markSource, "utf8")).toContain(
    `state=\${BK_BUNNY_TELEMETRY_STATE:-${defaultStatePath}}`,
  );
  expect(readdirSync(hooksDir).sort()).toEqual(Object.keys(hookPhases).sort());

  const { state, curlConfig, copyHook, calls } = hookBox();
  const expectedCalls: string[] = [];
  for (const [hookName, phase] of Object.entries(hookPhases)) {
    const original = readFileSync(join(hooksDir, hookName), "utf8");
    expect(original).toContain(
      `\${BK_BUNNY_TELEMETRY_STATE:-${defaultStatePath}}/curl.conf`,
    );
    const hook = copyHook(hookName, original.replace(defaultStatePath, state));

    // Without the default curl.conf, the hook fast-paths without calling mark.
    expect(runHook(["sh", hook])).toEqual({ code: 0, out: "", error: "" });
    expect(calls()).toEqual(expectedCalls);

    // With the default curl.conf, the hook invokes mark for its phase.
    writeFileSync(curlConfig, "");
    expect(runHook(["sh", hook])).toEqual({ code: 0, out: "", error: "" });
    rmSync(curlConfig);
    expectedCalls.push(phase);
  }
  expect(calls()).toEqual(expectedCalls);
});

test("bootstrap clears leftover read-only directories from previous jobs before creating TMPDIR", () => {
  const jobTmp = mkdtempSync(join(fixtureDir, "job-tmp-"));
  const readonlyDir = join(jobTmp, "job", "locked");
  mkdirSync(readonlyDir, { recursive: true });
  writeFileSync(join(readonlyDir, "leftover"), "stale");
  chmodSync(readonlyDir, 0o500);

  const result = Bun.spawnSync(
    ["bash", join(fixtureDir, "bootstrap"), "fixture-arg"],
    {
      env: {
        PATH: process.env.PATH,
        TEST_JOB_TMP: jobTmp,
        TEST_JOB_PAYLOAD: join(fixtureDir, "job-payload"),
      },
    },
  );
  expect(result.exitCode).toBe(0);
  expect(result.stderr.toString()).toBe("");
  expect(result.stdout.toString()).toContain(
    "job-arg=bootstrap\njob-arg=fixture-arg\n",
  );
  expect(existsSync(readonlyDir)).toBe(false);
});

test("shared runners pass the supervisor token only to the reporter", async () => {
  const log = join(fixtureDir, "reporter.log");
  rmSync(log, { force: true });
  const started = start({
    BUNNYNET_MC_PODID: "pod-1",
    MAGICKITES_RUNNER_TOKEN: "supervisor-fixture",
  });
  expect(started.code).toBe(0);
  expect(await readLine(log)).toBe("token=supervisor-fixture\n");
});
