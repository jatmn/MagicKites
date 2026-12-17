import { describe, expect, test } from "bun:test";
import { ProviderError } from "./http.ts";
import { triggerEvidence, type TriggerRun } from "./github-trigger.ts";

const baseRepository = { id: 2 };
const forkRepository = { id: 3 };
const basePull = { number: 1, head: { repo: baseRepository } };
const forkPull = { number: 2, head: { repo: forkRepository } };
const unknownPull = { number: 3 };
const cases: [
  string,
  Pick<TriggerRun, "head_repository" | "pull_requests">,
  boolean | null,
][] = [
  [
    "keeps a base run head with no PR list unknown",
    { head_repository: baseRepository },
    null,
  ],
  [
    "keeps a base run head with an empty PR list unknown",
    { head_repository: baseRepository, pull_requests: [] },
    null,
  ],
  [
    "recognizes matching base run and linked heads",
    { head_repository: baseRepository, pull_requests: [basePull] },
    false,
  ],
  [
    "uses a linked base head when the run head is absent",
    { pull_requests: [basePull] },
    false,
  ],
  [
    "recognizes a fork run head with no linked PR",
    { head_repository: forkRepository, pull_requests: [] },
    true,
  ],
  [
    "recognizes a fork run head alongside a linked base head",
    { head_repository: forkRepository, pull_requests: [basePull] },
    true,
  ],
  [
    "uses a linked fork head when the run head is absent",
    { pull_requests: [forkPull] },
    true,
  ],
  [
    "recognizes a linked fork even with a base run head",
    { head_repository: baseRepository, pull_requests: [forkPull] },
    true,
  ],
  [
    "recognizes multiple linked base heads",
    { pull_requests: [basePull, { ...basePull, number: 4 }] },
    false,
  ],
  [
    "recognizes a fork among multiple linked PRs",
    {
      head_repository: baseRepository,
      pull_requests: [basePull, unknownPull, forkPull],
    },
    true,
  ],
  ["keeps unknown evidence when both head sources are absent", {}, null],
  [
    "keeps a linked PR with no head unknown",
    { pull_requests: [unknownPull] },
    null,
  ],
  [
    "keeps a linked PR with no head unknown even with a base run head",
    { head_repository: baseRepository, pull_requests: [unknownPull] },
    null,
  ],
  [
    "keeps mixed base and unknown linked heads unknown",
    { pull_requests: [basePull, unknownPull] },
    null,
  ],
  [
    "keeps invalid repository IDs unknown",
    {
      head_repository: { id: 0 },
      pull_requests: [{ head: { repo: { id: -1 } } }],
    },
    null,
  ],
];

const unexpectedRequest = () => {
  throw new Error("Unexpected GitHub lookup");
};

for (const event of [
  "issue_comment",
  "pull_request_review",
  "pull_request_review_comment",
]) {
  describe(event, () => {
    test.each(cases)("%s", async (_name, evidence, fork) => {
      const result = await triggerEvidence(
        {
          id: 10,
          run_attempt: 1,
          event,
          repository: baseRepository,
          ...evidence,
        },
        baseRepository.id,
        "https://example.org/repos/team/app",
        unexpectedRequest,
        {},
        unexpectedRequest,
        new AbortController().signal,
      );
      expect(result.fork).toBe(fork);
    });
  });
}

describe("issue_comment with a reserved issue label", () => {
  const url = "https://example.org/repos/team/app";
  const run = (fields: Partial<TriggerRun> = {}): TriggerRun => ({
    id: 10,
    run_attempt: 1,
    event: "issue_comment",
    repository: baseRepository,
    head_repository: baseRepository,
    pull_requests: [],
    ...fields,
  });
  const lookup = async (
    reply: () => Response,
    fields?: Partial<TriggerRun>,
    issue: number | null = 7,
  ) => {
    const requests: string[] = [];
    const result = await triggerEvidence(
      run(fields),
      baseRepository.id,
      url,
      async (target, init) => {
        expect(new Headers(init.headers).get("Authorization")).toBe(
          "Bearer pulls",
        );
        requests.push(target.toString());
        return reply();
      },
      {},
      async () => ({ Authorization: "Bearer pulls" }),
      new AbortController().signal,
      issue,
    );
    return { fork: result.fork, pull: result.pull, requests };
  };
  const pull =
    (head: unknown, fields: object = {}) =>
    () =>
      Response.json({
        number: 7,
        base: { repo: baseRepository },
        head,
        ...fields,
      });

  test.each([
    ["a base-repository PR", pull({ repo: baseRepository }), false, 7],
    ["a fork PR", pull({ repo: forkRepository }), true, 7],
    ["a deleted fork", pull({ repo: null }), true, 7],
    [
      "a response for another number",
      pull({ repo: baseRepository }, { number: 8 }),
      null,
      null,
    ],
    [
      "a PR in another base repository",
      pull({ repo: baseRepository }, { base: { repo: forkRepository } }),
      null,
      null,
    ],
    ["a PR with no head", pull(undefined), null, 7],
    [
      "a PR with an invalid head repository",
      pull({ repo: { id: 0 } }),
      null,
      7,
    ],
    ["a plain issue", () => new Response(null, { status: 404 }), null, null],
    [
      "an invalid request",
      () => new Response(null, { status: 422 }),
      null,
      null,
    ],
  ] as const)("classifies %s", async (_name, reply, fork, number) => {
    const result = await lookup(reply);
    expect(result).toEqual({
      fork,
      pull: number,
      requests: [url + "/pulls/7"],
    });
  });

  test("retries other lookup failures", async () => {
    await expect(
      lookup(() => new Response(null, { status: 503 })),
    ).rejects.toBeInstanceOf(ProviderError);
  });

  test("never lets a base-repository label override fork evidence", async () => {
    const base = pull({ repo: baseRepository });
    expect(await lookup(base, { head_repository: forkRepository })).toEqual({
      fork: true,
      pull: null,
      requests: [],
    });
    expect(await lookup(base, { pull_requests: [forkPull] })).toEqual({
      fork: true,
      pull: null,
      requests: [],
    });
    expect(await lookup(base, { pull_requests: [unknownPull] })).toEqual({
      fork: null,
      pull: 7,
      requests: [url + "/pulls/7"],
    });
  });

  test.each([null, 0, -7, 1.5, Number.NaN, 2 ** 53])(
    "ignores the issue value %p",
    async (issue) => {
      expect(await lookup(pull({ repo: baseRepository }), {}, issue)).toEqual({
        fork: null,
        pull: null,
        requests: [],
      });
    },
  );
});

const ignoredLabelCases: [
  string,
  Pick<TriggerRun, "head_repository" | "pull_requests">,
  boolean | null,
][] = [
  ["pull_request_review", { pull_requests: [forkPull] }, true],
  ["pull_request_review_comment", {}, null],
  ["pull_request", { head_repository: forkRepository }, true],
  ["push", { head_repository: baseRepository }, false],
  ["workflow_dispatch", {}, false],
  ["schedule", {}, false],
  ["workflow_run", { head_repository: baseRepository }, null],
];

test.each(ignoredLabelCases)(
  "%s ignores a reserved issue label",
  async (event, fields, fork) => {
    const result = await triggerEvidence(
      {
        id: 10,
        run_attempt: 1,
        event,
        repository: baseRepository,
        ...fields,
      },
      baseRepository.id,
      "https://example.org/repos/team/app",
      unexpectedRequest,
      {},
      unexpectedRequest,
      new AbortController().signal,
      7,
    );
    expect(result.fork).toBe(fork);
  },
);
