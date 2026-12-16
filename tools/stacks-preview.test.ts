import { expect, test } from "bun:test";
import { preview, readScheduled, runStacksPreview } from "./stacks-preview.ts";

const options = {
  queue: "linux",
  queueId: "abcde123-0000-4000-8000-000000000000",
  slots: 1,
  tags: ["os=linux"],
};
const job = {
  id: "22222222-0000-4000-8000-000000000000",
  agent_query_rules: ["os=linux", "queue=linux"],
};
const page = {
  cluster_queue: { id: options.queueId, dispatch_paused: false },
  page_info: { has_next_page: true },
  jobs: [
    job,
    job,
    {
      ...job,
      id: "33333333-0000-4000-8000-000000000000",
      agent_query_rules: ["gpu=*"],
    },
  ],
};

test("scheduled preview bounds slots, suppresses duplicates and respects queue identity and pause", () => {
  expect(preview(page, options)).toMatchObject({
    observed: 2,
    eligible: 1,
    proposedSlots: 1,
    morePages: true,
  });
  expect(preview(page, { ...options, slots: 0 }).proposedSlots).toBe(0);
  expect(
    preview(
      {
        ...page,
        cluster_queue: { ...page.cluster_queue, dispatch_paused: true },
      },
      options,
    ).proposedSlots,
  ).toBe(0);
  expect(
    preview(page, { ...options, queueId: options.queueId.toUpperCase() })
      .eligible,
  ).toBe(1);
  expect(() => preview(page, { ...options, queueId: job.id })).toThrow(
    "invalid-response",
  );
  expect(() =>
    preview(
      { ...page, cluster_queue: { ...page.cluster_queue, id: 1 } },
      options,
    ),
  ).toThrow("invalid-response");
  expect(() =>
    preview({ ...page, cluster_queue: { id: options.queueId } }, options),
  ).toThrow();
});

test("live preview reads one page without following redirects or returning job details", async () => {
  let calls = 0;
  const result = await readScheduled(
    "pilot",
    options,
    "fixture",
    async (url, init) => {
      calls++;
      expect(String(url)).toBe(
        "https://agent.buildkite.com/v3/stacks/pilot/scheduled-jobs?queue_key=linux&limit=100",
      );
      expect(init).toMatchObject({ method: "GET", redirect: "error" });
      expect(new Headers(init.headers).get("Authorization")).toBe(
        "Token fixture",
      );
      return Response.json(page);
    },
  );
  expect(calls).toBe(1);
  expect(JSON.stringify(result)).not.toContain(job.id);
});

test("slot limits and tag rules apply independently of the scheduled page", () => {
  expect(preview(page, { ...options, slots: 100 }).eligible).toBe(1);
  expect(preview(page, { ...options, tags: [] }).eligible).toBe(0);
  for (const slots of [-1, 1.5, 101]) {
    expect(() => preview(page, { ...options, slots })).toThrow(
      "invalid-request",
    );
  }
  expect(() =>
    preview({ ...page, jobs: Array(101).fill(job) }, options),
  ).toThrow("invalid-response");
});

test("preview matches exact custom tag values, including spaces and punctuation", () => {
  const tag = "image=Linux VM/amd64:22.04";
  const tagged = {
    ...page,
    jobs: [{ ...job, agent_query_rules: ["queue=linux", tag] }],
  };
  expect(preview(tagged, { ...options, tags: [tag] }).eligible).toBe(1);
  expect(
    preview(tagged, { ...options, tags: [tag.toLowerCase()] }).eligible,
  ).toBe(0);
});

test("invalid queue keys and custom tags fail before a scheduled-jobs read", async () => {
  let calls = 0;
  const invalidTags = [
    "queue=linux",
    "QuEuE=other",
    "BUNNY-APP-ID=a",
    "bunny-pod-id=b",
    "Bunny-Region=c",
    "runner-release=v1",
    "gpu=*",
    "os=",
    "os=a,b",
    "os=a=b",
    "os=a\nb",
    "os=a\x7f",
    "bad key=value",
  ];
  for (const input of [
    ...["-linux", "_linux", "a".repeat(101)].map((queue) => ({
      ...options,
      queue,
    })),
    ...invalidTags.map((tag) => ({ ...options, tags: [tag] })),
  ]) {
    expect(() => preview(page, input)).toThrow("invalid-request");
    await expect(
      readScheduled("pilot", input, "fixture", async () => {
        calls++;
        return Response.json(page);
      }),
    ).rejects.toThrow("invalid-request");
  }
  expect(calls).toBe(0);
});

