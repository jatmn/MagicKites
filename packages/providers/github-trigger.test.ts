import { describe, expect, test } from "bun:test";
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
