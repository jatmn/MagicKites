import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkFormatting } from "../scripts/check-format.ts";
import {
  checkDirectivesInContent,
  checkStylesAndDirectives,
  type StylesBaseline,
} from "../scripts/check-styles.ts";
import { findUnusedTypeScriptFiles } from "../scripts/check-unused.ts";
import {
  aggregateOxlintCounts,
  compareOxlintAgainstBaseline,
  findUncoveredTsconfigFiles,
} from "../scripts/lint.ts";
import { ensureNativeTool, TOOL_MANIFEST } from "../scripts/lint-tools.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeRel(root: string, relPath: string, content: string): void {
  const fullPath = join(root, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
}

function runGit(cwd: string, args: string[]): void {
  const proc = Bun.spawnSync(["git", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${proc.stderr.toString().trim()}`,
    );
  }
}

test("check-styles catches duplicate blocks, duplicate selectors, unallowlisted page prefixes, and CSS line budget overflows", () => {
  const root = makeTempDir("magickites-styles-");
  const baseline: StylesBaseline = {
    cssMaxLines: 7,
    duplicateDeclarationBlocks: {},
    duplicateSelectors: {},
    allowedPagePrefixedSelectors: [".fleet-legacy"],
  };

  writeRel(
    root,
    "apps/web/styles.css",
    [
      ".card-shell {",
      "  display: flex;",
      "  gap: 8px;",
      "}",
      ".fleet-legacy {",
      "  color: red;",
      "}",
      "",
    ].join("\n"),
  );

  const clean = checkStylesAndDirectives({
    repoRoot: root,
    cssFiles: ["apps/web/styles.css"],
    sourceFiles: [],
    baseline,
  });
  expect(clean.errors).toEqual([]);
  expect(clean.snapshot.totalCssLines).toBe(7);

  // Ratchet: when CSS shrinks or an allowlisted selector is removed, require --update-baseline.
  const canShrink = checkStylesAndDirectives({
    repoRoot: root,
    cssFiles: ["apps/web/styles.css"],
    sourceFiles: [],
    baseline: {
      ...baseline,
      cssMaxLines: 12,
      allowedPagePrefixedSelectors: [".fleet-legacy", ".fleet-removed"],
    },
  });
  expect(
    canShrink.errors.some((err) => err.includes("CSS line budget can shrink")),
  ).toBe(true);
  expect(
    canShrink.errors.some((err) =>
      err.includes("Page-prefixed CSS allowlist can shrink"),
    ),
  ).toBe(true);

  // Add a duplicate declaration block, duplicate selector, unallowlisted page prefix, and exceed line budget.
  writeRel(
    root,
    "apps/web/styles.css",
    [
      ".card-shell {",
      "  display: flex;",
      "  gap: 8px;",
      "}",
      ".other-shell {",
      "  display: flex;",
      "  gap: 8px;",
      "}",
      ".card-shell {",
      "  padding: 4px;",
      "}",
      ".fleet-new-banner {",
      "  margin: 0;",
      "}",
      "",
    ].join("\n"),
  );

  const broken = checkStylesAndDirectives({
    repoRoot: root,
    cssFiles: ["apps/web/styles.css"],
    sourceFiles: [],
    baseline,
  });
  expect(
    broken.errors.some((err) => err.includes("CSS line budget exceeded")),
  ).toBe(true);
  expect(
    broken.errors.some((err) =>
      err.includes("Duplicate CSS declaration block"),
    ),
  ).toBe(true);
  expect(
    broken.errors.some((err) => err.includes("Duplicate CSS selector")),
  ).toBe(true);
  expect(
    broken.errors.some((err) =>
      err.includes('Page-prefixed CSS selector ".fleet-new-banner"'),
    ),
  ).toBe(true);

  // Also catches cross-file duplicate selectors, native CSS nesting, and escaped backslashes.
  writeRel(
    root,
    "apps/web/a.css",
    [
      ".card-box {",
      '  content: "\\\\";',
      "  .fleet-nested {",
      "    display: flex;",
      "    gap: 4px;",
      "  }",
      "}",
      "",
    ].join("\n"),
  );
  writeRel(
    root,
    "apps/web/b.css",
    [".card-box {", "  display: flex;", "  gap: 4px;", "}", ""].join("\n"),
  );
  const nestedAndCross = checkStylesAndDirectives({
    repoRoot: root,
    cssFiles: ["apps/web/a.css", "apps/web/b.css"],
    sourceFiles: [],
    baseline: {
      cssMaxLines: 100,
      duplicateDeclarationBlocks: {},
      duplicateSelectors: {},
      allowedPagePrefixedSelectors: [],
    },
  });
  expect(
    nestedAndCross.errors.some((err) =>
      err.includes("Duplicate CSS selector (2 occurrences"),
    ),
  ).toBe(true);
  expect(
    nestedAndCross.errors.some((err) =>
      err.includes("Duplicate CSS declaration block"),
    ),
  ).toBe(true);
  expect(
    nestedAndCross.errors.some((err) => err.includes('".fleet-nested"')),
  ).toBe(true);
});

test("check-styles requires explanatory reasons on suppression directives", () => {
  const tsIgnore = `${"@"}ts-ignore`;
  const tsExpect = `${"@"}ts-expect-error`;
  const oxDisable = `${"oxlint"}-disable-next-line`;
  const esDisable = `${"eslint"}-disable-next-line`;
  const fmtIgnore = `${"bun"}-fmt-ignore`;
  const prettierIgnore = `${"prettier"}-ignore`;

  const bareSource = [
    `// ${tsIgnore}`,
    "const a = 1;",
    `// ${tsExpect}`,
    "const b = 2;",
    `// ${oxDisable} typescript/no-explicit-any`,
    "const c = 3;",
    `// ${oxDisable} no-shadow`,
    "const c2 = 3;",
    `// ${esDisable} no-unused-vars`,
    "const c3 = 3;",
    `// ${fmtIgnore}`,
    "const d = 4;",
    `// ${prettierIgnore}`,
    "const d2 = 4;",
    "/*",
    ` * ${tsIgnore}`,
    " */",
    "const e = 5;",
  ].join("\n");

  const bareErrors = checkDirectivesInContent("src/example.ts", bareSource);
  expect(bareErrors).toHaveLength(8);

  const reasonedSource = [
    `// ${tsIgnore} -- third-party global injected at runtime`,
    "const a = 1;",
    "// Deliberately testing invalid type rejection at runtime.",
    `// ${tsExpect}`,
    "const b = 2;",
    `// ${oxDisable} typescript/no-explicit-any -- generic JSON parser boundary`,
    "const c = 3;",
    "// Matrix columns align visually for readability.",
    `// ${fmtIgnore}`,
    "const d = 4;",
  ].join("\n");

  expect(checkDirectivesInContent("src/example.ts", reasonedSource)).toEqual(
    [],
  );
});

