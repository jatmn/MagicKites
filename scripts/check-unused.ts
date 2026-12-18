import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

/**
 * Runtime, build, and CLI entry points that are executed directly rather than
 * imported by another TypeScript module.
 */
export const DEFAULT_ENTRY_POINTS: ReadonlySet<string> = new Set([
  "apps/manager/server/main.ts",
  "apps/web/build.ts",
  "apps/web/entry.ts",
  "scripts/lint.ts",
  "scripts/test-cost-report.ts",
  "tools/managed-preflight.ts",
  "tools/release.ts",
  "tools/stacks-preview.ts",
]);

const IMPORT_SOURCE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
]);

function toPosixPath(value: string): string {
  return value.replaceAll("\\", "/");
}

function isExcludedCandidate(
  relPath: string,
  entryPoints: ReadonlySet<string>,
): boolean {
  if (entryPoints.has(relPath)) return true;
  if (relPath.endsWith(".d.ts")) return true;
  if (relPath.startsWith("tests/")) return true;
  if (/\.(?:test|spec)\.(?:ts|tsx)$/.test(relPath)) return true;
  if (/\.config\.(?:ts|tsx)$/.test(relPath)) return true;
  return false;
}

function loaderForFile(relPath: string): "ts" | "tsx" | "js" | "jsx" {
  if (relPath.endsWith(".tsx")) return "tsx";
  if (relPath.endsWith(".jsx")) return "jsx";
  if (relPath.endsWith(".ts")) return "ts";
  return "js";
}

/**
 * Extract relative specifiers using Bun's native AST transpiler for runtime
 * imports/re-exports/dynamic imports, plus a statement-anchored scan for
 * TypeScript `import type` / `export type` / `import("./x").T` references that
 * transpilation erases.
 */
function extractRelativeSpecifiers(relPath: string, source: string): string[] {
  const specifiers = new Set<string>();

  const transpiler = new Bun.Transpiler({ loader: loaderForFile(relPath) });
  for (const entry of transpiler.scanImports(source)) {
    if (entry.path.startsWith(".")) {
      specifiers.add(entry.path);
    }
  }

  // TypeScript type-only imports/re-exports are erased by scanImports().
  // Match only statement-start import/export declarations and TS import("...") type
  // expressions outside comment lines so string literals and comments never match.
  const withoutCommentLines = source
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trimStart();
      return (
        !trimmed.startsWith("//") &&
        !trimmed.startsWith("/*") &&
        !trimmed.startsWith("*")
      );
    })
    .join("\n");

  const typeImportExportRe =
    /(?:^|\n)[ \t]*(?:import|export)[ \t]+type\b[\s\S]{0,1000}?\bfrom[ \t]+["'](\.[^"'\r\n]+)["']/g;
  for (const match of withoutCommentLines.matchAll(typeImportExportRe)) {
    const spec = match[1];
    if (spec) specifiers.add(spec);
  }

  const mixedTypeImportExportRe =
    /(?:^|\n)[ \t]*(?:import|export)[ \t]*\{[^}]*\btype\b[^}]*\}[ \t]*from[ \t]+["'](\.[^"'\r\n]+)["']/g;
  for (const match of withoutCommentLines.matchAll(mixedTypeImportExportRe)) {
    const spec = match[1];
    if (spec) specifiers.add(spec);
  }

  const inlineImportTypeRe = /\bimport\(\s*["'](\.[^"'\r\n]+)["']\s*\)\./g;
  for (const match of withoutCommentLines.matchAll(inlineImportTypeRe)) {
    const spec = match[1];
    if (spec) specifiers.add(spec);
  }

  return [...specifiers];
}

function resolveRelativeTarget(
  repoRoot: string,
  importerRelPath: string,
  specifier: string,
  trackedTsSet: ReadonlySet<string>,
): string | null {
  const cleanSpec = specifier.split(/[?#]/, 1)[0] ?? "";
  if (!cleanSpec.startsWith(".")) return null;
  const baseAbs = resolve(repoRoot, dirname(importerRelPath), cleanSpec);
  const candidates = [
    baseAbs,
    `${baseAbs}.ts`,
    `${baseAbs}.tsx`,
    resolve(baseAbs, "index.ts"),
    resolve(baseAbs, "index.tsx"),
  ];
  if (cleanSpec.endsWith(".js")) {
    const stem = baseAbs.slice(0, -3);
    candidates.push(`${stem}.ts`, `${stem}.tsx`);
  }
  for (const candidate of candidates) {
    const rel = toPosixPath(relative(repoRoot, candidate));
    if (trackedTsSet.has(rel)) return rel;
  }
  return null;
}

export function findUnusedTypeScriptFiles(options: {
  repoRoot: string;
  trackedFiles: readonly string[];
  entryPoints?: ReadonlySet<string>;
}): string[] {
  const entryPoints = options.entryPoints ?? DEFAULT_ENTRY_POINTS;
  const normalizedTracked = options.trackedFiles.map(toPosixPath);
  const tsFiles = normalizedTracked.filter(
    (file) => file.endsWith(".ts") || file.endsWith(".tsx"),
  );
  const tsSet = new Set(tsFiles);
  const imported = new Set<string>();

  for (const relPath of normalizedTracked) {
    const dot = relPath.lastIndexOf(".");
    const ext = dot >= 0 ? relPath.slice(dot) : "";
    if (!IMPORT_SOURCE_EXTENSIONS.has(ext)) continue;
    const fullPath = resolve(options.repoRoot, relPath);
    if (!existsSync(fullPath)) continue;
    const source = readFileSync(fullPath, "utf8");
    for (const spec of extractRelativeSpecifiers(relPath, source)) {
      const target = resolveRelativeTarget(
        options.repoRoot,
        relPath,
        spec,
        tsSet,
      );
      if (target && target !== relPath) {
        imported.add(target);
      }
    }
  }

  return tsFiles
    .filter(
      (file) => !isExcludedCandidate(file, entryPoints) && !imported.has(file),
    )
    .toSorted((a, b) => a.localeCompare(b));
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

if (import.meta.main) {
  const repoRoot = resolve(import.meta.dir, "..");
  const trackedFiles = listTrackedFiles(repoRoot);
  const unused = findUnusedTypeScriptFiles({ repoRoot, trackedFiles });
  if (unused.length > 0) {
    for (const file of unused) {
      console.error(
        `unused-file: ${file} is not imported anywhere and is not a declared entry point`,
      );
    }
    process.exit(1);
  }
  console.log(
    `unused-check: ok (${trackedFiles.filter((f) => f.endsWith(".ts") || f.endsWith(".tsx")).length} TS/TSX files checked)`,
  );
}
