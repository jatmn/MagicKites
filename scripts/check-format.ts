import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";

export type FormatScope = "changed-lines" | "all";

export interface FormatCheckFailure {
  file: string;
  reason: string;
  lines?: number[];
}

export interface FormatCheckResult {
  scope: FormatScope;
  checkedFiles: number;
  failures: FormatCheckFailure[];
}

const FORMATTABLE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".jsonc",
  ".css",
  ".html",
  ".md",
  ".yml",
  ".yaml",
  ".toml",
]);

export function isFormattableFile(relPath: string): boolean {
  const ext = extname(relPath).toLowerCase();
  return FORMATTABLE_EXTENSIONS.has(ext);
}

/** Parse `@@ -oldStart,oldCount +newStart,newCount @@` headers from a `-U0` diff. */
export function parseChangedLineNumbers(unifiedZeroDiff: string): Set<number> {
  const changed = new Set<number>();
  const hunkRe = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm;
  for (const match of unifiedZeroDiff.matchAll(hunkRe)) {
    const start = Number(match[1]);
    const count = match[2] !== undefined ? Number(match[2]) : 1;
    for (let i = 0; i < count; i += 1) {
      changed.add(start + i);
    }
  }
  return changed;
}

interface FormatHunk {
  origStart: number;
  origCount: number;
  fmtStart: number;
  fmtCount: number;
}

function parseFormatHunks(unifiedZeroDiff: string): FormatHunk[] {
  const hunks: FormatHunk[] = [];
  const hunkRe = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm;
  for (const match of unifiedZeroDiff.matchAll(hunkRe)) {
    const origStart = Number(match[1]);
    const origCount = match[2] !== undefined ? Number(match[2]) : 1;
    const fmtStart = Number(match[3]);
    const fmtCount = match[4] !== undefined ? Number(match[4]) : 1;
    hunks.push({ origStart, origCount, fmtStart, fmtCount });
  }
  return hunks;
}