test("check-unused fails on unimported TS/TSX files and passes when imported or declared as entry point", () => {
  const root = makeTempDir("magickites-unused-");
  writeRel(
    root,
    "apps/web/entry.ts",
    [
      'import { helper } from "./helper.ts";',
      'import type { Model } from "./types.ts";',
      'const lazy = () => import("./lazy.tsx");',
      "const fake = 'loaded from \"./dead.ts\"';",
      "// import './dead.ts';",
      "export const check: Model = { ok: Boolean(helper && lazy && fake) };",
    ].join("\n"),
  );
  writeRel(
    root,
    "apps/web/types.ts",
    "export interface Model { ok: boolean }\n",
  );
  writeRel(root, "apps/web/helper.ts", "export const helper = 1;\n");
  writeRel(root, "apps/web/lazy.tsx", "export default function Lazy() {}\n");
  writeRel(root, "apps/web/dead.ts", "export const unused = true;\n");
  writeRel(root, "apps/web/helper.test.ts", "export {};\n");
  writeRel(root, "apps/web/global.d.ts", "declare const x: number;\n");

  const trackedFiles = [
    "apps/web/entry.ts",
    "apps/web/types.ts",
    "apps/web/helper.ts",
    "apps/web/lazy.tsx",
    "apps/web/dead.ts",
    "apps/web/helper.test.ts",
    "apps/web/global.d.ts",
  ];

  expect(findUnusedTypeScriptFiles({ repoRoot: root, trackedFiles })).toEqual([
    "apps/web/dead.ts",
  ]);

  writeRel(
    root,
    "apps/web/helper.ts",
    'export { unused } from "./dead.ts";\nexport const helper = 1;\n',
  );
  expect(findUnusedTypeScriptFiles({ repoRoot: root, trackedFiles })).toEqual(
    [],
  );
});

