import { expect, mock, test } from "bun:test";
import { category, summarize, testCostVerdict } from "../scripts/test-cost.ts";
import {
  refreshReport,
  report,
  reportNumber,
  syncReview,
  updateComment,
} from "../scripts/test-cost-report.ts";

const bot = { login: "github-actions[bot]" };
const pr = { head: { sha: "abc" }, body: null, user: { login: "contributor" } };
const growth = summarize(32, 2, 100, 1);

test("count test helpers, fixtures and smoke checks before classifying production", () => {
  for (const file of [
    "tests/setup.ts",
    "apps/web/view.test.tsx",
    "packages/control/engine/fixtures/request.json",
    "scripts/tool.test.mjs",
    "runner/smoke-image.sh",
  ]) {
    expect(category(file)).toBe("tests");
  }
  for (const file of [
    "apps/web/view.tsx",
    "tools/release.ts",
    "packages/control/migrations/001.sql",
    "runner/hooks/environment",
  ]) {
    expect(category(file)).toBe("product");
  }
  expect(category("scripts/lint.ts")).toBeUndefined();
});

test("only excess growth needs a reason, including test-only additions", () => {
  expect(testCostVerdict(summarize(29, 0, 0, 0))).toBe("PASS");
  expect(testCostVerdict(summarize(30, 0, 100, 0))).toBe("PASS");
  expect(testCostVerdict(summarize(30, 0, 0, 0))).toBe("CHANGES_REQUESTED");
  expect(testCostVerdict(growth, "Test cost: \nother")).toBe(
    "CHANGES_REQUESTED",
  );
  expect(testCostVerdict(growth, "Test cost: process recovery")).toBe(
    "ADVISORY",
  );
  expect(testCostVerdict(summarize(50, 50, 0, 0))).toBe("ADVISORY");
  expect(testCostVerdict(summarize(0, 0, 1, 0))).toBe("ADVISORY");
});

test("cleanup credit is capped by the actual gap closed, and refresh only toggles the bot control", () => {
  const body = report(
    summarize(0, 10, 0, 10),
    { tests: 80, product: 100 },
    { tests: 70, product: 90 },
    pr,
  );
  expect(body).toContain("closes 7 lines (14.00%)");
  const from = body + "\n\n- [ ] 🔄 **Re-run test cost**";
  const comment = { user: bot, body: from.replace("[ ]", "[x]") };
  const event = {
    action: "edited",
    issue: { number: 1, state: "open", pull_request: {} },
    changes: { body: { from } },
    comment,
  };
  expect(reportNumber(event)).toBe(1);
  const patch = mock(() => [{ id: 2, ...comment }]);
  updateComment(patch, 1, body);
  expect(patch).toHaveBeenLastCalledWith(
    "issues/comments/2",
    "-X",
    "PATCH",
    "-f",
    "body=" + from,
  );
  const edit = (change: Partial<typeof comment>) =>
    reportNumber({ ...event, comment: { ...comment, ...change } });
  expect(edit({ user: pr.user })).toBeUndefined();
  expect(edit({ body: comment.body + "edit" })).toBeUndefined();
});

test("retry stale merge and description reads, fail on persistent instability", () => {
  const live = {
    ...pr,
    state: "open",
    base: { ref: "main" },
    mergeable: true,
    merge_commit_sha: "merge",
  };
  const pending = { ...live, mergeable: null };
  const changes = [
    { merge_commit_sha: "old" },
    { head: { sha: "new" } },
    { body: "Test cost: explained" },
    { mergeable: false },
  ];
  const unstable = changes.flatMap((change) => [live, { ...live, ...change }]);
  const reads = [...unstable, pending, pending, live, live];
  const writes: string[] = [];
  function api(path: string, ...args: string[]) {
    if (path === "pulls/1") return reads.shift() ?? pending;
    if (args.length) writes.push(path);
    return [];
  }
  const prepare = () => ({
    merge: live.merge_commit_sha,
    head: live.head.sha,
    diff: summarize(1, 0, 0, 0),
    body: "report",
  });
  const refresh = () => refreshReport({ number: 1 }, api, prepare, () => {});
  refresh();
  expect(reads).toHaveLength(0);
  expect(refresh).toThrow("stable merge");
  expect(writes).toEqual(["issues/1/comments"]);
});

test("block on the current commit once, then dismiss only our own request", () => {
  expect(
    report(growth, { tests: 0, product: 0 }, { tests: 30, product: 99 }, pr),
  ).toContain("state=CHANGES_REQUESTED head=abc");
  const writes: string[] = [];
  const request = {
    id: 1,
    user: bot,
    body: "",
    state: "CHANGES_REQUESTED",
    commit_id: pr.head.sha,
  };
  function api(path: string, ...args: string[]) {
    if (!args.length)
      return request.body
        ? [
            request,
            { ...request, id: 2, user: pr.user },
            { ...request, id: 3, body: "unrelated" },
          ]
        : [];
    writes.push(path);
    if (args.includes("POST")) {
      expect(args).toContain("event=REQUEST_CHANGES");
      expect(args).toContain("commit_id=abc");
      request.body = args.at(-1)?.slice(5) ?? "";
    }
    return request;
  }
  syncReview(api, 1, pr, growth);
  syncReview(api, 1, pr, growth);
  syncReview(api, 1, { ...pr, body: "Test cost: restart" }, growth);
  expect(writes).toEqual(["pulls/1/reviews", "pulls/1/reviews/1/dismissals"]);
});
