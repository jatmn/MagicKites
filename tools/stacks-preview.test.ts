import { expect, test } from "bun:test";
import { preview, readScheduled } from "./stacks-preview.ts";

const options = { queue: "linux", queueId: "abcde123-0000-4000-8000-000000000000", slots: 1, tags: ["os=linux"] };
const job = { id: "22222222-0000-4000-8000-000000000000", agent_query_rules: ["os=linux", "queue=linux"] };
const page = {
  cluster_queue: { id: options.queueId, dispatch_paused: false }, page_info: { has_next_page: true },
  jobs: [job, job, { ...job, id: "33333333-0000-4000-8000-000000000000", agent_query_rules: ["gpu=*"] }],
};

test("scheduled preview bounds slots, suppresses duplicates and respects queue identity and pause", () => {
  expect(preview(page, options)).toMatchObject({ observed: 2, eligible: 1, proposedSlots: 1, morePages: true });
  expect(preview(page, { ...options, slots: 0 }).proposedSlots).toBe(0);
  expect(preview({ ...page, cluster_queue: { ...page.cluster_queue, dispatch_paused: true } }, options).proposedSlots).toBe(0);
  expect(preview(page, { ...options, queueId: options.queueId.toUpperCase() }).eligible).toBe(1);
  expect(() => preview(page, { ...options, queueId: job.id })).toThrow("invalid-response");
  expect(() => preview({ ...page, cluster_queue: { ...page.cluster_queue, id: 1 } }, options)).toThrow("invalid-response");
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
  expect(() => preview({ ...page, jobs: Array(101).fill(job) }, options)).toThrow("invalid-response");
});

test("preview matches exact custom tag values, including spaces and punctuation", () => {
  const tag = "image=Linux VM/amd64:22.04";
  const tagged = { ...page, jobs: [{ ...job, agent_query_rules: ["queue=linux", tag] }] };
  expect(preview(tagged, { ...options, tags: [tag] }).eligible).toBe(1);
  expect(preview(tagged, { ...options, tags: [tag.toLowerCase()] }).eligible).toBe(0);
});

test("invalid queue keys and custom tags fail before a scheduled-jobs read", async () => {
  let calls = 0;
  const invalidTags = ["queue=linux", "QuEuE=other", "BUNNY-APP-ID=a", "bunny-pod-id=b", "Bunny-Region=c",
    "runner-release=v1", "gpu=*", "os=", "os=a,b", "os=a=b", "os=a\nb", "os=a\x7f", "bad key=value"];
  for (const input of [
    ...["-linux", "_linux", "a".repeat(101)].map(queue => ({ ...options, queue })),
    ...invalidTags.map(tag => ({ ...options, tags: [tag] })),
  ]) {
    expect(() => preview(page, input)).toThrow("invalid-request");
    await expect(readScheduled("pilot", input, "fixture", async () => {
      calls++;
      return Response.json(page);
    })).rejects.toThrow("invalid-request");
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