test("check-format enforces bun fmt only on changed lines in PR 1 mode and whole repo in all mode", () => {
  const root = makeTempDir("magickites-fmt-");
  runGit(root, ["init", "-q"]);
  writeRel(root, "bunfig.toml", "[fmt]\nsortTailwindcss = true\n");
  writeRel(
    root,
    "src/existing.ts",
    [
      "const untouchedBadlyFormatted={a:1,b:2,c:3}",
      "export function greet(name: string) {",
      '  return "hello " + name;',
      "}",
      "",
    ].join("\n"),
  );
  runGit(root, ["add", "."]);
  runGit(root, ["commit", "-q", "-m", "base"]);

  // Edit line 3 with properly formatted code while line 1 remains untouched & unformatted.
  writeRel(
    root,
    "src/existing.ts",
    [
      "const untouchedBadlyFormatted={a:1,b:2,c:3}",
      "export function greet(name: string) {",
      "  return `hello ${name}`;",
      "}",
      "",
    ].join("\n"),
  );
  const changedClean = checkFormatting({
    repoRoot: root,
    scope: "changed-lines",
    baseRef: "HEAD",
  });
  expect(changedClean.failures).toEqual([]);

  // In "all" mode, the untouched unformatted line 1 fails immediately.
  const allMode = checkFormatting({ repoRoot: root, scope: "all" });
  expect(allMode.failures.length).toBeGreaterThan(0);

  // Introducing unformatted syntax on the changed line fails in "changed-lines" mode.
  writeRel(
    root,
    "src/existing.ts",
    [
      "const untouchedBadlyFormatted={a:1,b:2,c:3}",
      "export function greet(name: string) {",
      "  return 'hi'+name",
      "}",
      "",
    ].join("\n"),
  );
  const changedDirty = checkFormatting({
    repoRoot: root,
    scope: "changed-lines",
    baseRef: "HEAD",
  });
  expect(changedDirty.failures).toHaveLength(1);
  expect(changedDirty.failures[0]?.file).toBe("src/existing.ts");
  expect(changedDirty.failures[0]?.lines).toContain(3);

  // Newly added unformatted file also fails in "changed-lines" mode.
  writeRel(root, "src/added.ts", "export const x={a:1,b:2}\n");
  const addedDirty = checkFormatting({
    repoRoot: root,
    scope: "changed-lines",
    baseRef: "HEAD",
  });
  expect(addedDirty.failures.some((f) => f.file === "src/added.ts")).toBe(true);

  // Pure rename of an existing unformatted file does not fail on untouched lines.
  rmSync(join(root, "src/added.ts"));
  runGit(root, ["checkout", "--", "src/existing.ts"]);
  runGit(root, ["mv", "src/existing.ts", "src/renamed.ts"]);
  const renamedClean = checkFormatting({
    repoRoot: root,
    scope: "changed-lines",
    baseRef: "HEAD",
  });
  expect(renamedClean.failures).toEqual([]);
});

test("check-format fails closed when Git base cannot resolve or git diff fails", () => {
  // 1. Non-git directory (resolveDiffBaseRef returns null).
  const nonGitDir = makeTempDir("magickites-fmt-nongit-");
  writeRel(nonGitDir, "src/a.ts", "export const a={x:1}\n");
  const missingBase = checkFormatting({
    repoRoot: nonGitDir,
    scope: "changed-lines",
  });
  expect(missingBase.failures).toHaveLength(1);
  expect(missingBase.failures[0]?.reason).toContain(
    "Could not resolve a Git base ref",
  );

  // 2. Explicit invalid baseRef does not silently fall back to HEAD.
  const repoDir = makeTempDir("magickites-fmt-failclosed-");
  runGit(repoDir, ["init", "-q"]);
  writeRel(repoDir, "src/existing.ts", "export const a={x:1}\n");
  runGit(repoDir, ["add", "."]);
  runGit(repoDir, ["commit", "-q", "-m", "base"]);

  const badExplicitBase = checkFormatting({
    repoRoot: repoDir,
    scope: "changed-lines",
    baseRef: "refs/heads/does-not-exist",
  });
  expect(badExplicitBase.failures).toHaveLength(1);
  expect(badExplicitBase.failures[0]?.reason).toContain(
    "Could not resolve a Git base ref",
  );

  // 3. Per-file git diff failure records an error instead of skipping the file.
  const failedPerFileDiff = checkFormatting({
    repoRoot: repoDir,
    scope: "changed-lines",
    baseRef: "HEAD",
    runGitImpl: (_cwd, args) => {
      if (args[0] === "rev-parse") {
        return { ok: true, stdout: "deadbeef\n", stderr: "" };
      }
      if (args[0] === "merge-base") {
        return { ok: true, stdout: "deadbeef\n", stderr: "" };
      }
      if (args[0] === "diff" && args[1] === "--name-status") {
        return { ok: true, stdout: "M\tsrc/existing.ts\n", stderr: "" };
      }
      if (args[0] === "ls-files") {
        return { ok: true, stdout: "", stderr: "" };
      }
      return { ok: false, stdout: "", stderr: "fatal: bad object" };
    },
  });
  expect(failedPerFileDiff.failures).toHaveLength(1);
  expect(failedPerFileDiff.failures[0]?.file).toBe("src/existing.ts");
  expect(failedPerFileDiff.failures[0]?.reason).toContain(
    "Could not compute changed lines via git diff",
  );

  // 4. Failed changed-file listing (`git diff --name-status`) also fails closed.
  const failedNameStatus = checkFormatting({
    repoRoot: repoDir,
    scope: "changed-lines",
    baseRef: "HEAD",
    runGitImpl: (_cwd, args) => {
      if (args[0] === "rev-parse" || args[0] === "merge-base") {
        return { ok: true, stdout: "deadbeef\n", stderr: "" };
      }
      return { ok: false, stdout: "", stderr: "fatal: unable to read tree" };
    },
  });
  expect(failedNameStatus.failures).toHaveLength(1);
  expect(failedNameStatus.failures[0]?.reason).toContain(
    "Could not list changed files",
  );
});

