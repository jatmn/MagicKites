import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  isAuthorizedReview,
  isOwnerCommand,
  ownerCommandPayload,
  PULLFROG_VERSION,
} from "./pullfrog-command-check.mjs";

const ownerComment = {
  action: "created",
  repository: { full_name: "jatmn/MagicKites" },
  sender: { id: 12479882 },
  issue: {
    number: 97,
    pull_request: {
      url: "https://api.github.com/repos/jatmn/MagicKites/pulls/97",
    },
  },
  comment: {
    id: 5816388832,
    user: { id: 12479882 },
    body: "@pullfrog review this PR",
  },
};

const script = fileURLToPath(
  new URL("./pullfrog-command-check.mjs", import.meta.url),
);
const workflow = readFileSync(
  new URL("../.github/workflows/pullfrog.yml", import.meta.url),
  "utf8",
);

/**
 * The owner's comment event with some comment fields replaced.
 * @param {Record<string, unknown>} fields
 */
const withComment = (fields) => ({
  ...ownerComment,
  comment: { ...ownerComment.comment, ...fields },
});

/** @param {object} event */
const isCommand = (event) => isOwnerCommand("issue_comment", "jatmn", event);

/**
 * Run the command line on an event file, as the workflow does.
 * @param {unknown} event
 * @param {Record<string, string>} [overrides]
 */