test("live preview accepts only 200 and never retries a failed read", async () => {
  for (const status of [202, 401, 429, 503]) {
    let calls = 0;
    const read = readScheduled("pilot", options, "fixture", async () => {
      calls++;
      return Response.json(page, { status });
    });
    await expect(read).rejects.toMatchObject({ status });
    expect(calls).toBe(1);
  }
});

test("CLI preserves default output and emits structured --json diagnostics for file, live, and error runs", async () => {
  const baseArgs = [
    "--queue",
    options.queue,
    "--queue-id",
    options.queueId,
    "--slots",
    "2",
    "--tag",
    "os=linux",
  ];
  const invoke = async (
    args: string[],
    env: Record<string, string | undefined> = {},
    fetcher?: Parameters<typeof runStacksPreview>[3],
  ) => {
    const out: string[] = [];
    const warn: string[] = [];
    const err: string[] = [];
    const code = await runStacksPreview(
      args,
      env,
      {
        out: (line) => out.push(line),
        warn: (line) => warn.push(line),
        err: (line) => err.push(line),
        readFile: async () => page,
      },
      fetcher,
    );
    return { code, out: out.join("\n"), warn, err };
  };

  // Default file mode prints the raw preview JSON without envelope.
  const plainFile = await invoke([...baseArgs, "--file", "sample.json"]);
  expect(plainFile.code).toBe(0);
  expect(plainFile.warn).toEqual([]);
  expect(plainFile.err).toEqual([]);
  expect(JSON.parse(plainFile.out)).toMatchObject({
    mode: "preview",
    observed: 2,
    eligible: 1,
    proposedSlots: 1,
  });

  // --json file mode emits structured diagnostic envelope.
  const jsonFile = await invoke([
    ...baseArgs,
    "--file",
    "sample.json",
    "--json",
  ]);
  expect(jsonFile.code).toBe(0);
  expect(jsonFile.warn).toEqual([]);
  expect(jsonFile.err).toEqual([]);
  expect(JSON.parse(jsonFile.out)).toEqual({
    ok: true,
    exitCode: 0,
    warnings: [],
    preview: {
      mode: "preview",
      paused: false,
      morePages: true,
      observed: 2,
      eligible: 1,
      unmatched: 1,
      proposedSlots: 1,
    },
  });

  // --json live mode includes the live warning inside JSON instead of stderr and never leaks the token or job IDs.
  const token = "fixture-secret-stack-token";
  const jsonLive = await invoke(
    [...baseArgs, "--stack", "pilot", "--json"],
    { BUILDKITE_STACK_AGENT_TOKEN: token },
    async () => Response.json(page),
  );
  expect(jsonLive.code).toBe(0);
  expect(jsonLive.warn).toEqual([]);
  expect(jsonLive.err).toEqual([]);
  expect(jsonLive.out).not.toContain(token);
  expect(jsonLive.out).not.toContain(job.id);
  expect(JSON.parse(jsonLive.out)).toMatchObject({
    ok: true,
    exitCode: 0,
    warnings: [expect.stringContaining("Connected")],
    preview: { mode: "preview", observed: 2, eligible: 1, proposedSlots: 1 },
  });

  // --json failure mode emits structured JSON error with exit code 1.
  const jsonErr = await invoke([...baseArgs, "--json"]);
  expect(jsonErr.code).toBe(1);
  expect(jsonErr.err).toEqual([]);
  expect(JSON.parse(jsonErr.out)).toMatchObject({
    ok: false,
    exitCode: 1,
    error: "invalid-request",
  });

  // Default failure mode writes plain error to stderr and nothing to stdout.
  const plainErr = await invoke([...baseArgs]);
  expect(plainErr.code).toBe(1);
  expect(plainErr.out).toBe("");
  expect(plainErr.err.join("\n")).toContain(
    "Stacks preview failed (invalid-request)",
  );
});
