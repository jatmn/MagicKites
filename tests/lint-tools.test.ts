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
  checkWebRules,
  type WebRulesBaseline,
} from "../scripts/check-web-rules.ts";
import {
  aggregateOxlintCounts,
  compareOxlintAgainstBaseline,
  findUncoveredTsconfigFiles,
  validateBaselineShrinkOnly,
  type LintBaseline,
} from "../scripts/lint.ts";
import {
  archiveMember,
  ensureNativeTool,
  TOOL_MANIFEST,
} from "../scripts/lint-tools.ts";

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

test.each(["bin/tool", "./bin/tool"])(
  "tool archive selects only %s",
  async (path) => {
    const archive = new Bun.Archive({
      [path]: "expected",
      "other/tool": "wrong",
    });
    const member = await archiveMember(archive, "bin/tool");
    expect(await member?.text()).toBe("expected");
    expect(await archiveMember(archive, "tool")).toBeUndefined();
  },
);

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

test("check-styles exempts separate vendor pseudo-element rules from duplicate declaration blocks", () => {
  const root = makeTempDir("magickites-vendor-css-");
  writeRel(
    root,
    "apps/web/styles.css",
    [
      "meter.metric-track::-webkit-meter-optimum-value {",
      "  background: currentColor;",
      "  border-radius: inherit;",
      "}",
      "meter.metric-track::-moz-meter-bar {",
      "  background: currentColor;",
      "  border-radius: inherit;",
      "}",
      "",
    ].join("\n"),
  );
  const res = checkStylesAndDirectives({
    repoRoot: root,
    cssFiles: ["apps/web/styles.css"],
    sourceFiles: [],
    baseline: {
      cssMaxLines: 8,
      duplicateDeclarationBlocks: {},
      duplicateSelectors: {},
      allowedPagePrefixedSelectors: [],
    },
  });
  expect(res.errors).toEqual([]);
  expect(res.snapshot.duplicateDeclarationBlocks).toEqual({});
});

const emptyBaseline: WebRulesBaseline = {
  violations: {},
  semanticControlExceptions: [],
};

function webFixture(prefix: string) {
  const repoRoot = makeTempDir(prefix);
  function write(sources: Record<string, string>) {
    for (const [file, source] of Object.entries(sources)) {
      writeRel(repoRoot, file, source);
    }
    return Object.keys(sources);
  }
  function check(trackedFiles: readonly string[], baseline = emptyBaseline) {
    return checkWebRules({ repoRoot, trackedFiles, baseline });
  }
  return { write, check };
}

function expectWebErrors(errors: readonly string[], ...snippets: string[]) {
  for (const snippet of snippets) {
    expect(
      errors.some((err) => err.includes(snippet)),
      `expected error containing "${snippet}", got:\n${errors.join("\n")}`,
    ).toBe(true);
  }
}

