import { expect, test } from "bun:test";
import { preview, readScheduled } from "./stacks-preview.ts";

const options = { queue: "linux", queueId: "11111111-0000-4000-8000-000000000000", slots: 1, tags: ["os=linux"] };
const job = { id: "22222222-0000-4000-8000-000000000000", agent_query_rules: ["os=linux", "queue=linux"] };
const page = {
  cluster_queue: { id: options.queueId, dispatch_paused: false }, page_info: { has_next_page: true },
  jobs: [job, job, { ...job, id: "33333333-0000-4000-8000-000000000000", agent_query_rules: ["gpu=*"] }],
};

test("scheduled preview bounds slots, suppresses duplicates and respects queue identity and pause", () => {
  expect(preview(page, options)).toMatchObject({ observed: 2, eligible: 1, proposedSlots: 1, morePages: true });
  expect(preview(page, { ...options, slots: 0 }).proposedSlots).toBe(0);
  expect(preview({ ...page, cluster_queue: { ...page.cluster_queue, dispatch_paused: true } }, options).proposedSlots).toBe(0);
  expect(() => preview(page, { ...options, queueId: job.id })).toThrow();
  expect(() => preview({ ...page, cluster_queue: { id: options.queueId } }, options)).toThrow();
});

test("live preview reads one page without following redirects or returning job details", async () => {
  let calls = 0;
  const result = await readScheduled("pilot", options, "fixture", async (url, init) => {
    calls++;
    expect(String(url)).toBe("https://agent.buildkite.com/v3/stacks/pilot/scheduled-jobs?queue_key=linux&limit=100");
    expect(init).toMatchObject({ method: "GET", redirect: "error" });
    expect(new Headers(init.headers).get("Authorization")).toBe("Token fixture");
    return Response.json(page);
  });
  expect(calls).toBe(1);
  expect(JSON.stringify(result)).not.toContain(job.id);
});

test("slot limits and tag rules apply independently of the scheduled page", () => {
  expect(preview(page, { ...options, slots: 100 }).eligible).toBe(1);
  expect(preview(page, { ...options, tags: [] }).eligible).toBe(0);
  for (const slots of [-1, 1.5, 101]) {
    expect(() => preview(page, { ...options, slots })).toThrow("invalid-request");
  }
  for (const tag of ["queue=linux", "gpu=*"]) {
    expect(() => preview(page, { ...options, tags: [tag] })).toThrow("invalid-request");
  }
  expect(() => preview({ ...page, jobs: Array(101).fill(job) }, options)).toThrow("invalid-response");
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