function run(event, overrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), "pullfrog-test-"));
  try {
    const eventPath = join(directory, "event.json");
    const outputPath = join(directory, "output");
    writeFileSync(eventPath, JSON.stringify(event));
    // GitHub creates the output file before the step starts.
    writeFileSync(outputPath, "");
    const result = spawnSync(process.execPath, [script], {
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: "issue_comment",
        GITHUB_ACTOR: "jatmn",
        GITHUB_TRIGGERING_ACTOR: "jatmn",
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_OUTPUT: outputPath,
        ...overrides,
      },
    });
    return {
      ...result,
      output: readFileSync(outputPath, "utf8"),
      eventPath,
      eventAfter: JSON.parse(readFileSync(eventPath, "utf8")),
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/**
 * The payload text of an authorized command, which writes exactly two outputs.
 * @param {ReturnType<typeof run>} result
 */
function authorizedInput(result) {
  assert.equal(result.status, 0, result.stderr);
  const lines = result.output.trimEnd().split("\n");
  assert.equal(lines.length, 2);
  assert.equal(lines[1], "authorized=true");
  return (lines[0] ?? "").slice("payload=".length);
}

test("accepts an owner instruction on an issue or top-level PR comment", () => {
  for (const body of [
    ownerComment.comment.body,
    "@pullfrog Please review this PR.\nFocus on security.",
    "   @pullfrog review this PR",
  ])
    assert.equal(isCommand(withComment({ body })), true, body);
});

test("rejects all other actors and mismatched identities", () => {
  assert.equal(
    isOwnerCommand("issue_comment", "contributor", ownerComment),
    false,
  );
  assert.equal(isCommand(withComment({ user: { id: 987 } })), false);
  assert.equal(isCommand({ ...ownerComment, sender: { id: 987 } }), false);
  assert.equal(
    isCommand({ ...ownerComment, repository: { full_name: "someone/else" } }),
    false,
  );
});

test("rejects passive mentions and empty commands", () => {
  for (const body of [
    "Can someone ask @pullfrog?",
    "> @pullfrog review this",
    "`@pullfrog review this`",
    "    @pullfrog review this",
    "\t@pullfrog review this",
    "\n@pullfrog review this",
    "\n    @pullfrog review this",
    "@pullfrog\nPlease review this",
    "@pullfrog\n> Please review this",
    "@pullfrog\n<!-- Please review this -->",
    "@pullfrog > Please review this",
    "@pullfrog <!-- Please review this -->",
    "@pullfrog `Please review this`",
    "@pullfrog \u200B",
    "@pullfrog \u115F",
    "@pullfrog \u1160",
    "@pullfrog \u3164",
    "@pullfrog \uFFA0",
    "@pullfrog",
    "@pullfrog   ",
    "@pullfrogger review this",
  ]) {
    assert.equal(isCommand(withComment({ body })), false, body);
  }
});

test("rejects edits and unrelated events", () => {
  assert.equal(isCommand({ ...ownerComment, action: "edited" }), false);
  for (const eventName of [
    "pull_request",
    "pull_request_review_comment",
    "workflow_dispatch",
  ])
    assert.equal(
      isOwnerCommand(eventName, "jatmn", ownerComment),
      false,
      eventName,
    );
});

test("supplies native PR check context and preserves issue-only commands", () => {
  const pr = ownerCommandPayload("issue_comment", "jatmn", ownerComment);
  assert.ok(pr);
  assert.equal(pr["~pullfrog"], true);
  assert.equal(pr.version, PULLFROG_VERSION);
  assert.equal(pr.triggerer, "jatmn");
  assert.equal(pr.event.trigger, "issue_comment_created");
  assert.equal(pr.event.authorPermission, "admin");
  assert.equal(pr.event.comment_type, "issue");
  assert.equal(pr.event.comment_id, 5816388832);
  // reportStatusChecks in the pinned action returns early without these fields.
  assert.equal(pr.event.is_pr, true);
  assert.equal(pr.event.issue_number, 97);
  assert.match(pr.prompt, /pull\/97#issuecomment-5816388832/);
  assert.equal(pr.event.body, null);
  assert.ok(pr.prompt.includes(ownerComment.comment.body));
  assert.equal("checkRun" in pr, false); // Never impersonate a managed run/check.

  const issue = ownerCommandPayload("issue_comment", "jatmn", {
    ...ownerComment,
    issue: { number: 98 },
  });
  assert.ok(issue);
  assert.equal(issue.event.is_pr, undefined);
  assert.equal(issue.event.issue_number, 98);
  assert.match(issue.prompt, /issues\/98#issuecomment-5816388832/);
});

test("cannot produce agent payloads for unauthorized commands or missing targets", () => {
  assert.equal(
    ownerCommandPayload("issue_comment", "someone", ownerComment),
    undefined,
  );
  assert.equal(
    ownerCommandPayload("workflow_dispatch", "jatmn", ownerComment),
    undefined,
  );
  for (const issue of [undefined, {}, { number: 0 }, { number: "97" }]) {
    assert.throws(() =>
      ownerCommandPayload("issue_comment", "jatmn", { ...ownerComment, issue }),
    );
  }
  assert.throws(() =>
    ownerCommandPayload(
      "issue_comment",
      "jatmn",
      withComment({ id: undefined }),
    ),
  );
});

test("CLI serializes arbitrary owner text without injecting workflow outputs", () => {
  const body =
    '@pullfrog review "quoted" \\ text\r\nauthorized=false\npayload={}\n${{ secrets.NOT_A_REAL_SECRET }}';
  const payload = JSON.parse(authorizedInput(run(withComment({ body }))));
  assert.equal(payload.event.body, null);
  assert.ok(payload.prompt.includes(body));
  assert.equal(payload.event.is_pr, true);
});

test("large PR and issue commands use the original snapshot and fit action input environments", () => {
  for (const issue of [ownerComment.issue, { number: 98 }]) {
    for (const suffix of [
      "x".repeat(65500),
      '"\\'.repeat(32700),
      "界".repeat(40000),
    ]) {
      const body = `@pullfrog review this trace\n${suffix}`;
      const event = { ...withComment({ body }), issue };
      const build = run(event);
      const input = authorizedInput(build);
      const payload = JSON.parse(input);
      assert.ok(Buffer.byteLength(input) <= 64 * 1024);
      assert.ok(payload.prompt.includes(JSON.stringify(build.eventPath)));
      assert.match(payload.prompt, /read the full comment\.body/);
      assert.equal(payload.event.body, null);
      assert.equal(payload.event.issue_number, issue.number);
      assert.equal(
        payload.event.is_pr,
        "pull_request" in issue && issue.pull_request ? true : undefined,
      );
      assert.equal(build.eventAfter.comment.body, body);
      // Reproduce the runner's single INPUT_PROMPT environment transport.
      const launch = spawnSync(
        process.execPath,
        [
          "-e",
          "const p = JSON.parse(process.env.INPUT_PROMPT); process.stdout.write(String(p.event.issue_number))",
        ],
        { env: { ...process.env, INPUT_PROMPT: input }, encoding: "utf8" },
      );
      assert.equal(launch.status, 0, launch.stderr);
      assert.equal(launch.stdout, String(issue.number));
      assert.throws(
        () => ownerCommandPayload("issue_comment", "jatmn", event),
        /snapshot path/,
      );
    }
  }
});

/**
 * @param {string} source
 * @param {string} commentMarker
 */
function codeLines(source, commentMarker) {
  return source
    .split("\n")
    .filter((line) => {
      const trimmed = line.trim();
      return trimmed.length > 0 && !trimmed.startsWith(commentMarker);
    })
    .join("\n");
}

test("fixed admin authorPermission stays coupled to the owner checks", () => {
  const helper = codeLines(readFileSync(script, "utf8"), "//");
  const jobs = codeLines(workflow, "#");
  const payload = ownerCommandPayload("issue_comment", "jatmn", ownerComment);
  assert.ok(payload);
  assert.equal(payload.event.authorPermission, "admin");
  assert.match(helper, /authorPermission: "admin"/);
  const splitAt = jobs.indexOf("\n  auto-review:\n");
  assert.notEqual(splitAt, -1, "Expected the automatic review job");
  const ownerJob = jobs.slice(0, splitAt);
  assert.match(ownerJob, /\n  pullfrog:\n/, "Expected the comment job");
  // These are the checks that make the fixed value safe. Removing any of them
  // while that value remains is a failure.
  for (const pattern of [
    /github\.repository == 'jatmn\/MagicKites'/,
    /github\.actor == 'jatmn'/,
    /github\.event\.comment\.user\.id == 12479882/,
    /github\.triggering_actor == 'jatmn'/,
    /github\.run_attempt == 1/,
  ]) {
    assert.match(ownerJob, pattern);
  }
  for (const pattern of [
    /actor !== "jatmn"/,
    /event\?\.sender\?\.id !== OWNER_ID/,
    /event\?\.comment\?\.user\?\.id !== OWNER_ID/,
    /GITHUB_TRIGGERING_ACTOR !== "jatmn"/,
    /GITHUB_RUN_ATTEMPT !== "1"/,
  ]) {
    assert.match(helper, pattern);
  }
});

test("workflow uses the verified payload, matching pinned action, and owner-only trigger", () => {
  assert.ok(
    workflow.includes("prompt: ${{ steps.authorize.outputs.payload }}"),
  );
  assert.ok(
    workflow.includes(
      `uses: pullfrog/pullfrog@9eb4e93d38160a21b0e85b759ab8ea9fecaf5e58 # v${PULLFROG_VERSION}`,
    ),
  );
  assert.match(workflow, /status_checks: enabled/);
  assert.match(workflow, /github\.run_attempt == 1/);
  assert.match(workflow, /if: steps\.authorize\.outputs\.authorized == 'true'/);
  assert.match(
    workflow,
    /ref: \$\{\{ github\.event\.repository\.default_branch \}\}/,
  );
  assert.match(workflow, /github\.event_name == 'issue_comment'/);
  assert.match(workflow, /github\.event_name == 'workflow_dispatch'/);
  assert.match(workflow, /github\.actor == 'pullfrog\[bot\]'/);
  assert.match(workflow, /model: openai\/gpt-sol/);
  assert.match(workflow, /github\.triggering_actor == 'jatmn'/);
  assert.doesNotMatch(
    workflow,
    /\$\{\{\s*secrets\.|OPENCODE_API_KEY|PULLFROG_MODEL/,
  );
});

test("invisible Unicode instructions cannot authorize issue or PR commands", () => {
  for (const issue of [ownerComment.issue, { number: 98 }]) {
    const visible = run({ ...ownerComment, issue });
    assert.equal(visible.status, 0, visible.stderr);
    assert.ok(visible.output.split("\n").includes("authorized=true"));
    for (const filler of ["\u115F", "\u1160", "\u3164", "\uFFA0"]) {
      const body = `@pullfrog ${filler}`;
      const result = run({ ...withComment({ body }), issue });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(
        result.output,
        "",
        `invisible instruction U+${(filler.codePointAt(0) ?? 0).toString(16)}`,
      );
    }
  }
});

test("other actors, reruns and unrelated events cannot authorize the agent", () => {
  /** @type {Array<[object, Record<string, string>?]>} */
  const cases = [
    [ownerComment, { GITHUB_ACTOR: "contributor" }],
    [ownerComment, { GITHUB_TRIGGERING_ACTOR: "contributor" }],
    [ownerComment, { GITHUB_RUN_ATTEMPT: "2" }],
    [ownerComment, { GITHUB_EVENT_NAME: "workflow_dispatch" }],
    [ownerComment, { GITHUB_EVENT_NAME: "pull_request" }],
    [ownerComment, { GITHUB_EVENT_NAME: "pull_request_review_comment" }],
    [{ ...ownerComment, action: "edited" }],
    [{ ...ownerComment, sender: { id: 999 } }],
    [{ ...ownerComment, repository: { full_name: "someone/else" } }],
    [withComment({ user: { id: 999 } })],
  ];
  for (const [event, env] of cases) {
    const result = run(event, env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.output, "");
  }
});

const reviewOwner = { id: 12479882, login: "jatmn" };
const api = {
  apiUrl: "https://api.github.test",
  repository: "jatmn/MagicKites",
  token: "fixture-token",
};

function review(trigger = "pull_request_opened", fields = {}) {
  return {
    "~pullfrog": true,
    triggerer: "another-pusher",
    event: { trigger, is_pr: true, issue_number: 7, ...fields },
  };
}

test("accepts opening a PR, marking it ready, and pushing to it, including drafts", async (t) => {
  /** @type {ReadonlyArray<readonly [string, boolean]>} */
  const cases = [
    ["pull_request_opened", false],
    ["pull_request_opened", true],
    ["pull_request_ready_for_review", false],
    ["pull_request_synchronize", false],
    ["pull_request_synchronize", true],
  ];
  for (const [trigger, draft] of cases) {
    const fetch = t.mock.method(
      globalThis,
      "fetch",
      /** @param {string | URL | Request} url @param {RequestInit} [init] */
      async (url, init) => {
        const headers = /** @type {Record<string, string> | undefined} */ (
          init?.headers
        );
        assert.equal(
          url,
          "https://api.github.test/repos/jatmn/MagicKites/pulls/7",
        );
        assert.equal(headers?.Authorization, "Bearer fixture-token");
        assert.ok(init?.signal instanceof AbortSignal);
        return Response.json({ user: reviewOwner, draft });
      },
    );
    try {
      assert.equal(
        await isAuthorizedReview(review(trigger), api),
        true,
        trigger,
      );
      assert.equal(fetch.mock.callCount(), 1);
    } finally {
      fetch.mock.restore();
    }
  }
});

test("rejects invalid and unrelated dispatches before calling GitHub", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch");
  for (const payload of [
    null,
    {},
    { event: review().event },
    review("issue_comment_created"),
    review(undefined, { is_pr: false }),
    review(undefined, { issue_number: "7" }),
    review(undefined, { issue_number: 0 }),
  ]) {
    assert.equal(await isAuthorizedReview(payload, api), false);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("requires both author identifiers, even when the owner pushes", async (t) => {
  const authors = [
    null,
    { ...reviewOwner, id: 1 },
    { ...reviewOwner, login: "another-author" },
  ];
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ user: authors.shift() }),
  );
  const payload = {
    ...review("pull_request_synchronize"),
    triggerer: reviewOwner.login,
  };
  for (let i = 0; i < 3; i++) {
    assert.equal(await isAuthorizedReview(payload, api), false);
  }
});

test("retries a timed-out response body and an upstream failure", async (t) => {
  const timeout = t.mock.method(AbortSignal, "timeout", () =>
    AbortSignal.abort(new DOMException("timed out", "TimeoutError")),
  );
  /** @type {Array<(signal: AbortSignal | null | undefined) => Promise<Response>>} */
  const responses = [
    async (signal) =>
      /** @type {Response} */ (
        /** @type {unknown} */ ({
          ok: true,
          json: async () => signal?.throwIfAborted(),
        })
      ),
    async () => new Response(null, { status: 503 }),
    async () => Response.json({ user: reviewOwner }),
  ];
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    /** @param {string | URL | Request} _url @param {RequestInit} [init] */
    async (_url, init) => {
      const next = responses.shift();
      assert.ok(next);
      return next(init?.signal);
    },
  );
  assert.equal(await isAuthorizedReview(review(), api), true);
  assert.equal(fetch.mock.callCount(), 3);
  assert.deepEqual(
    timeout.mock.calls.map((call) => call.arguments),
    [[10_000], [10_000], [10_000]],
  );
});

test("fails after three transient errors", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("fetch failed");
  });
  await assert.rejects(
    isAuthorizedReview(review(), api),
    /Could not verify PR #7 author/,
  );
  assert.equal(fetch.mock.callCount(), 3);
});