test("check-web-rules rejects raw paragraphs, raw text children, raw controls, static styles, hard-coded colors/font-sizes, bare placeholders, and missing page headers", () => {
  const { write, check } = webFixture("magickites-web-rules-");

  // Compliant shared UI components and compliant routed page pass with zero violations.
  const cleanFiles = write({
    "apps/web/ui/button.tsx":
      'export function Button({ children }: { children: string }) { return <button type="button">{children}</button>; }\n',
    "apps/web/ui/page-header.tsx":
      "export function PageHeader({ title }: { title: string }) { return <header><h1>{title}</h1></header>; }\n",
    "apps/web/ui/empty-state.tsx":
      "export function EmptyState({ reason }: { reason: string }) { return <section><p>Unavailable</p><p>{reason}</p></section>; }\n",
    "apps/web/pages/clean.tsx": [
      'import { Button } from "../ui/button.tsx";',
      'import { EmptyState } from "../ui/empty-state.tsx";',
      'import { PageHeader } from "../ui/page-header.tsx";',
      "export function CleanPage({ pct, status }: { pct: number; status: string }) {",
      '  if (status === "unavailable") return <EmptyState reason="Connect a queue to start." />;',
      "  return (",
      "    <>",
      '      <PageHeader title="Pools" />',
      '      <div className="bg-[var(--surface)] border-[var(--border)]" style={{ width: `${pct}%`, flexGrow: pct }}>',
      "        <Button>Create pool</Button>",
      "      </div>",
      "    </>",
      "  );",
      "}",
      "",
    ].join("\n"),
  });
  const cleanResult = check(cleanFiles);
  expect(cleanResult.errors).toEqual([]);
  expect(cleanResult.violations).toEqual([]);

  // Add a violating routed page with sample violations across every rule.
  const badFiles = write({
    "apps/web/pages/bad.tsx": [
      "export function BadPage() {",
      "  return (",
      '    <section className="bg-[#123456] text-[14px]" style={{ marginTop: 8, color: "#ff0000", fontSize: "13px" }}>',
      "      Loose page text",
      "      <p>Explanatory paragraph</p>",
      "      <button>Save</button>",
      "      <table><tbody><tr><td>None found</td></tr></tbody></table>",
      "      <dialog />",
      "      <select />",
      "      <input />",
      "      <textarea />",
      "      <span>Not checked</span>",
      '      <span>{"unavailable"}</span>',
      '      <svg><path fill="#abcdef" /></svg>',
      "    </section>",
      "  );",
      "}",
      "",
    ].join("\n"),
    "apps/web/bad-model.ts": 'export const item = { label: "Not checked" };\n',
    "apps/web/bad.css": ".bad { color: #ff0000; font-size: 13px; }\n",
  });
  const dirtyResult = check([...cleanFiles, ...badFiles]);
  expectWebErrors(
    dirtyResult.errors,
    "apps/web/pages/bad.tsx: raw-paragraph",
    "apps/web/pages/bad.tsx: raw-text-child",
    "apps/web/pages/bad.tsx: raw-control:button",
    "apps/web/pages/bad.tsx: raw-control:table",
    "apps/web/pages/bad.tsx: raw-control:dialog",
    "apps/web/pages/bad.tsx: raw-control:select",
    "apps/web/pages/bad.tsx: raw-control:input",
    "apps/web/pages/bad.tsx: raw-control:textarea",
    "apps/web/pages/bad.tsx: inline-style",
    "apps/web/pages/bad.tsx: hardcoded-color",
    "apps/web/pages/bad.tsx: hardcoded-font-size",
    "apps/web/pages/bad.tsx: bare-placeholder",
    "apps/web/pages/bad.tsx: missing-page-header",
    "apps/web/bad-model.ts: bare-placeholder",
    "apps/web/bad.css: hardcoded-color",
    "apps/web/bad.css: hardcoded-font-size",
  );
});

test("check-web-rules supports semantic control allowlist entries with reasons and ratchets shrinking baselines", () => {
  const { write, check } = webFixture("magickites-web-allowlist-");
  const file = "apps/web/splitter.tsx";
  const tracked = write({
    [file]:
      'export function Splitter() { return <button aria-label="Resize panel" />; }\n',
  });
  const checkReason = (reason: string) =>
    check(tracked, {
      violations: {},
      semanticControlExceptions: [{ file, tag: "button", count: 1, reason }],
    });

  const allowed = checkReason(
    "Resize handle for split pane, not a button control",
  );
  expect(allowed.errors).toEqual([]);
  expectWebErrors(checkReason("ok").errors, "must include a reason");

  // Shrinking baseline forces --update-baseline when counts improve.
  const canShrink = check(tracked, {
    violations: { [file]: { "raw-control:button": 2 } },
    semanticControlExceptions: [],
  });
  expectWebErrors(canShrink.errors, "web rules baseline can shrink");
});