test("oxlint baseline comparison rejects regressions and ratchets down when counts shrink", () => {
  const baseline = {
    "apps/web/view.tsx": {
      "typescript(no-non-null-assertion)": 2,
    },
  };

  const exact = aggregateOxlintCounts("/repo", [
    {
      filename: "/repo/apps/web/view.tsx",
      code: "typescript(no-non-null-assertion)",
    },
    {
      filename: "/repo/apps/web/view.tsx",
      code: "typescript(no-non-null-assertion)",
    },
  ]);
  expect(compareOxlintAgainstBaseline(exact, baseline)).toEqual([]);

  const shrunk = aggregateOxlintCounts("/repo", [
    {
      filename: "/repo/apps/web/view.tsx",
      code: "typescript(no-non-null-assertion)",
    },
  ]);
  const shrinkErrors = compareOxlintAgainstBaseline(shrunk, baseline);
  expect(shrinkErrors).toHaveLength(1);
  expect(shrinkErrors[0]).toContain("oxlint baseline can shrink");
  expect(shrinkErrors[0]).toContain("--update-baseline");

  const regressed = aggregateOxlintCounts("/repo", [
    {
      filename: "apps/web/view.tsx",
      code: "typescript(no-non-null-assertion)",
    },
    {
      filename: "apps/web/view.tsx",
      code: "typescript(no-non-null-assertion)",
    },
    {
      filename: "apps/web/view.tsx",
      code: "typescript(no-non-null-assertion)",
    },
    { filename: "apps/web/new.tsx", code: "jsx-a11y(alt-text)" },
  ]);
  const errors = compareOxlintAgainstBaseline(regressed, baseline);
  expect(errors).toHaveLength(2);
  expect(errors[0]).toContain("apps/web/new.tsx");
  expect(errors[1]).toContain("apps/web/view.tsx");
});

test("tsconfig coverage detects uncovered TS/TSX and scripts/*.mjs files", () => {
  const root = makeTempDir("magickites-tscov-");
  writeRel(
    root,
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: { allowJs: true, checkJs: true },
      include: ["scripts/**/*.mjs", "tests"],
      exclude: ["dist"],
    }),
  );
  writeRel(root, "packages/a/tsconfig.json", JSON.stringify({}));

  const covered = findUncoveredTsconfigFiles(root, [
    "tsconfig.json",
    "packages/a/tsconfig.json",
    "packages/a/mod.ts",
    "scripts/helper.mjs",
    "tests/sample.test.ts",
  ]);
  expect(covered).toEqual([]);

  const uncovered = findUncoveredTsconfigFiles(root, [
    "tsconfig.json",
    "packages/a/tsconfig.json",
    "dist/generated.ts",
    "packages/orphan/file.ts",
  ]);
  expect(uncovered).toEqual(["dist/generated.ts", "packages/orphan/file.ts"]);
});

test("lint-tools manifest pins SHA256 hashes for every platform and rejects corrupted downloads", async () => {
  for (const [name, spec] of Object.entries(TOOL_MANIFEST)) {
    for (const [platform, asset] of Object.entries(spec.assets)) {
      expect(asset.url, `${name} ${platform}`).toMatch(/^https:\/\//);
      expect(asset.sha256, `${name} ${platform}`).toMatch(/^[0-9a-f]{64}$/);
    }
  }

  const root = makeTempDir("magickites-tool-sha-");
  const cacheDir = join(root, "cache");
  const badFetch = Object.assign(
    async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }),
    { preconnect: fetch.preconnect },
  );
  await expect(
    ensureNativeTool("hadolint", {
      repoRoot: root,
      cacheDir,
      platformKey: "linux-x64",
      fetchImpl: badFetch,
    }),
  ).rejects.toThrow("SHA256 mismatch");
});
