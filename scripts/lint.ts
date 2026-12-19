import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { checkFormatting, type FormatScope } from "./check-format.ts";
import {
  checkStylesAndDirectives,
  defaultStylesFiles,
  type StylesBaseline,
} from "./check-styles.ts";
import { findUnusedTypeScriptFiles } from "./check-unused.ts";
import { checkWebRules, type WebRulesBaseline } from "./check-web-rules.ts";
import { ensureNativeTool } from "./lint-tools.ts";
import { checkTestCost } from "./test-cost.ts";

export interface LintBaseline {
  formatScope: FormatScope;
  oxlint: Record<string, Record<string, number>>;
  styles: StylesBaseline;
  web: WebRulesBaseline;
}

export interface OxlintDiagnostic {
  filename?: string;
  code?: string;
  severity?: string;
  message?: string;
  labels?: Array<{ span?: { line?: number; column?: number } }>;
}

export interface OxlintJsonOutput {
  diagnostics?: OxlintDiagnostic[];
  number_of_files?: number;
}

export function normalizeRepoRelativePath(
  repoRoot: string,
  filePath: string,
): string {
  const normalized = filePath.replaceAll("\\", "/");
  const rootPrefix = `${repoRoot.replaceAll("\\", "/")}/`;
  if (normalized.startsWith(rootPrefix)) {
    return normalized.slice(rootPrefix.length);
  }
  if (normalized.startsWith("./")) {
    return normalized.slice(2);
  }
  return normalized;
}

export function aggregateOxlintCounts(
  repoRoot: string,
  diagnostics: readonly OxlintDiagnostic[],
): Record<string, Record<string, number>> {
  const perFile = new Map<string, Map<string, number>>();
  for (const diag of diagnostics) {
    const file = normalizeRepoRelativePath(
      repoRoot,
      diag.filename ?? "<unknown>",
    );
    const rule = diag.code ?? "<unknown>";
    let rules = perFile.get(file);
    if (!rules) {
      rules = new Map<string, number>();
      perFile.set(file, rules);
    }
    rules.set(rule, (rules.get(rule) ?? 0) + 1);
  }

  const sortedFiles = [...perFile.entries()].toSorted(([a], [b]) =>
    a.localeCompare(b),
  );
  const result: Record<string, Record<string, number>> = {};
  for (const [file, rules] of sortedFiles) {
    result[file] = Object.fromEntries(
      [...rules.entries()].toSorted(([a], [b]) => a.localeCompare(b)),
    );
  }
  return result;
}

export function compareOxlintAgainstBaseline(
  actual: Readonly<Record<string, Readonly<Record<string, number>>>>,
  baseline: Readonly<Record<string, Readonly<Record<string, number>>>>,
): string[] {
  const errors: string[] = [];
  const stale: string[] = [];

  for (const [file, rules] of Object.entries(actual)) {
    const allowedRules = baseline[file] ?? {};
    for (const [rule, count] of Object.entries(rules)) {
      const allowed = allowedRules[rule] ?? 0;
      if (count > allowed) {
        errors.push(
          `${file}: ${rule} has ${count} violation${count === 1 ? "" : "s"} (baseline allows ${allowed})`,
        );
      }
    }
  }

  for (const [file, allowedRules] of Object.entries(baseline)) {
    const actualRules = actual[file] ?? {};
    for (const [rule, allowed] of Object.entries(allowedRules)) {
      const count = actualRules[rule] ?? 0;
      if (count < allowed) {
        stale.push(`${file}: ${rule} improved (${allowed} -> ${count})`);
      }
    }
  }

  if (stale.length > 0) {
    errors.push(
      `oxlint baseline can shrink (${stale.length} entries improved, e.g. ${stale.slice(0, 5).join("; ")}). Run \`bun scripts/lint.ts --update-baseline\` to lock in the lower counts.`,
    );
  }
  return errors;
}