test("check-web-rules requires PageHeader and EmptyState to be imported from apps/web/ui/, catches span/heading/list raw text, and ignores CSS ID selectors", () => {
  const { write, check } = webFixture("magickites-web-hardening-");

  // Page-local PageHeader and EmptyState must NOT satisfy shared component rules.
  const spoof = write({
    "apps/web/pages/spoof.tsx": [
      "function PageHeader({ title }: { title: string }) {",
      "  return <header><h1>{title}</h1></header>;",
      "}",
      "function EmptyState({ label }: { label: string }) {",
      "  return <div>{label}</div>;",
      "}",
      "export function SpoofPage() {",
      "  return (",
      "    <main>",
      '      <PageHeader title="Spoof" />',
      '      <EmptyState label="Unavailable" />',
      "      <span>Loose inline text</span>",
      "      <h2>Loose heading</h2>",
      "      <ul><li>Loose list item</li></ul>",
      "    </main>",
      "  );",
      "}",
      "",
    ].join("\n"),
  });
  // CSS ID selectors starting with hex letters must NOT trip the color check.
  const css = write({
    "apps/web/selectors.css": [
      "#add-row {",
      "  margin: 0;",
      "}",
      "#feed-panel {",
      "  color: var(--ink);",
      "}",
      "",
    ].join("\n"),
    // Hard-coded colors inside @keyframes MUST still be caught.
    "apps/web/keyframes.css": [
      "@keyframes pulse {",
      "  from {",
      "    color: #fff;",
      "  }",
      "}",
      "",
    ].join("\n"),
  });
  // Package imports ahead of shared UI imports (named or default, with or without semicolons) must resolve cleanly.
  const imports = write({
    "apps/web/pages/with-pkg-imports.tsx": [
      'import { useState } from "react";',
      'import type { ReactNode } from "react"',
      'import { PageHeader } from "../ui/page-header";',
      "export function NamedPage({ children }: { children?: ReactNode }) {",
      "  const [count] = useState(0);",
      "  return <><PageHeader title={String(count)} />{children}</>;",
      "}",
      "",
    ].join("\n"),
    "apps/web/pages/with-default-import.tsx": [
      'import { useMemo } from "react"',
      'import PageHeader from "../ui/page-header.tsx";',
      "export function DefaultPage() {",
      '  const title = useMemo(() => "Pools", []);',
      "  return <PageHeader title={title} />;",
      "}",
      "",
    ].join("\n"),
  });

  const { errors } = check([...spoof, ...imports, ...css]);
  expectWebErrors(
    errors,
    "apps/web/pages/spoof.tsx: missing-page-header",
    "apps/web/pages/spoof.tsx: bare-placeholder",
    "apps/web/pages/spoof.tsx: raw-text-child has 3",
  );
  expect(errors.some((err) => err.includes("apps/web/selectors.css"))).toBe(
    false,
  );
  expectWebErrors(errors, "apps/web/keyframes.css: hardcoded-color");
  for (const file of imports) {
    expect(errors.some((err) => err.includes(file))).toBe(false);
  }
});