function computeFormatHunks(original: string, formatted: string): FormatHunk[] {
  const scratch = mkdtempSync(join(tmpdir(), "magickites-fmt-diff-"));
  try {
    const origFile = join(scratch, "orig");
    const fmtFile = join(scratch, "fmt");
    writeFileSync(origFile, original, "utf8");
    writeFileSync(fmtFile, formatted, "utf8");
    const diff = Bun.spawnSync(
      [
        "git",
        "diff",
        "--no-index",
        "--diff-algorithm=histogram",
        "-U0",
        "--no-color",
        "--",
        origFile,
        fmtFile,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    // git diff --no-index exits 1 when files differ, 0 when equal, >1 on error.
    if (diff.exitCode !== 0 && diff.exitCode !== 1) {
      throw new Error(
        `git diff --no-index failed: ${diff.stderr.toString().trim()}`,
      );
    }
    return parseFormatHunks(diff.stdout.toString());
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function stripLeadingIndent(content: string): string {
  return content
    .split("\n")
    .map((line) => line.trimStart())
    .join("\n");
}

function collectHunkChangedLines(
  hunk: FormatHunk,
  changedLines: ReadonlySet<number>,
): { changedInHunk: number[]; hasUntouchedLine: boolean } {
  if (hunk.origCount === 0) {
    if (
      (hunk.origStart === 0 && changedLines.has(1)) ||
      (changedLines.has(hunk.origStart) && changedLines.has(hunk.origStart + 1))
    ) {
      return {
        changedInHunk: [Math.max(1, hunk.origStart)],
        hasUntouchedLine: false,
      };
    }
    return { changedInHunk: [], hasUntouchedLine: false };
  }

  const changedInHunk: number[] = [];
  let hasUntouchedLine = false;
  for (let i = 0; i < hunk.origCount; i += 1) {
    const lineNum = hunk.origStart + i;
    if (changedLines.has(lineNum)) changedInHunk.push(lineNum);
    else hasUntouchedLine = true;
  }
  return { changedInHunk, hasUntouchedLine };
}

export function formatWithBun(
  repoRoot: string,
  relPath: string,
  content: string,
): string {
  const proc = Bun.spawnSync(
    [process.execPath, "fmt", `--stdin-filepath=${relPath}`],
    {
      cwd: repoRoot,
      stdin: new TextEncoder().encode(content),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (proc.exitCode !== 0) {
    throw new Error(
      `bun fmt failed for ${relPath}: ${proc.stderr.toString().trim()}`,
    );
  }
  return proc.stdout.toString();
}

export function findOverlappingFormatLines(
  original: string,
  formatted: string,
  changedLines: ReadonlySet<number>,
): number[] {
  if (original === formatted || changedLines.size === 0) return [];

  const overlapping = new Set<number>();
  const mixedCandidates = new Set<number>();

  for (const hunk of computeFormatHunks(original, formatted)) {
    const { changedInHunk, hasUntouchedLine } = collectHunkChangedLines(
      hunk,
      changedLines,
    );
    if (changedInHunk.length === 0) continue;
    // Pure changed-line hunks require exact `bun fmt` parity including indentation.
    if (!hasUntouchedLine) {
      for (const line of changedInHunk) overlapping.add(line);
    } else {
      for (const line of changedInHunk) mixedCandidates.add(line);
    }
  }

  // For changed lines inside a hunk that also includes untouched outer lines,
  // re-diff with leading indentation stripped so untouched outer re-indentation
  // aligns cleanly while any actual formatting difference on changed lines fails.
  if (mixedCandidates.size > 0) {
    const trimmedHunks = computeFormatHunks(
      stripLeadingIndent(original),
      stripLeadingIndent(formatted),
    );
    for (const hunk of trimmedHunks) {
      const { changedInHunk } = collectHunkChangedLines(hunk, mixedCandidates);
      for (const line of changedInHunk) overlapping.add(line);
    }
  }

  return [...overlapping].toSorted((a, b) => a - b);
}

export type GitRunner = (
  repoRoot: string,
  args: string[],
) => { ok: boolean; stdout: string; stderr: string };

function runGit(
  repoRoot: string,
  args: string[],
): { ok: boolean; stdout: string; stderr: string } {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    ok: result.exitCode === 0,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

export function resolveDiffBaseRef(
  repoRoot: string,
  explicitBaseRef?: string,
  git: GitRunner = runGit,
): string | null {
  const explicit =
    explicitBaseRef?.trim() || process.env.LINT_BASE_REF?.trim() || "";
  // When an explicit base ref is supplied (for example via LINT_BASE_REF in CI),
  // never fall back silently to HEAD if that ref cannot be resolved.
  const candidates = explicit ? [explicit] : ["origin/main", "main", "HEAD"];

  for (const ref of candidates) {
    const verify = git(repoRoot, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${ref}^{commit}`,
    ]);
    if (!verify.ok) continue;
    const mergeBase = git(repoRoot, ["merge-base", ref, "HEAD"]);
    if (mergeBase.ok && mergeBase.stdout.trim()) {
      return mergeBase.stdout.trim();
    }
    return verify.stdout.trim();
  }
  return null;
}

interface ChangedFileEntry {
  file: string;
  added: boolean;
  prevFile?: string;
}

function collectChangedFiles(
  repoRoot: string,
  baseRef: string,
  git: GitRunner,
): { files: ChangedFileEntry[]; error?: string } {
  const byFile = new Map<string, ChangedFileEntry>();
  const status = git(repoRoot, [
    "diff",
    "--name-status",
    "--diff-filter=ACMR",
    baseRef,
  ]);
  if (!status.ok) {
    return {
      files: [],
      error: `Could not list changed files against ${baseRef}: ${status.stderr.trim() || "git diff failed"}.`,
    };
  }
  for (const rawLine of status.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split("\t");
    const code = parts[0] ?? "";
    if (code.startsWith("R")) {
      const prevFile = parts[1];
      const file = parts[2];
      if (!file || !isFormattableFile(file)) continue;
      byFile.set(file, {
        file,
        added: false,
        ...(prevFile ? { prevFile } : {}),
      });
      continue;
    }
    if (code.startsWith("C")) {
      const file = parts[2];
      if (!file || !isFormattableFile(file)) continue;
      byFile.set(file, { file, added: true });
      continue;
    }
    const file = parts[1];
    if (!file || !isFormattableFile(file)) continue;
    byFile.set(file, { file, added: code === "A" });
  }

  const untracked = git(repoRoot, [
    "ls-files",
    "--others",
    "--exclude-standard",
  ]);
  if (!untracked.ok) {
    return {
      files: [],
      error: `Could not list untracked files: ${untracked.stderr.trim() || "git ls-files failed"}.`,
    };
  }
  for (const rawLine of untracked.stdout.split(/\r?\n/)) {
    const file = rawLine.trim();
    if (!file || !isFormattableFile(file)) continue;
    byFile.set(file, { file, added: true });
  }

  return {
    files: [...byFile.values()].toSorted((a, b) =>
      a.file.localeCompare(b.file),
    ),
  };
}

export function checkFormatting(options: {
  repoRoot: string;
  scope: FormatScope;
  baseRef?: string;
  runGitImpl?: GitRunner;
}): FormatCheckResult {
  if (options.scope === "all") {
    const check = Bun.spawnSync([process.execPath, "fmt", "--check"], {
      cwd: options.repoRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (check.exitCode === 0) {
      return { scope: "all", checkedFiles: -1, failures: [] };
    }
    const output = [
      check.stdout.toString().trim(),
      check.stderr.toString().trim(),
    ]
      .filter(Boolean)
      .join("\n");
    return {
      scope: "all",
      checkedFiles: -1,
      failures: [
        {
          file: ".",
          reason: output || "Repository has unformatted files. Run `bun fmt`.",
        },
      ],
    };
  }

  const git = options.runGitImpl ?? runGit;
  const baseRef = resolveDiffBaseRef(options.repoRoot, options.baseRef, git);
  if (!baseRef) {
    return {
      scope: "changed-lines",
      checkedFiles: 0,
      failures: [
        {
          file: ".",
          reason:
            "Could not resolve a Git base ref for changed-lines formatting check (ensure LINT_BASE_REF, origin/main, main, or HEAD resolves to a commit).",
        },
      ],
    };
  }

  const collected = collectChangedFiles(options.repoRoot, baseRef, git);
  if (collected.error) {
    return {
      scope: "changed-lines",
      checkedFiles: 0,
      failures: [{ file: ".", reason: collected.error }],
    };
  }

  const changedFiles = collected.files;
  const failures: FormatCheckFailure[] = [];

  for (const entry of changedFiles) {
    const absPath = resolve(options.repoRoot, entry.file);
    if (!existsSync(absPath)) continue;
    const original = readFileSync(absPath, "utf8");
    const formatted = formatWithBun(options.repoRoot, entry.file, original);
    if (formatted === original) continue;

    if (entry.added) {
      failures.push({
        file: entry.file,
        reason: "New file is not formatted according to `bun fmt`.",
      });
      continue;
    }

    const diffArgs = entry.prevFile
      ? ["diff", "-U0", "-M", baseRef, "--", entry.prevFile, entry.file]
      : ["diff", "-U0", baseRef, "--", entry.file];
    const diff = git(options.repoRoot, diffArgs);
    if (!diff.ok) {
      failures.push({
        file: entry.file,
        reason: `Could not compute changed lines via git diff: ${diff.stderr.trim() || "git diff failed"}.`,
      });
      continue;
    }
    const changedLines = parseChangedLineNumbers(diff.stdout);
    const overlapping = findOverlappingFormatLines(
      original,
      formatted,
      changedLines,
    );
    if (overlapping.length > 0) {
      failures.push({
        file: entry.file,
        lines: overlapping,
        reason: `Changed lines need formatting (lines: ${overlapping.slice(0, 10).join(", ")}${overlapping.length > 10 ? ", ..." : ""}).`,
      });
    }
  }

  return {
    scope: "changed-lines",
    checkedFiles: changedFiles.length,
    failures,
  };
}

if (import.meta.main) {
  const repoRoot = resolve(import.meta.dir, "..");
  const baselinePath = resolve(repoRoot, "scripts/lint-baseline.json");
  const baseline = existsSync(baselinePath)
    ? (JSON.parse(readFileSync(baselinePath, "utf8")) as {
        formatScope?: FormatScope;
      })
    : {};
  const scope: FormatScope =
    baseline.formatScope === "all" ? "all" : "changed-lines";
  const result = checkFormatting({ repoRoot, scope });
  if (result.failures.length > 0) {
    for (const failure of result.failures) {
      console.error(`format-check: ${failure.file}: ${failure.reason}`);
    }
    process.exit(1);
  }
  console.log(
    scope === "all"
      ? "format-check: ok (whole repository)"
      : `format-check: ok (changed-lines across ${result.checkedFiles} modified/added files)`,
  );
}
