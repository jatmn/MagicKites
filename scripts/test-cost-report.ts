import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  explained,
  inventory,
  testAllowance,
  testCost,
  testCostFix,
  testCostVerdict,
  type Diff,
  type Inventory,
} from "./test-cost.ts";

type Entry = {
  id: number;
  user: { login: string };
  body: string;
  state?: string;
  commit_id?: string;
};
type Event = {
  number?: number;
  action?: string;
  issue?: { number: number; state: string; pull_request?: unknown };
  comment?: Pick<Entry, "user" | "body">;
  changes?: { body?: { from: string } };
};
type PullRequest = {
  head: { sha: string };
  body: string | null;
  user: { login: string };
  state: string;
  base: { ref: string };
  mergeable: boolean | null;
  merge_commit_sha: string | null;
};
type Api = (path: string, ...args: string[]) => unknown;

const marker = "<!-- magickites-test-cost -->";
const refresh = "- [ ] 🔄 **Re-run test cost**";

const normalize = (body?: string) => body?.replaceAll("\r\n", "\n").trimEnd();

// GitHub lets editors of a comment toggle its checkboxes. Only accept that one edit.
export function reportNumber(event: Event) {
  if (!event.issue) return event.number;
  const { issue, comment, changes } = event;
  if (
    event.action !== "edited" ||
    !issue.pull_request ||
    issue.state !== "open" ||
    comment?.user?.login !== "github-actions[bot]"
  )
    return;
  const before = normalize(changes?.body?.from);
  const after = normalize(comment.body);
  if (!before?.startsWith(marker) || !before.endsWith("\n" + refresh)) return;
  if (after?.replace(/^- \[[xX]\] /m, "- [ ] ") === before && after !== before)
    return issue.number;
}

function percent(numerator: number, denominator: number) {
  if (denominator <= 0) return "n/a";
  const value = (100 * numerator) / denominator;
  if (value && Math.abs(value) < 0.01) return value > 0 ? "<0.01%" : ">-0.01%";
  return value.toFixed(2) + "%";
}
const lines = (n: number) => n.toLocaleString("en-US");
const signed = (n: number) => (n > 0 ? "+" + lines(n) : lines(n));

const gap = (snapshot: Inventory) =>
  Math.max(0, snapshot.tests - testAllowance(snapshot.product));
// Initial snapshot in #385. Keep the reference fixed across PRs.
const initialGap = gap({ tests: 92457, product: 106250 });

function progress(before: Inventory, after: Inventory) {
  const start = gap(before),
    end = gap(after);
  const reduction = Math.max(0, before.tests - after.tests);
  const contribution = Math.min(reduction, Math.max(0, start - end));
  const delta =
    100 * (after.tests / after.product - before.tests / before.product);
  const change =
    before.product && after.product
      ? signed(Number(delta.toFixed(3))) + " percentage points"
      : "n/a";
  const overall = initialGap - end;
  const summary = overall
    ? `has ${overall < 0 ? "grown" : "shrunk"} by ${lines(Math.abs(overall))} lines (${percent(Math.abs(overall), initialGap)})`
    : "is unchanged";
  return [
    "#### 🎯 Progress toward 30%",
    `**${lines(start)} → ${lines(end)}** lines above goal · ${change}`,
    reduction
      ? `🧹 This PR removes **${lines(reduction)}** net test lines` +
        (start
          ? ` and closes ${lines(contribution)} lines (${percent(contribution, start)}) of the prior gap.`
          : ".")
      : "This PR makes no net test reduction.",
    `Compared with [#385](https://github.com/jatmn/MagicKites/issues/385) (\`626d6da\`), the projected gap ${summary}, including production changes.`,
  ].join("\n\n");
}

function verdictTitle(state: ReturnType<typeof testCostVerdict>, diff: Diff) {
  if (state === "CHANGES_REQUESTED") return "🚫 CHANGES REQUESTED";
  if (state === "NO_CHANGES") return "ℹ️ No measured changes";
  if (diff.over) return "📝 Explanation provided";
  if (diff.growth < 0) return "🧹 Cleanup";
  if (diff.warn) return "⚠️ Review test churn";
  if (state === "ADVISORY") return "🔍 Check existing coverage";
  return "✅ No explanation required";
}