test("check-web-rules keeps formatters, disclosures, card sections and refresh in their shared homes", () => {
  const { write, check } = webFixture("magickites-web-shared-homes-");
  // The shared formatting module and the global chrome may do what pages may not.
  const shared = write({
    "apps/web/format.ts": [
      "export const decimal = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });",
      "export const formatUsdFixed = (usd: number) => `$${usd.toFixed(2)}`;",
      "export const local = (at: number) => new Date(at).toLocaleString();",
      "",
    ].join("\n"),
    "apps/web/dashboard-shell.tsx":
      'export function Shell() { return <IconButton icon="refresh" label="Refresh" />; }\n',
    "apps/web/ui/card.tsx":
      "export function Card() { return <section><details><summary>Raw</summary></details></section>; }\n",
    // A compliant page: card sections (also behind conditionals and fragments),
    // retries, server actions with refresh wording, and lookalike strings.
    "apps/web/clean.tsx": [
      'const digits = new RegExp("^\\\\d+$", "u");',
      "const sorter = new Intl.Collator(undefined, { numeric: true });",
      "export function Clean({ ok, query, update, recheck }: any) {",
      "  return (",
      "    <Card>",
      "      <CardHeader><CardTitle>Spend</CardTitle></CardHeader>",
      "      {ok ? <CardContent>{digits.source}</CardContent> : <><CardFooter /></>}",
      "      <CardContent>",
      "        <Button onClick={() => void query.refetch()}>Retry</Button>",
      '        <Button onClick={() => update({ action: "refresh" })}>Refresh from GitHub</Button>',
      '        <IconButton icon="refresh" label="Re-check permissions" onClick={recheck} />',
      '        {["b", "a"].sort(sorter.compare).join("")}',
      "      </CardContent>",
      "    </Card>",
      "  );",
      "}",
      "",
    ].join("\n"),
  });
  const clean = check(shared);
  expect(clean.errors).toEqual([]);

  const badFiles = write({
    "apps/web/bad.tsx": [
      "const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });",
      'const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });',
      'const usd = (n: number) => n.toLocaleString(undefined, { style: "currency", currency: "USD" });',
      "const hourly = (n: number) => `≈ $${n.toFixed(3)} per hour`;",
      'const plain = (n: number) => "$" + n.toFixed(2);',
      "export function Bad({ at, query, price }: any) {",
      "  return (",
      "    <>",
      "      <Card>",
      '        <div className="flex justify-between"><CardTitle>Pool activity</CardTitle></div>',
      "        <CardContent><CardHeader><CardTitle>Nested</CardTitle></CardHeader></CardContent>",
      "      </Card>",
      "      <details><summary>Options</summary></details>",
      "      <Button onClick={() => void query.refetch()}>Refresh jobs</Button>",
      '      <IconButton label="Refresh" icon="refresh" />',
      "      <span title={new Date(at).toLocaleTimeString()}>",
      "        Volume (${price.toFixed(2)}/mo) {number.format(1)} {date.format(at)} {usd(1)}",
      "        {hourly(1)} {plain(1)}",
      "      </span>",
      "    </>",
      "  );",
      "}",
      "",
    ].join("\n"),
  });
  const dirty = check([...shared, ...badFiles]);
  expect(dirty.counts["apps/web/bad.tsx"]).toMatchObject({
    "local-formatter": 4,
    "local-currency-format": 3,
    "raw-disclosure": 2,
    "card-structure": 2,
    "page-refresh-button": 2,
  });
  for (const file of shared) expect(dirty.counts[file]).toBeUndefined();
  expectWebErrors(
    dirty.errors,
    "apps/web/bad.tsx: local-formatter has 4 violations (baseline allows 0)",
  );
});

test("settings guard fields, inline help and related form actions independently", () => {
  const { write, check: scan } = webFixture("magickites-settings-");
  const file = "apps/web/pool-settings.tsx";
  const check = (component: string) => {
    const tracked = write({
      [file]: `import { Card, FormSection } from "./ui/index.ts";
      ${component}
      const Search = async () => <Input />;`,
    });
    return scan(tracked);
  };
  const form = (body: string) =>
    check(`export const RoutingSettings = () =>
    <form>{ready && <>${body}</>}</form>;`).errors;
  const save = '<Button type="submit">Save</Button>';
  const reload = "<Button>Reload settings</Button>";
  const field = '<Label>Order</Label><FieldHelp label="Order" />';
  expect(
    form(`<FormSection footer={<>${save}${reload}</>}>
    <div className="flex">${field}</div><Input /></FormSection>
    <Card><CardContent><FormField help="Time"><NativeSelect /></FormField></CardContent></Card>`),
  ).toEqual([]);
  expect(
    form(`<FormSection><div className="flex">
    <div>${save}</div><div>${reload}</div></div></FormSection>`),
  ).toEqual([]);
  for (const split of [
    `<FormSection footer={${save}}>${reload}</FormSection>`,
    `<FormSection footer={${save}} headerAction={<Button>Cancel</Button>} />`,
    `<FormSection headerAction={${save}}><Button type="reset" /></FormSection>`,
  ])
    expect(form(split).join("\n")).toContain("form-action-row has 1 violation");
  const errors = form(`<div><Input /></div><FormSection>
    <fieldset className="grid">${field}</fieldset>
    <div><label>Time</label><InfoTip /></div>
    <div>${save}</div><div>${reload}</div></FormSection>`);
  expect(errors.join("\n")).toContain("settings-section has 1 violation");
  expect(errors.join("\n")).toContain("field-help-inline has 2 violations");
  expect(errors.join("\n")).toContain("form-action-row has 1 violation");
  const bare = check(`export function PoolSettings() {
      return <FormField label="Order"><Input /></FormField>;
    }`);
  expect(bare.counts[file]).toEqual({ "settings-section": 1 });
});