export function runOxlintJson(repoRoot: string): OxlintJsonOutput {
  const oxlintBin = resolve(repoRoot, "node_modules/.bin/oxlint");
  if (!existsSync(oxlintBin)) {
    throw new Error(
      "Missing node_modules/.bin/oxlint. Run `bun install` at the repository root.",
    );
  }

  const scratch = mkdtempSync(join(tmpdir(), "magickites-oxlint-"));
  const outFile = join(scratch, "oxlint.json");
  try {
    // Invoke via `bun --bun` so oxlint never depends on `node`, and redirect stdout
    // to a file to avoid pipe truncation on large JSON diagnostic payloads.
    const proc = Bun.spawnSync(
      [
        process.execPath,
        "--bun",
        oxlintBin,
        "-c",
        ".oxlintrc.json",
        "--deny-warnings",
        "--format",
        "json",
        ".",
      ],
      {
        cwd: repoRoot,
        stdout: Bun.file(outFile),
        stderr: "pipe",
      },
    );
    const stderr = proc.stderr.toString().trim();
    if (!existsSync(outFile)) {
      throw new Error(
        `oxlint failed to produce JSON output (exit ${proc.exitCode}): ${stderr}`,
      );
    }
    const raw = readFileSync(outFile, "utf8").trim();
    if (!raw) {
      throw new Error(
        `oxlint produced empty JSON output (exit ${proc.exitCode}): ${stderr}`,
      );
    }
    const parsed = JSON.parse(raw) as OxlintJsonOutput;
    const diagCount = parsed.diagnostics?.length ?? 0;
    if (proc.exitCode !== 0 && diagCount === 0) {
      throw new Error(
        `oxlint exited with code ${proc.exitCode} and 0 diagnostics: ${stderr}`,
      );
    }
    if (parsed.number_of_files === 0) {
      throw new Error(
        `oxlint linted 0 files (check .oxlintrc.json ignorePatterns): ${stderr}`,
      );
    }
    return parsed;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function listTrackedFiles(repoRoot: string): string[] {
  const result = Bun.spawnSync(
    ["git", "ls-files", "--cached", "--others", "--exclude-standard"],
    {
      cwd: repoRoot,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (result.exitCode !== 0) {
    throw new Error(`git ls-files failed: ${result.stderr.toString().trim()}`);
  }
  const unique = new Set(
    result.stdout
      .toString()
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && existsSync(resolve(repoRoot, line))),
  );
  return [...unique].toSorted((a, b) => a.localeCompare(b));
}

interface TsconfigShape {
  compilerOptions?: { allowJs?: boolean; checkJs?: boolean };
  include?: string[];
  exclude?: string[];
  files?: string[];
}

function compileTsconfigGlobs(patterns: readonly string[]): Bun.Glob[] {
  const globs: Bun.Glob[] = [];
  for (const rawPattern of patterns) {
    const normalized = rawPattern.replace(/^\.\//, "").replace(/\/+$/, "");
    if (!normalized) continue;
    globs.push(new Bun.Glob(normalized));
    // TypeScript treats bare directory names (no glob metacharacters and no file
    // extension in the final segment) recursively as `<dir>/**/*`.
    const lastSegment = normalized.slice(normalized.lastIndexOf("/") + 1);
    const hasGlobMeta = /[*?[\]{}]/.test(normalized);
    const hasExtension = lastSegment.includes(".");
    if (!hasGlobMeta && !hasExtension) {
      globs.push(new Bun.Glob(`${normalized}/**/*`));
    }
  }
  return globs;
}

export function findUncoveredTsconfigFiles(
  repoRoot: string,
  trackedFiles: readonly string[],
): string[] {
  const tsconfigs = trackedFiles.filter(
    (file) => file === "tsconfig.json" || file.endsWith("/tsconfig.json"),
  );
  const targetFiles = trackedFiles.filter(
    (file) =>
      file.endsWith(".ts") ||
      file.endsWith(".tsx") ||
      (file.startsWith("scripts/") && file.endsWith(".mjs")),
  );

  const covered = new Set<string>();
  for (const cfgRel of tsconfigs) {
    const cfgAbs = resolve(repoRoot, cfgRel);
    const cfgDir = dirname(cfgAbs);
    const parsed = JSON.parse(readFileSync(cfgAbs, "utf8")) as TsconfigShape;
    const defaultInclude =
      parsed.include === undefined && parsed.files === undefined
        ? ["**/*"]
        : [];
    const includePatterns = parsed.include ?? defaultInclude;
    const includeGlobs = compileTsconfigGlobs(includePatterns);
    const excludeGlobs = compileTsconfigGlobs(
      parsed.exclude ?? ["node_modules"],
    );
    const explicitFiles = new Set(
      (parsed.files ?? []).map((file) => resolve(cfgDir, file)),
    );
    const checksJs =
      parsed.compilerOptions?.allowJs === true &&
      parsed.compilerOptions?.checkJs === true;

    for (const file of targetFiles) {
      if (file.endsWith(".mjs") && !checksJs) continue;
      const fileAbs = resolve(repoRoot, file);
      if (explicitFiles.has(fileAbs)) {
        covered.add(file);
        continue;
      }
      const relToCfg = relative(cfgDir, fileAbs).replaceAll("\\", "/");
      if (relToCfg.startsWith("../")) continue;
      if (excludeGlobs.some((glob) => glob.match(relToCfg))) continue;
      if (includeGlobs.some((glob) => glob.match(relToCfg))) {
        covered.add(file);
      }
    }
  }

  return targetFiles
    .filter((file) => !covered.has(file))
    .toSorted((a, b) => a.localeCompare(b));
}

function runCommandChecked(
  label: string,
  command: string[],
  cwd: string,
): { ok: boolean; output: string } {
  const proc = Bun.spawnSync(command, { cwd, stdout: "pipe", stderr: "pipe" });
  const output = [proc.stdout.toString().trim(), proc.stderr.toString().trim()]
    .filter(Boolean)
    .join("\n");
  if (proc.exitCode === 0) {
    return { ok: true, output };
  }
  return {
    ok: false,
    output: `${label} failed (exit ${proc.exitCode}):\n${output}`,
  };
}

async function runNativeLinters(
  repoRoot: string,
  trackedFiles: readonly string[],
): Promise<string[]> {
  const errors: string[] = [];
  const [shellcheckBin, actionlintBin, hadolintBin] = await Promise.all([
    ensureNativeTool("shellcheck", { repoRoot }),
    ensureNativeTool("actionlint", { repoRoot }),
    ensureNativeTool("hadolint", { repoRoot }),
  ]);

  const shellFiles = trackedFiles.filter(
    (file) =>
      (file.startsWith("scripts/") || file.startsWith("runner/")) &&
      file.endsWith(".sh"),
  );
  if (shellFiles.length > 0) {
    const res = runCommandChecked(
      "shellcheck",
      [shellcheckBin, "-x", ...shellFiles],
      repoRoot,
    );
    if (!res.ok) errors.push(res.output);
  }

  const workflowFiles = trackedFiles.filter(
    (file) =>
      file.startsWith(".github/workflows/") &&
      (file.endsWith(".yml") || file.endsWith(".yaml")),
  );
  if (workflowFiles.length > 0) {
    const res = runCommandChecked(
      "actionlint",
      [actionlintBin, "-shellcheck", shellcheckBin, ...workflowFiles],
      repoRoot,
    );
    if (!res.ok) errors.push(res.output);
  }

  const dockerfiles = ["runner/Dockerfile", "apps/manager/Dockerfile"].filter(
    (file) => trackedFiles.includes(file),
  );
  if (dockerfiles.length > 0) {
    const res = runCommandChecked(
      "hadolint",
      [hadolintBin, ...dockerfiles],
      repoRoot,
    );
    if (!res.ok) errors.push(res.output);
  }

  return errors;
}

/** Web rules a baseline has ever recorded: its known list plus any rule with a count. */
export function knownWebRulesOf(
  web: Partial<WebRulesBaseline> | undefined,
): Set<string> {
  return new Set([
    ...(web?.knownRules ?? []),
    ...Object.values(web?.violations ?? {}).flatMap((rules) =>
      Object.keys(rules),
    ),
  ]);
}

/**
 * `newWebRules` may record first counts for web rules the existing baseline has never listed, so a PR that
 * adds a rule can baseline its current violations once. A rule already in the baseline only shrinks.
 */
export function validateBaselineShrinkOnly(
  existing: Partial<LintBaseline>,
  next: LintBaseline,
  newWebRules: ReadonlySet<string> = new Set(),
): string[] {
  const regressions: string[] = [];

  if (existing.oxlint) {
    for (const [file, rules] of Object.entries(next.oxlint)) {
      const allowedRules = existing.oxlint[file] ?? {};
      for (const [rule, count] of Object.entries(rules)) {
        const allowed = allowedRules[rule] ?? 0;
        if (count > allowed) {
          regressions.push(`oxlint ${file} ${rule}: ${allowed} -> ${count}`);
        }
      }
    }
  }

  if (existing.styles) {
    if (next.styles.cssMaxLines > existing.styles.cssMaxLines) {
      regressions.push(
        `styles.cssMaxLines: ${existing.styles.cssMaxLines} -> ${next.styles.cssMaxLines}`,
      );
    }
    for (const [sig, count] of Object.entries(
      next.styles.duplicateDeclarationBlocks,
    )) {
      const allowed = existing.styles.duplicateDeclarationBlocks[sig] ?? 0;
      if (count > allowed) {
        regressions.push(
          `styles.duplicateDeclarationBlocks { ${sig} }: ${allowed} -> ${count}`,
        );
      }
    }
    for (const [sel, count] of Object.entries(next.styles.duplicateSelectors)) {
      const allowed = existing.styles.duplicateSelectors[sel] ?? 0;
      if (count > allowed) {
        regressions.push(
          `styles.duplicateSelectors ${sel}: ${allowed} -> ${count}`,
        );
      }
    }
    const existingAllowed = new Set(
      existing.styles.allowedPagePrefixedSelectors,
    );
    for (const sel of next.styles.allowedPagePrefixedSelectors) {
      if (!existingAllowed.has(sel)) {
        regressions.push(`styles.allowedPagePrefixedSelectors added ${sel}`);
      }
    }
  }

  if (existing.web) {
    const knownWebRules = knownWebRulesOf(existing.web);
    for (const rule of newWebRules) {
      if (knownWebRules.has(rule)) {
        regressions.push(
          `web rule ${rule} is already in the baseline; --record-new-rule only records a rule's first counts`,
        );
      }
    }
    for (const [file, rules] of Object.entries(next.web.violations)) {
      const allowedRules = existing.web.violations[file] ?? {};
      for (const [rule, count] of Object.entries(rules)) {
        if (newWebRules.has(rule) && !knownWebRules.has(rule)) continue;
        const allowed = allowedRules[rule] ?? 0;
        if (count > allowed) {
          regressions.push(
            `web.violations ${file} ${rule}: ${allowed} -> ${count}`,
          );
        }
      }
    }
  }

  return regressions;
}

async function main(): Promise<void> {
  checkTestCost();
  const repoRoot = resolve(import.meta.dir, "..");
  const baselinePath = resolve(repoRoot, "scripts/lint-baseline.json");
  const updateBaseline = process.argv.includes("--update-baseline");
  const newWebRules = new Set(
    process.argv
      .filter((arg) => arg.startsWith("--record-new-rule="))
      .map((arg) => arg.slice("--record-new-rule=".length)),
  );
  if (newWebRules.size > 0 && !updateBaseline) {
    console.error("--record-new-rule only applies with --update-baseline.");
    process.exit(1);
  }
  const trackedFiles = listTrackedFiles(repoRoot);

  const oxlintJson = runOxlintJson(repoRoot);
  const oxlintCounts = aggregateOxlintCounts(
    repoRoot,
    oxlintJson.diagnostics ?? [],
  );
  const { cssFiles, sourceFiles } = defaultStylesFiles(repoRoot);

  if (updateBaseline) {
    const existing: Partial<LintBaseline> = existsSync(baselinePath)
      ? (JSON.parse(
          readFileSync(baselinePath, "utf8"),
        ) as Partial<LintBaseline>)
      : {};
    const styleProbe = checkStylesAndDirectives({
      repoRoot,
      cssFiles,
      sourceFiles,
      baseline: {
        cssMaxLines: Number.MAX_SAFE_INTEGER,
        duplicateDeclarationBlocks: {},
        duplicateSelectors: {},
        allowedPagePrefixedSelectors: [],
      },
    });
    const semanticControlExceptions =
      existing.web?.semanticControlExceptions ?? [];
    const webProbe = checkWebRules({
      repoRoot,
      trackedFiles,
      baseline: {
        violations: {},
        semanticControlExceptions,
      },
    });
    const nextBaseline: LintBaseline = {
      formatScope: existing.formatScope === "all" ? "all" : "changed-lines",
      oxlint: oxlintCounts,
      styles: {
        cssMaxLines: styleProbe.snapshot.totalCssLines,
        duplicateDeclarationBlocks:
          styleProbe.snapshot.duplicateDeclarationBlocks,
        duplicateSelectors: styleProbe.snapshot.duplicateSelectors,
        allowedPagePrefixedSelectors: styleProbe.snapshot.pagePrefixedSelectors,
      },
      web: {
        violations: webProbe.counts,
        semanticControlExceptions,
        knownRules: [
          ...new Set([
            ...knownWebRulesOf(existing.web),
            ...newWebRules,
            ...knownWebRulesOf({ violations: webProbe.counts }),
          ]),
        ].toSorted(),
      },
    };
    const regressions = validateBaselineShrinkOnly(
      existing,
      nextBaseline,
      newWebRules,
    );
    if (regressions.length > 0) {
      console.error(
        `Refusing to raise scripts/lint-baseline.json (${regressions.length} increase${regressions.length === 1 ? "" : "s"}):\n  ${regressions.slice(0, 15).join("\n  ")}${regressions.length > 15 ? `\n  … and ${regressions.length - 15} more` : ""}\nFix the new violations instead of raising the baseline.`,
      );
      process.exit(1);
    }
    const formatted = Bun.spawnSync(
      [process.execPath, "fmt", "--stdin-filepath=scripts/lint-baseline.json"],
      {
        cwd: repoRoot,
        stdin: new TextEncoder().encode(
          `${JSON.stringify(nextBaseline, null, 2)}\n`,
        ),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const content =
      formatted.exitCode === 0
        ? formatted.stdout.toString()
        : `${JSON.stringify(nextBaseline, null, 2)}\n`;
    writeFileSync(baselinePath, content, "utf8");
    console.log(
      `Updated scripts/lint-baseline.json (${(oxlintJson.diagnostics ?? []).length} oxlint diagnostics across ${Object.keys(oxlintCounts).length} files, ${styleProbe.snapshot.totalCssLines} CSS lines, ${webProbe.violations.length} web-rule violations across ${Object.keys(webProbe.counts).length} files).`,
    );
    return;
  }

  if (!existsSync(baselinePath)) {
    throw new Error(
      "Missing scripts/lint-baseline.json. Run `bun scripts/lint.ts --update-baseline` to generate it.",
    );
  }
  const baseline = JSON.parse(
    readFileSync(baselinePath, "utf8"),
  ) as LintBaseline;
  const failures: string[] = [];

  // 1. oxlint (shrinking baseline, zero new violations)
  const oxlintErrors = compareOxlintAgainstBaseline(
    oxlintCounts,
    baseline.oxlint,
  );
  if (oxlintErrors.length > 0) {
    failures.push(
      `oxlint (${oxlintErrors.length} regressions):\n  ${oxlintErrors.join("\n  ")}`,
    );
  } else {
    const total = (oxlintJson.diagnostics ?? []).length;
    console.log(`✓ oxlint (0 new violations; ${total} baseline-tracked)`);
  }

  // 2. bun fmt --check (changed-lines in PR 1, whole-repo in PR 2)
  const formatResult = checkFormatting({
    repoRoot,
    scope: baseline.formatScope,
  });
  if (formatResult.failures.length > 0) {
    failures.push(
      `bun fmt (${formatResult.scope}):\n  ${formatResult.failures.map((f) => `${f.file}: ${f.reason}`).join("\n  ")}`,
    );
  } else {
    console.log(
      formatResult.scope === "all"
        ? "✓ bun fmt --check (all files)"
        : `✓ bun fmt --check (changed-lines across ${formatResult.checkedFiles} files)`,
    );
  }

  // 3. CSS & suppression-directive guards
  const styleResult = checkStylesAndDirectives({
    repoRoot,
    cssFiles,
    sourceFiles,
    baseline: baseline.styles,
  });
  if (styleResult.errors.length > 0) {
    failures.push(
      `check-styles (${styleResult.errors.length} errors):\n  ${styleResult.errors.join("\n  ")}`,
    );
  } else {
    console.log(
      `✓ check-styles (${styleResult.snapshot.totalCssLines}/${baseline.styles.cssMaxLines} CSS lines, ${sourceFiles.length} files scanned for directives)`,
    );
  }

  // 4. Dashboard page-template & UI-stack rules (shrinking allowlist)
  const webResult = checkWebRules({
    repoRoot,
    trackedFiles,
    baseline: baseline.web ?? { violations: {}, semanticControlExceptions: [] },
  });
  if (webResult.errors.length > 0) {
    failures.push(
      `check-web-rules (${webResult.errors.length} errors):\n  ${webResult.errors.join("\n  ")}`,
    );
  } else {
    console.log(
      `✓ check-web-rules (0 new violations; ${webResult.violations.length} baseline-tracked)`,
    );
  }

  // 5. Unused TS/TSX files
  const unusedFiles = findUnusedTypeScriptFiles({ repoRoot, trackedFiles });
  if (unusedFiles.length > 0) {
    failures.push(
      `check-unused (${unusedFiles.length} unused files):\n  ${unusedFiles.join("\n  ")}`,
    );
  } else {
    console.log("✓ check-unused (0 unused TS/TSX files)");
  }

  // 6. Complete tsconfig coverage for every tracked .ts, .tsx, and scripts/*.mjs
  const uncovered = findUncoveredTsconfigFiles(repoRoot, trackedFiles);
  if (uncovered.length > 0) {
    failures.push(
      `tsconfig-coverage (${uncovered.length} uncovered files):\n  ${uncovered.join("\n  ")}`,
    );
  } else {
    console.log(
      "✓ tsconfig-coverage (every tracked .ts, .tsx, and scripts/*.mjs is covered)",
    );
  }

  // 7. Native linters: shellcheck, actionlint, hadolint
  const nativeErrors = await runNativeLinters(repoRoot, trackedFiles);
  if (nativeErrors.length > 0) {
    failures.push(...nativeErrors);
  } else {
    console.log("✓ shellcheck + actionlint + hadolint");
  }

  if (failures.length > 0) {
    console.error("\nLint failed:");
    for (const failure of failures) {
      console.error(`\n${failure}`);
    }
    process.exit(1);
  }
}

if (import.meta.main) {
  await main();
}