function requiredChange(diff: Diff) {
  return [
    `Tests grew by **${lines(diff.growth)} lines** (production net **${signed(diff.product)}**). The PR exceeds the 30% allowance for changes adding at least 30 net test lines.`,
    `**Required change** — ${testCostFix} You can also consolidate redundant tests while preserving distinct coverage.`,
  ].join("\n\n");
}

export function report(
  diff: Diff,
  before: Inventory,
  after: Inventory,
  pr: Pick<PullRequest, "body" | "head">,
) {
  const {
    added,
    removed,
    growth,
    churn,
    productAdded,
    productRemoved,
    product,
    over,
    warn,
  } = diff;
  const state = testCostVerdict(diff, pr.body);
  const notes = [];
  if (over && state === "ADVISORY")
    notes.push(
      "Check that the explanation identifies a distinct risk and rules out a cheaper fixture.",
    );
  if (warn)
    notes.push(
      "Check for duplicated setup, unrelated rewrites and avoidable waits.",
    );
  if (productAdded && !churn)
    notes.push(
      "Production changed without test edits. Identify the existing regression check or the missing case.",
    );
  if (growth < 0)
    notes.push(
      "Verify that each removed assertion is covered elsewhere or the behavior was retired.",
    );
  const table = [
    "| Nonblank lines | Base | Added | Removed | Net | After merge |",
    "|:--|--:|--:|--:|--:|--:|",
    `| 🧪 Tests and fixtures | ${lines(before.tests)} | +${lines(added)} | −${lines(removed)} | **${signed(growth)}** | ${lines(after.tests)} |`,
    `| 🛠️ Production | ${lines(before.product)} | +${lines(productAdded)} | −${lines(productRemoved)} | **${signed(product)}** | ${lines(after.product)} |`,
    `| Tests / production | ${percent(before.tests, before.product)} | ${percent(added, productAdded)} | — | ${percent(growth, product)} | **${percent(after.tests, after.product)}** |`,
  ].join("\n");
  return [
    marker + `\n<!-- test-cost state=${state} head=${pr.head.sha} -->`,
    `### ${verdictTitle(state, diff)} · Test cost · \`${pr.head.sha.slice(0, 8)}\``,
    state === "CHANGES_REQUESTED"
      ? requiredChange(diff)
      : state === "NO_CHANGES"
        ? "No measured tests, fixtures or production lines changed."
        : "",
    table,
    `${warn && !over ? "⚠️ " : ""}**Test churn** · ${lines(churn)} lines added + removed`,
    notes.length
      ? "#### 🔎 Reviewer checks\n\n" +
        notes.map((note) => "- " + note).join("\n")
      : "",
    "---",
    progress(before, after),
    "---",
    `[Test cost policy](https://github.com/jatmn/MagicKites/blob/${process.env.GITHUB_SHA ?? "main"}/docs/test-cost.md) · Line counts estimate maintenance cost. They do not measure executed coverage. Net ratio needs positive production growth.`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

function* botEntries(api: Api, path: string, prefix: string) {
  for (let page = 1; ; page++) {
    const entries = api(`${path}?per_page=100&page=${page}`) as Entry[];
    for (const entry of entries) {
      if (
        entry.user?.login === "github-actions[bot]" &&
        entry.body?.startsWith(prefix)
      )
        yield entry;
    }
    if (entries.length < 100) return;
  }
}

export function updateComment(api: Api, number: number, body: string | null) {
  const path = `issues/${number}/comments`;
  const existing = botEntries(api, path, marker).next().value;
  if (!existing && !body) return;
  const next =
    (body ?? marker + "\nℹ️ No measured line changes remain.") +
    "\n\n" +
    refresh;
  if (existing?.body === next) return;
  api(
    existing ? `issues/comments/${existing.id}` : path,
    "-X",
    existing ? "PATCH" : "POST",
    "-f",
    "body=" + next,
  );
}

const reviewMarker = "<!-- magickites-test-cost-review -->";

// One request per unresolved violation. Never approve a PR or dismiss someone else's review.
export function syncReview(
  api: Api,
  number: number,
  pr: Pick<PullRequest, "user" | "head" | "body">,
  diff: Diff,
) {
  const path = `pulls/${number}/reviews`;
  const active = [...botEntries(api, path, reviewMarker)].filter(
    (r) => r.state === "CHANGES_REQUESTED",
  );
  if (testCostVerdict(diff, pr.body) === "CHANGES_REQUESTED") {
    if (active.length || pr.user?.login === "github-actions[bot]") return;
    const body = `${reviewMarker}\n### 🚫 Test cost · CHANGES REQUESTED\n\n${requiredChange(diff)}`;
    const review = api(
      path,
      "-X",
      "POST",
      "-f",
      "event=REQUEST_CHANGES",
      "-f",
      "commit_id=" + pr.head.sha,
      "-f",
      "body=" + body,
    ) as Entry;
    if (
      review.state !== "CHANGES_REQUESTED" ||
      review.commit_id !== pr.head.sha
    ) {
      throw new Error(
        "Could not verify the test cost change request for this commit",
      );
    }
  } else {
    for (const review of active) {
      api(
        `${path}/${review.id}/dismissals`,
        "-X",
        "PUT",
        "-f",
        "message=The test cost explanation requirement is satisfied.",
      );
    }
  }
}

// GitHub can retain the opening base SHA after regenerating the merge against newer main.
// Match the exact GitHub merge and its PR parent, then measure against its first parent.
function matchesMerge(pr: PullRequest, merge: string, head: string) {
  return (
    pr.state === "open" &&
    pr.base.ref === "main" &&
    pr.mergeable === true &&
    pr.merge_commit_sha === merge &&
    pr.head.sha === head
  );
}

const run = (cmd: string, ...args: string[]) =>
  execFileSync(cmd, args, {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  }).trim();

// Only read the fetched objects. Never check out or execute PR code.
function prepareReport(number: number, pr: PullRequest, manual: boolean) {
  try {
    run(
      "git",
      "-c",
      "credential.helper=!gh auth git-credential",
      "fetch",
      "--no-tags",
      "--depth=2",
      "origin",
      `refs/pull/${number}/merge`,
    );
  } catch (error) {
    console.warn("Could not fetch the PR merge ref", error);
    return;
  }
  const [merge, base, head] = run(
    "git",
    "rev-parse",
    "FETCH_HEAD",
    "FETCH_HEAD^1",
    "FETCH_HEAD^2",
  ).split("\n");
  if (!merge || !base || !head || !matchesMerge(pr, merge, head)) return;
  const diff = testCost(base, merge);
  const showReport =
    manual ||
    testCostVerdict(diff, pr.body) !== "NO_CHANGES" ||
    explained(pr.body);
  const body = showReport
    ? report(diff, inventory(base), inventory(merge), pr)
    : null;
  return { merge, head, diff, body };
}

export function refreshReport(
  event: Event,
  api: Api,
  prepare = prepareReport,
  pause: (ms: number) => void = Bun.sleepSync,
) {
  const number = reportNumber(event);
  if (!number || !Number.isSafeInteger(number) || number <= 0) return;
  const current = () => api(`pulls/${number}`) as PullRequest;
  // Allow about two minutes for GitHub to regenerate the merge within the five-minute job.
  for (let attempt = 0; attempt < 15; attempt++) {
    if (attempt) pause(Math.min(1000 * 2 ** (attempt - 1), 10_000));
    const pr = current();
    if (pr.state !== "open" || pr.base.ref !== "main") return;
    if (pr.mergeable === false) {
      return updateComment(
        api,
        number,
        marker +
          "\n⚠️ Test cost unavailable until merge conflicts are resolved.",
      );
    }
    if (pr.mergeable == null) continue;
    const result = prepare(number, pr, Boolean(event.issue));
    if (!result) continue;
    const { merge, head, diff, body } = result;
    // The ref or explanation may have changed while we measured the diff.
    const live = current();
    if (
      !matchesMerge(live, merge, head) ||
      explained(live.body) !== explained(pr.body)
    )
      continue;
    updateComment(api, number, body);
    return syncReview(api, number, live, diff);
  }
  throw new Error(`GitHub did not provide a stable merge for PR #${number}`);
}

if (import.meta.main) {
  const api: Api = (path, ...args) =>
    JSON.parse(
      run(
        "gh",
        "api",
        `repos/${process.env.GITHUB_REPOSITORY}/${path}`,
        ...args,
      ),
    );

  const event = JSON.parse(
    readFileSync(process.env.GITHUB_EVENT_PATH ?? "", "utf8"),
  );
  refreshReport(event, api);
}