test("check-web-rules keeps surfaces, notices, attention lists, switches and disclosures on shared components", () => {
  const { write, check } = webFixture("magickites-web-shared-surfaces-");
  // Shared components and the global chrome own their surfaces and live regions.
  const shared = write({
    "apps/web/ui/sample.tsx": [
      'import * as SwitchPrimitive from "@radix-ui/react-switch";',
      'import { noticeClasses } from "./alert.tsx";',
      "export function Sample({ on }: any) {",
      "  return (",
      '    <div className="rounded-md border bg-[var(--tile)]">',
      '      <div className={noticeClasses} role="status" />',
      '      <span role="switch" aria-checked={on} />',
      "      <SwitchPrimitive.Root />",
      "    </div>",
      "  );",
      "}",
      "",
    ].join("\n"),
    "apps/web/dashboard-shell.tsx": [
      'import { noticeClasses } from "./ui/alert.tsx";',
      "export function Shell({ on }: any) {",
      "  return (",
      "    <>",
      '      <div id="notice" className={cn(noticeClasses, "mb-4")} role="status" />',
      '      <section className="rounded-[var(--radius)] bg-[var(--paper)] p-5">{on}</section>',
      "    </>",
      "  );",
      "}",
      "",
    ].join("\n"),
    // Pages on the shared equivalents, plus lookalikes that must stay quiet:
    // borders without a surface, hover and state fills, positioned overlays,
    // plain live regions, and expand buttons.
    "apps/web/clean-surfaces.tsx": [
      'import { Alert, AttentionList, Button, Card, CardContent, Disclosure, LabeledSwitch, Panel, StatCard, Switch, TableRow } from "./ui/index.ts";',
      'const inset = "grid gap-2 rounded-md p-3";',
      "export function Clean({ on, open, toggle, items }: any) {",
      "  return (",
      '    <Card className="min-w-0">',
      "      <CardContent>",
      '        <StatCard label="Busy" value={2} className="col-span-2" />',
      '        <Panel className="col-span-full">{on}</Panel>',
      "        <div className={inset}>{on}</div>",
      '        <div className="rounded-md border border-[var(--border)] p-3">{on}</div>',
      '        <div className="rounded-md border hover:bg-[var(--tile)] data-[active=true]:bg-[var(--paper)]">{on}</div>',
      '        <ul className="absolute rounded-md border bg-[var(--paper)]">{on}</ul>',
      '        <div className="rounded-lg bg-[var(--surface)]">{on}</div>',
      '        <Alert tone="attention" role="status" badge="Saved">{on}</Alert>',
      '        <span role="status" className="text-[var(--muted)]">{on}</span>',
      "        <AttentionList items={items} />",
      '        <Switch checked={on} aria-label="Enabled" />',
      '        <LabeledSwitch role="switch" aria-checked={on}>{on}</LabeledSwitch>',
      "        <Button aria-expanded={open} onClick={toggle}>{on}</Button>",
      '        <Disclosure label="Details">{on}</Disclosure>',
      '        <TableRow variant="group" className="text-right" />',
      "      </CardContent>",
      "    </Card>",
      "  );",
      "}",
      "",
    ].join("\n"),
  });
  const clean = check(shared);
  expect(clean.errors).toEqual([]);
  expect(clean.violations).toEqual([]);

  const badFiles = write({
    "apps/web/bad-surfaces.tsx": [
      'import * as Collapsible from "@radix-ui/react-collapsible";',
      'import * as SwitchPrimitive from "@radix-ui/react-switch";',
      'import { noticeClasses } from "./ui/alert.tsx";',
      'const nested = "grid gap-2 rounded-md border border-[var(--border)] bg-[var(--tile)] p-3";',
      "export function Bad({ on, items }: any) {",
      "  return (",
      "    <>",
      "      <div className={nested}>{on}</div>",
      '      <section className={cn("rounded-[var(--radius)] border", on && "bg-(--surface)")}>{on}</section>',
      '      <a href="#/x" className="grid rounded-[var(--radius)] bg-[var(--tile)] p-3">{on}</a>',
      '      <div className="rounded-[var(--radius)] bg-[var(--paper)] p-4">{on}</div>',
      '      <Card className="bg-[var(--surface)]"><CardContent>{on}</CardContent></Card>',
      '      <StatCard label="Busy" value={2} className="bg-[var(--paper)]" />',
      '      <TableRow className="bg-[var(--surface)] font-semibold" />',
      '      <div className={noticeClasses} data-tone="error" role="alert">{on}</div>',
      '      <div role="status" className="rounded-md border-l-4 bg-[var(--warn-soft)] px-3">{on}</div>',
      // Translucent fills still paint the surface or tone.
      '      <div className="rounded-md border bg-[var(--tile)]/80">{on}</div>',
      '      <span className="bg-(--paper)/50">{on}</span>',
      '      <div role="alert" className="bg-[var(--error-soft)]/60">{on}</div>',
      '      <section aria-label="Needs attention">{items}</section>',
      "      <h3>Needs attention</h3>",
      '      <button role="switch" aria-checked={on} />',
      "      <span aria-checked={on} />",
      "      <details><summary>{on}</summary></details>",
      "      <Collapsible.Root />",
      "      <SwitchPrimitive.Root />",
      "    </>",
      "  );",
      "}",
      "",
    ].join("\n"),
  });
  const dirty = check([...shared, ...badFiles]);
  expect(dirty.counts["apps/web/bad-surfaces.tsx"]).toMatchObject({
    "ad-hoc-surface": 3,
    "surface-token": 3,
    "surface-override": 3,
    "page-notice": 3,
    "page-attention-list": 2,
    "page-switch": 3,
    "raw-disclosure": 3,
  });
  for (const file of shared) expect(dirty.counts[file]).toBeUndefined();
  // Each message names the shared component to use instead.
  const detailsOf = (rule: string) =>
    dirty.violations
      .filter((v) => v.rule === rule)
      .map((v) => v.detail)
      .join("\n");
  expect(detailsOf("ad-hoc-surface")).toContain(
    "use Card for a section, StatCard for a KPI or Panel for a nested panel",
  );
  expect(detailsOf("surface-token")).toContain("Card, StatCard and Panel");
  expect(detailsOf("surface-override")).toContain('TableRow variant="group"');
  expect(detailsOf("page-notice")).toContain("use Alert");
  expect(detailsOf("page-attention-list")).toContain("use AttentionList");
  expect(detailsOf("page-switch")).toContain("use Switch or LabeledSwitch");
  expect(detailsOf("raw-disclosure")).toContain(
    "use Disclosure or TechnicalDetails",
  );
  expectWebErrors(
    dirty.errors,
    "apps/web/bad-surfaces.tsx: ad-hoc-surface has 3 violations (baseline allows 0)",
  );
});