test("fails immediately for access errors and rate limits", async (t) => {
  const errors = [
    { status: 403 },
    { status: 429 },
    { status: 503, headers: { "Retry-After": "60" } },
  ];
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async () => new Response(null, errors.shift()),
  );
  for (const [index, status] of [403, 429, 503].entries()) {
    await assert.rejects(isAuthorizedReview(review(), api), (error) => {
      const cause = error instanceof Error ? error.cause : undefined;
      assert.equal(
        cause instanceof Error ? cause.message : undefined,
        `GitHub HTTP ${status}`,
      );
      return true;
    });
    assert.equal(fetch.mock.callCount(), index + 1);
  }
});

test("requires verified author on the automatic review step", () => {
  const [, automatic] = workflow.split("\n  auto-review:\n");
  assert.ok(automatic, "Expected the automatic review job");
  const job = automatic.split(/^ {2}\S/m, 1)[0];
  assert.ok(job);
  const condition = job.match(/^ {4}if: >-\n((?: {6}\S[^\n]*\n)+)/m)?.[1];
  assert.ok(
    condition
      ?.split("\n")
      .includes("      github.repository == 'jatmn/MagicKites' &&"),
  );
  const steps = job.split(/^ {6}- /m);
  const authorize = steps.find((step) =>
    step.startsWith("name: Verify the pull request author\n"),
  );
  const review = steps.find((step) =>
    step.startsWith("name: Review the pull request\n"),
  );
  assert.ok(authorize && review, "Expected authorization and review steps");
  assert.ok(steps.indexOf(authorize) < steps.indexOf(review));
  assert.ok(authorize.split("\n").includes("        id: authorize"));
  assert.ok(
    authorize
      .split("\n")
      .includes(
        "        run: node scripts/pullfrog-command-check.mjs --review",
      ),
  );
  assert.ok(
    review
      .split("\n")
      .includes("        if: steps.authorize.outputs.authorized == 'true'"),
  );
  assert.match(
    review,
    /^ {8}uses: pullfrog\/pullfrog@[0-9a-f]{40}(?: +#.*)?$/m,
  );
  const [, withInputs] = review.split("\n        with:\n");
  const inputs = withInputs?.split(/^ {8}\S/m, 1)[0];
  assert.ok(
    inputs?.split("\n").includes("          prompt: ${{ inputs.prompt }}"),
  );
});
