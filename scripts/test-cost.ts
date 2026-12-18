import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { resolveDiffBaseRef } from "./check-format.ts";

const root = resolve(import.meta.dir, "..");
function git(...args: string[]) {
  return execFileSync("git", ["--literal-pathspecs", ...args], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}

export function category(file: string) {
  if (
    /(^|\/)(tests?|__tests__|fixtures|__fixtures__|__snapshots__)\//.test(
      file,
    ) ||
    /\.(test|spec)\.[cm]?[jt]sx?$/.test(file) ||
    file === "runner/smoke-image.sh" ||
    file === "scripts/verify-runner-oom.sh"
  )
    return "tests";
  if (
    /^(apps|packages|tools|runner)\//.test(file) &&
    (/\.(?:[cm]?[jt]sx?|html|css|sql|py|sh)$/.test(file) ||
      file.endsWith("/Dockerfile") ||
      file.startsWith("runner/hooks/"))
  )
    return "product";
}

export type Inventory = { tests: number; product: number };
export function inventory(ref: string): Inventory {
  const counts = { tests: 0, product: 0 };
  // With -z the path ends at NUL, even when it contains a newline or colon.
  const files = git("grep", "-I", "-c", "-z", "[^[:space:]]", ref, "--");
  for (const [, path, count] of files.matchAll(/([^\0]+)\0(\d+)\n/g)) {
    const kind = category(String(path).slice(ref.length + 1));
    if (kind) counts[kind] += Number(count);
  }
  return counts;
}

export const testAllowance = (product: number) =>
  Math.floor((Math.max(0, product) * 3) / 10);
export function summarize(
  added: number,
  removed: number,
  productAdded: number,
  productRemoved: number,
) {
  const product = productAdded - productRemoved;
  const growth = added - removed,
    churn = added + removed;
  const over = growth >= 30 && growth > testAllowance(product);
  return {
    added,
    removed,
    productAdded,
    productRemoved,
    product,
    growth,
    churn,
    over,
    warn: over || churn >= 100,
  };
}
export type Diff = ReturnType<typeof summarize>;

export function testCost(base: string, head?: string): Diff {
  const range = head ? [base, head] : [base];
  const paths: Record<keyof Inventory, string[]> = { tests: [], product: [] };
  for (const file of git(
    "diff",
    "--no-renames",
    "--name-only",
    "-z",
    ...range,
    "--",
  ).split("\0")) {
    const kind = category(file);
    if (kind) paths[kind].push(file);
  }
  // Count both sides of rewrites and moves, including lines beginning with ++ or --.
  function count(files: string[]) {
    if (!files.length) return [0, 0] as const;
    const patch = git(
      "diff",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "-U0",
      ...range,
      "--",
      ...files,
    );
    let added = 0,
      removed = 0,
      hunk = false;
    for (const line of patch.split("\n")) {
      if (line.startsWith("diff --git ")) hunk = false;
      if (line.startsWith("@@ ")) hunk = true;
      if (!hunk || !line.slice(1).trim()) continue;
      if (line.startsWith("+")) added++;
      if (line.startsWith("-")) removed++;
    }
    return [added, removed] as const;
  }
  const extra = { tests: 0, product: 0 };
  if (!head) {
    for (const file of git(
      "ls-files",
      "-z",
      "--others",
      "--exclude-standard",
    ).split("\0")) {
      const kind = category(file);
      const path = resolve(root, file);
      if (!kind || !lstatSync(path).isFile()) continue;
      const text = readFileSync(path, "utf8");
      if (!text.includes("\0"))
        extra[kind] += text.split("\n").filter((line) => line.trim()).length;
    }
  }
  const [added, removed] = count(paths.tests);
  const [plus, minus] = count(paths.product);
  return summarize(added + extra.tests, removed, plus + extra.product, minus);
}

export const testCostFix =
  "Add a `Test cost:` line to the PR description naming the distinct risk and why a cheaper check cannot cover it.";
export const explained = (body?: string | null) =>
  /^Test cost:[ \t]+\S/im.test(body ?? "");

export function testCostVerdict(diff: Diff, body?: string | null) {
  if (diff.over && !explained(body)) return "CHANGES_REQUESTED";
  if (!diff.churn && !diff.productAdded && !diff.productRemoved)
    return "NO_CHANGES";
  if (diff.warn || diff.growth < 0 || (diff.productAdded && !diff.churn))
    return "ADVISORY";
  return "PASS";
}

export function checkTestCost() {
  const base = resolveDiffBaseRef(root);
  if (!base) throw new Error("Cannot resolve test cost base");
  const pr = process.env.GITHUB_EVENT_NAME === "pull_request";
  const diff = testCost(base, process.env.GITHUB_ACTIONS ? "HEAD" : undefined);
  const message = `Tests +${diff.added}/-${diff.removed} (net ${diff.growth}, churn ${diff.churn}), production net ${diff.product} nonblank lines.`;
  console.log(message);
  if (!diff.warn) return;
  console.warn(
    `::warning title=Review test cost::${message} Check fixture reuse, unique failures and timing.`,
  );
  if (!diff.over) return;
  if (!pr) return console.log(testCostFix);
  const event = JSON.parse(
    readFileSync(process.env.GITHUB_EVENT_PATH ?? "", "utf8"),
  );
  if (testCostVerdict(diff, event.pull_request.body) === "CHANGES_REQUESTED") {
    console.error(
      `::error title=Test cost — CHANGES_REQUESTED::${message} ${testCostFix}`,
    );
    process.exit(1);
  }
}

if (import.meta.main) {
  if (process.argv.includes("--inventory")) {
    const { tests, product } = inventory("HEAD");
    console.log(
      `Tests and fixtures ${tests}, production ${product} nonblank lines. Test/production ${product ? ((100 * tests) / product).toFixed(2) + "%" : "n/a"}. Lines above 30% goal ${Math.max(0, tests - testAllowance(product))}.`,
    );
  } else checkTestCost();
}