test("validateBaselineShrinkOnly rejects increases across oxlint, styles, and web baselines while allowing decreases", () => {
  const existing: LintBaseline = {
    formatScope: "all",
    oxlint: { "apps/web/a.tsx": { "eslint(no-shadow)": 2 } },
    styles: {
      cssMaxLines: 100,
      duplicateDeclarationBlocks: {},
      duplicateSelectors: { ".dup": 2 },
      allowedPagePrefixedSelectors: [".fleet-old"],
    },
    web: {
      violations: { "apps/web/a.tsx": { "raw-paragraph": 3 } },
      semanticControlExceptions: [],
    },
  };

  // Shrinking counts pass.
  const shrunk: LintBaseline = {
    formatScope: "all",
    oxlint: { "apps/web/a.tsx": { "eslint(no-shadow)": 1 } },
    styles: {
      cssMaxLines: 90,
      duplicateDeclarationBlocks: {},
      duplicateSelectors: {},
      allowedPagePrefixedSelectors: [],
    },
    web: {
      violations: { "apps/web/a.tsx": { "raw-paragraph": 1 } },
      semanticControlExceptions: [],
    },
  };
  expect(validateBaselineShrinkOnly(existing, shrunk)).toEqual([]);

  // Raising any count or adding a new selector/file fails.
  const raised: LintBaseline = {
    formatScope: "all",
    oxlint: { "apps/web/a.tsx": { "eslint(no-shadow)": 3 } },
    styles: {
      cssMaxLines: 101,
      duplicateDeclarationBlocks: { "a:1; b:2": 2 },
      duplicateSelectors: { ".dup": 3 },
      allowedPagePrefixedSelectors: [".fleet-old", ".fleet-new"],
    },
    web: {
      violations: {
        "apps/web/a.tsx": { "raw-paragraph": 4 },
        "apps/web/b.tsx": { "inline-style": 1 },
      },
      semanticControlExceptions: [],
    },
  };
  const regressions = validateBaselineShrinkOnly(existing, raised);
  expect(regressions.length).toBe(7);
  expect(regressions.some((r) => r.includes("oxlint"))).toBe(true);
  expect(regressions.some((r) => r.includes("styles.cssMaxLines"))).toBe(true);
  expect(
    regressions.some((r) => r.includes("styles.duplicateDeclarationBlocks")),
  ).toBe(true);
  expect(regressions.some((r) => r.includes("styles.duplicateSelectors"))).toBe(
    true,
  );
  expect(
    regressions.some((r) => r.includes("styles.allowedPagePrefixedSelectors")),
  ).toBe(true);
  expect(
    regressions.some((r) => r.includes("web.violations apps/web/a.tsx")),
  ).toBe(true);
  expect(
    regressions.some((r) => r.includes("web.violations apps/web/b.tsx")),
  ).toBe(true);

  // A newly added web rule may record its first counts once, by name; a rule already listed still only shrinks.
  const firstCounts: LintBaseline = {
    ...shrunk,
    web: {
      violations: {
        "apps/web/a.tsx": { "raw-paragraph": 1, "page-notice": 2 },
        "apps/web/b.tsx": { "page-notice": 1 },
      },
      semanticControlExceptions: [],
    },
  };
  expect(validateBaselineShrinkOnly(existing, firstCounts)).toHaveLength(2);
  expect(
    validateBaselineShrinkOnly(existing, firstCounts, new Set(["page-notice"])),
  ).toEqual([]);
  expect(
    validateBaselineShrinkOnly(existing, shrunk, new Set(["raw-paragraph"])),
  ).toEqual([
    "web rule raw-paragraph is already in the baseline; --record-new-rule only records a rule's first counts",
  ]);

  // A rule whose count reached zero stays known, so it cannot be recorded again.
  const clearedNotice: LintBaseline = {
    ...existing,
    web: { ...existing.web, knownRules: ["page-notice", "raw-paragraph"] },
  };
  expect(
    validateBaselineShrinkOnly(
      clearedNotice,
      firstCounts,
      new Set(["page-notice"]),
    ),
  ).toContain(
    "web rule page-notice is already in the baseline; --record-new-rule only records a rule's first counts",
  );
});
