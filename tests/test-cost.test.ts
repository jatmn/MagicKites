import { expect, test } from "bun:test";
import { category, summarize, testCostVerdict } from "../scripts/test-cost.ts";
import {
  matchesMerge,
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
  let from = "";
  updateComment(
    (_, ...args) => {
      if (!args.length) return [];
      from = args.at(-1)?.slice(5) ?? "";
    },
    1,
    body,
  );
  const comment = { user: bot, body: from.replace("[ ]", "[x]") };
  const event = {
    action: "edited",
    issue: { number: 1, state: "open", pull_request: {} },
    changes: { body: { from } },
    comment,
  };
  expect(reportNumber(event)).toBe(1);
  const patch: string[] = [];
  updateComment(
    (path, ...args) => {
      if (!args.length) return [{ id: 2, ...comment }];
      patch.push(path, ...args);
    },
    1,
    body,
  );
  expect(patch).toEqual([
    "issues/comments/2",
    "-X",
    "PATCH",
    "-f",
    "body=" + from,
  ]);
  expect(
    reportNumber({ ...event, comment: { ...comment, user: pr.user } }),
  ).toBeUndefined();
  expect(
    reportNumber({
      ...event,
      comment: { ...comment, body: comment.body + "edit" },
    }),
  ).toBeUndefined();
});

test("ignore stale or conflicting GitHub merge results", () => {
  const live = {
    ...pr,
    state: "open",
    base: { ref: "main" },
    mergeable: true,
    merge_commit_sha: "merge",
  };
  expect(matchesMerge(live, "merge", "abc")).toBe(true);
  expect(matchesMerge(live, "old", "abc")).toBe(false);
  expect(matchesMerge(live, "merge", "old")).toBe(false);
  expect(matchesMerge({ ...live, mergeable: false }, "merge", "abc")).toBe(
    false,
  );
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
