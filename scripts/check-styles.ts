import { existsSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";

export interface StylesBaseline {
  cssMaxLines: number;
  duplicateDeclarationBlocks: Record<string, number>;
  duplicateSelectors: Record<string, number>;
  allowedPagePrefixedSelectors: string[];
}

export interface CssRuleBlock {
  file: string;
  atContext: string;
  selector: string;
  declarations: string[];
  line: number;
}

export interface StylesSnapshot {
  totalCssLines: number;
  duplicateDeclarationBlocks: Record<string, number>;
  duplicateSelectors: Record<string, number>;
  pagePrefixedSelectors: string[];
}

export interface StylesCheckResult {
  errors: string[];
  snapshot: StylesSnapshot;
}

/**
 * Dashboard page and feature prefixes that belong in shared primitives or
 * utility classes rather than new page-scoped CSS classes under apps/web.
 */
const PAGE_PREFIXES = new Set([
  "activity",
  "alert",
  "alerts",
  "analytics",
  "api-usage",
  "build",
  "builds",
  "capacity",
  "dashboard",
  "fleet",
  "github",
  "history",
  "job",
  "jobs",
  "limit",
  "limits",
  "maintenance",
  "pool",
  "pools",
  "rate-card",
  "release",
  "releases",
  "runner",
  "runners",
  "savings",
  "scaling",
  "settings",
  "setup",
  "transfer",
  "usage",
  "user",
  "users",
]);

const SOURCE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".css",
]);

// Constructed dynamically so this file never contains a literal bare directive token.
const DIRECTIVE_TOKENS = [
  `${"@"}ts-ignore`,
  `${"@"}ts-expect-error`,
  `${"oxlint"}-disable-next-line`,
  `${"oxlint"}-disable-line`,
  `${"oxlint"}-disable`,
  `${"eslint"}-disable-next-line`,
  `${"eslint"}-disable-line`,
  `${"eslint"}-disable`,
  `${"bun"}-fmt-ignore`,
  `${"prettier"}-ignore`,
];

const DIRECTIVE_TOKEN_RE = new RegExp(
  `(?<![a-zA-Z0-9_@-])(${DIRECTIVE_TOKENS.map(escapeRegex).join("|")})\\b([^\\r\\n]*)`,
);

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function countLines(content: string): number {
  if (content.length === 0) return 0;
  let count = 1;
  for (let i = 0; i < content.length; i += 1) {
    if (content.charCodeAt(i) === 10) count += 1;
  }
  if (content.endsWith("\n")) count -= 1;
  return count;
}

/** Strip CSS comments while preserving newlines and properly skipping string escapes. */
function stripCssComments(source: string): string {
  let out = "";
  let i = 0;
  let inSingle = false;
  let inDouble = false;

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (inSingle) {
      out += ch;
      if (ch === "\\" && i + 1 < source.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "'") inSingle = false;
      i += 1;
      continue;
    }

    if (inDouble) {
      out += ch;
      if (ch === "\\" && i + 1 < source.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') inDouble = false;
      i += 1;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (
        i < source.length &&
        !(source[i] === "*" && source[i + 1] === "/")
      ) {
        out += source[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function normalizeDeclaration(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const colon = trimmed.indexOf(":");
  if (colon <= 0) return null;
  const prop = trimmed.slice(0, colon).trim().toLowerCase();
  const value = normalizeWhitespace(trimmed.slice(colon + 1));
  if (!prop || !value) return null;
  return `${prop}:${value}`;
}

function isContainerAtRule(header: string): boolean {
  const lower = header.toLowerCase();
  return (
    lower.startsWith("@media") ||
    lower.startsWith("@supports") ||
    lower.startsWith("@layer") ||
    lower.startsWith("@container") ||
    lower.startsWith("@scope")
  );
}

function combineNestedSelector(
  parentSelector: string,
  childSelector: string,
): string {
  if (!parentSelector) return childSelector;
  if (childSelector.includes("&")) {
    return normalizeWhitespace(childSelector.replaceAll("&", parentSelector));
  }
  return normalizeWhitespace(`${parentSelector} ${childSelector}`);
}

interface BlockParseContext {
  file: string;
  atContext: string;
  parentSelector: string;
  skip: boolean;
  startLine: number;
  blocks: CssRuleBlock[];
}

/**
 * Recursively parse CSS statements so both top-level rules and native CSS
 * nested rules emit separate `CssRuleBlock` entries without leaking nested
 * declarations into their parent rule.
 */
function parseCssBody(body: string, ctx: BlockParseContext): string[] {
  const declarations: string[] = [];
  let i = 0;
  let line = ctx.startLine;
  let stmtStartLine = ctx.startLine;
  let buffer = "";
  let parenDepth = 0;
  let inSingle = false;
  let inDouble = false;

  while (i < body.length) {
    const ch = body[i];
    const next = body[i + 1];
    if (ch === "\n") line += 1;

    if (inSingle) {
      buffer += ch;
      if (ch === "\\" && i + 1 < body.length) {
        if (next === "\n") line += 1;
        buffer += next;
        i += 2;
        continue;
      }
      if (ch === "'") inSingle = false;
      i += 1;
      continue;
    }

    if (inDouble) {
      buffer += ch;
      if (ch === "\\" && i + 1 < body.length) {
        if (next === "\n") line += 1;
        buffer += next;
        i += 2;
        continue;
      }
      if (ch === '"') inDouble = false;
      i += 1;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      buffer += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      buffer += ch;
      i += 1;
      continue;
    }

    if (ch === "(") {
      parenDepth += 1;
      buffer += ch;
      i += 1;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
      buffer += ch;
      i += 1;
      continue;
    }

    if (ch === ";" && parenDepth === 0) {
      if (ctx.parentSelector && !ctx.skip) {
        const decl = normalizeDeclaration(buffer);
        if (decl) declarations.push(decl);
      }
      buffer = "";
      stmtStartLine = line;
      i += 1;
      continue;
    }

    if (ch === "{" && parenDepth === 0) {
      const header = normalizeWhitespace(buffer);
      const blockLine = stmtStartLine;
      const bodyStartLine = line;
      buffer = "";

      // Capture matching `{ ... }` body while handling string escapes accurately.
      let depth = 1;
      let inner = "";
      i += 1;
      let bSingle = false;
      let bDouble = false;
      while (i < body.length && depth > 0) {
        const bch = body[i];
        const bnext = body[i + 1];
        if (bch === "\n") line += 1;

        if (bSingle) {
          inner += bch;
          if (bch === "\\" && i + 1 < body.length) {
            if (bnext === "\n") line += 1;
            inner += bnext;
            i += 2;
            continue;
          }
          if (bch === "'") bSingle = false;
          i += 1;
          continue;
        }
        if (bDouble) {
          inner += bch;
          if (bch === "\\" && i + 1 < body.length) {
            if (bnext === "\n") line += 1;
            inner += bnext;
            i += 2;
            continue;
          }
          if (bch === '"') bDouble = false;
          i += 1;
          continue;
        }

        if (bch === "'") {
          bSingle = true;
          inner += bch;
          i += 1;
          continue;
        }
        if (bch === '"') {
          bDouble = true;
          inner += bch;
          i += 1;
          continue;
        }

        if (bch === "{") {
          depth += 1;
          inner += bch;
          i += 1;
          continue;
        }
        if (bch === "}") {
          depth -= 1;
          i += 1;
          if (depth === 0) break;
          inner += bch;
          continue;
        }
        inner += bch;
        i += 1;
      }

      if (header) {
        if (header.startsWith("@")) {
          const skipChild = ctx.skip || !isContainerAtRule(header);
          const nextAtContext = ctx.atContext
            ? `${ctx.atContext} | ${header}`
            : header;
          const nestedDecls = parseCssBody(inner, {
            file: ctx.file,
            atContext: nextAtContext,
            parentSelector: ctx.parentSelector,
            skip: skipChild,
            startLine: bodyStartLine,
            blocks: ctx.blocks,
          });
          if (!skipChild && ctx.parentSelector && nestedDecls.length > 0) {
            ctx.blocks.push({
              file: ctx.file,
              atContext: nextAtContext,
              selector: ctx.parentSelector,
              declarations: nestedDecls,
              line: blockLine,
            });
          }
        } else {
          const fullSelector = combineNestedSelector(
            ctx.parentSelector,
            header,
          );
          const ruleDecls = parseCssBody(inner, {
            file: ctx.file,
            atContext: ctx.atContext,
            parentSelector: fullSelector,
            skip: ctx.skip,
            startLine: bodyStartLine,
            blocks: ctx.blocks,
          });
          if (!ctx.skip) {
            ctx.blocks.push({
              file: ctx.file,
              atContext: ctx.atContext,
              selector: fullSelector,
              declarations: ruleDecls,
              line: blockLine,
            });
          }
        }
      }

      stmtStartLine = line;
      continue;
    }

    if (
      buffer.trim().length === 0 &&
      ch !== undefined &&
      ch.trim().length > 0
    ) {
      stmtStartLine = line;
    }
    buffer += ch;
    i += 1;
  }

  if (ctx.parentSelector && !ctx.skip) {
    const trailing = normalizeDeclaration(buffer);
    if (trailing) declarations.push(trailing);
  }
  return declarations;
}

function parseCssBlocks(file: string, source: string): CssRuleBlock[] {
  const stripped = stripCssComments(source);
  const blocks: CssRuleBlock[] = [];
  parseCssBody(stripped, {
    file,
    atContext: "",
    parentSelector: "",
    skip: false,
    startLine: 1,
    blocks,
  });
  return blocks;
}

export function isPagePrefixedClassName(className: string): boolean {
  const lower = className.toLowerCase();
  for (const prefix of PAGE_PREFIXES) {
    if (lower.startsWith(`${prefix}-`)) return true;
  }
  return false;
}

function extractClassNamesFromSelector(selector: string): string[] {
  const matches = selector.matchAll(/\.([a-zA-Z][a-zA-Z0-9_-]*)/g);
  const names: string[] = [];
  for (const match of matches) {
    const name = match[1];
    if (name) names.push(name);
  }
  return names;
}

function hasReasonAfterDirective(token: string, trailing: string): boolean {
  const withoutClose = trailing.replace(/\*\/.*$/, "").trim();
  if (!withoutClose) return false;
  if (
    token.startsWith("oxlint-disable") ||
    token.startsWith("eslint-disable")
  ) {
    // Require an explicit reason separator (`--`, `—`, or `:`) followed by prose so
    // bare rule lists like `oxlint-disable-next-line no-shadow` cannot pass as a reason.
    const separatorMatch = withoutClose.match(/(?:--|—|:)\s*(.+)$/);
    if (!separatorMatch) return false;
    const reason = separatorMatch[1]?.trim() ?? "";
    return reason.length >= 3;
  }
  const stripped = withoutClose.replace(/^[-:–—\s]+/, "").trim();
  return stripped.length >= 3;
}

function hasReasonOnPrecedingLine(
  lines: readonly string[],
  lineIndex: number,
): boolean {
  if (lineIndex <= 0) return false;
  const prev = lines[lineIndex - 1]?.trim() ?? "";
  if (!prev) return false;
  if (DIRECTIVE_TOKEN_RE.test(prev)) return false;
  if (prev.startsWith("//")) {
    return prev.slice(2).trim().length >= 3;
  }
  if (prev.startsWith("/*") || prev.startsWith("*")) {
    const text = prev
      .replace(/^\/?\*+/, "")
      .replace(/\*+\/$/, "")
      .trim();
    return text.length >= 3;
  }
  return false;
}

/** Extract comment text segments per line (covering `//`, `/* ... *\/`, and multiline block comments). */
function extractCommentSlicesByLine(content: string): Map<number, string[]> {
  const byLine = new Map<number, string[]>();
  const add = (lineNum: number, text: string) => {
    let list = byLine.get(lineNum);
    if (!list) {
      list = [];
      byLine.set(lineNum, list);
    }
    list.push(text);
  };

  let i = 0;
  let line = 1;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;

  while (i < content.length) {
    const ch = content[i];
    const next = content[i + 1];

    if (inSingle) {
      if (ch === "\\" && i + 1 < content.length) {
        if (next === "\n") line += 1;
        i += 2;
        continue;
      }
      if (ch === "\n") {
        inSingle = false;
        line += 1;
      } else if (ch === "'") {
        inSingle = false;
      }
      i += 1;
      continue;
    }

    if (inDouble) {
      if (ch === "\\" && i + 1 < content.length) {
        if (next === "\n") line += 1;
        i += 2;
        continue;
      }
      if (ch === "\n") {
        inDouble = false;
        line += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      i += 1;
      continue;
    }

    if (inTemplate) {
      if (ch === "\\" && i + 1 < content.length) {
        if (next === "\n") line += 1;
        i += 2;
        continue;
      }
      if (ch === "\n") line += 1;
      else if (ch === "`") inTemplate = false;
      i += 1;
      continue;
    }

    if (ch === "\n") {
      line += 1;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      i += 1;
      continue;
    }
    if (ch === "`") {
      inTemplate = true;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      const start = i + 2;
      i += 2;
      while (i < content.length && content[i] !== "\n") i += 1;
      add(line, content.slice(start, i));
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      let segStart = i;
      while (
        i < content.length &&
        !(content[i] === "*" && content[i + 1] === "/")
      ) {
        if (content[i] === "\n") {
          add(line, content.slice(segStart, i));
          line += 1;
          segStart = i + 1;
        }
        i += 1;
      }
      add(line, content.slice(segStart, i));
      i += 2;
      continue;
    }

    i += 1;
  }

  return byLine;
}

export function checkDirectivesInContent(
  filePath: string,
  content: string,
): string[] {
  const errors: string[] = [];
  const lines = content.split(/\r?\n/);
  const commentSlices = extractCommentSlicesByLine(content);

  for (const [lineNum, segments] of commentSlices.entries()) {
    for (const segment of segments) {
      const match = segment.match(DIRECTIVE_TOKEN_RE);
      if (!match) continue;
      const token = match[1] ?? "";
      const trailing = match[2] ?? "";
      if (
        !hasReasonAfterDirective(token, trailing) &&
        !hasReasonOnPrecedingLine(lines, lineNum - 1)
      ) {
        errors.push(
          `${filePath}:${lineNum}: suppression directive "${token}" must include an explanatory reason on the same or immediately preceding line`,
        );
      }
    }
  }
  return errors;
}

function sortedRecord(
  map: Map<string, number>,
  minCount: number,
): Record<string, number> {
  const entries = [...map.entries()]
    .filter(([, count]) => count >= minCount)
    .toSorted(([a], [b]) => a.localeCompare(b));
  return Object.fromEntries(entries);
}

const VENDOR_PSEUDO_ELEMENT_RE = /::-(?:webkit|moz|ms|o)-/i;

export function analyzeCssFiles(
  repoRoot: string,
  cssFiles: readonly string[],
): StylesSnapshot {
  let totalCssLines = 0;
  const declBlockCounts = new Map<string, number>();
  const selectorCounts = new Map<string, number>();
  const pagePrefixed = new Set<string>();

  for (const relPath of cssFiles) {
    const fullPath = resolve(repoRoot, relPath);
    if (!existsSync(fullPath)) continue;
    const content = readFileSync(fullPath, "utf8");
    totalCssLines += countLines(content);

    const blocks = parseCssBlocks(relPath, content);
    for (const block of blocks) {
      // Vendor pseudo-elements (e.g., ::-webkit-meter-optimum-value and
      // ::-moz-meter-bar) cannot be combined in one selector list because
      // browsers drop the entire rule on an unrecognized pseudo-element.
      if (
        block.declarations.length >= 2 &&
        !VENDOR_PSEUDO_ELEMENT_RE.test(block.selector)
      ) {
        const signature = block.declarations
          .toSorted((a, b) => a.localeCompare(b))
          .join("; ");
        declBlockCounts.set(
          signature,
          (declBlockCounts.get(signature) ?? 0) + 1,
        );
      }

      // Key without filename so cross-file duplicate selectors under apps/web/**/*.css are caught.
      const selectorKey = block.atContext
        ? `${block.atContext} :: ${block.selector}`
        : block.selector;
      selectorCounts.set(
        selectorKey,
        (selectorCounts.get(selectorKey) ?? 0) + 1,
      );

      for (const className of extractClassNamesFromSelector(block.selector)) {
        if (isPagePrefixedClassName(className)) {
          pagePrefixed.add(`.${className}`);
        }
      }
    }
  }

  return {
    totalCssLines,
    duplicateDeclarationBlocks: sortedRecord(declBlockCounts, 2),
    duplicateSelectors: sortedRecord(selectorCounts, 2),
    pagePrefixedSelectors: [...pagePrefixed].toSorted((a, b) =>
      a.localeCompare(b),
    ),
  };
}

export function checkStylesAndDirectives(options: {
  repoRoot: string;
  cssFiles: readonly string[];
  sourceFiles: readonly string[];
  baseline: StylesBaseline;
}): StylesCheckResult {
  const errors: string[] = [];
  const snapshot = analyzeCssFiles(options.repoRoot, options.cssFiles);

  if (snapshot.totalCssLines > options.baseline.cssMaxLines) {
    errors.push(
      `CSS line budget exceeded: apps/web/**/*.css has ${snapshot.totalCssLines} lines (max ${options.baseline.cssMaxLines}). Reduce CSS rather than raising the budget.`,
    );
  } else if (snapshot.totalCssLines < options.baseline.cssMaxLines) {
    errors.push(
      `CSS line budget can shrink (${options.baseline.cssMaxLines} -> ${snapshot.totalCssLines}). Run \`bun scripts/lint.ts --update-baseline\` to lock in the lower budget.`,
    );
  }

  for (const [signature, count] of Object.entries(
    snapshot.duplicateDeclarationBlocks,
  )) {
    const allowed = options.baseline.duplicateDeclarationBlocks[signature] ?? 1;
    if (count > allowed) {
      errors.push(
        `Duplicate CSS declaration block (${count} occurrences, baseline allows ${allowed}): { ${signature} }`,
      );
    }
  }
  for (const [signature, allowed] of Object.entries(
    options.baseline.duplicateDeclarationBlocks,
  )) {
    const actual = snapshot.duplicateDeclarationBlocks[signature] ?? 0;
    if (actual < allowed) {
      errors.push(
        `Duplicate CSS declaration block baseline can shrink (${allowed} -> ${actual}) for { ${signature} }. Run \`bun scripts/lint.ts --update-baseline\`.`,
      );
    }
  }

  for (const [selectorKey, count] of Object.entries(
    snapshot.duplicateSelectors,
  )) {
    const allowed = options.baseline.duplicateSelectors[selectorKey] ?? 1;
    if (count > allowed) {
      errors.push(
        `Duplicate CSS selector (${count} occurrences, baseline allows ${allowed}): ${selectorKey}`,
      );
    }
  }
  for (const [selectorKey, allowed] of Object.entries(
    options.baseline.duplicateSelectors,
  )) {
    const actual = snapshot.duplicateSelectors[selectorKey] ?? 0;
    if (actual < allowed) {
      errors.push(
        `Duplicate CSS selector baseline can shrink (${allowed} -> ${actual}) for ${selectorKey}. Run \`bun scripts/lint.ts --update-baseline\`.`,
      );
    }
  }

  const allowedPageSet = new Set(options.baseline.allowedPagePrefixedSelectors);
  const actualPageSet = new Set(snapshot.pagePrefixedSelectors);
  for (const selector of snapshot.pagePrefixedSelectors) {
    if (!allowedPageSet.has(selector)) {
      errors.push(
        `Page-prefixed CSS selector "${selector}" is not in the shrinking allowlist; use shared primitives or utility classes instead.`,
      );
    }
  }
  const unusedAllowlist = options.baseline.allowedPagePrefixedSelectors.filter(
    (selector) => !actualPageSet.has(selector),
  );
  if (unusedAllowlist.length > 0) {
    errors.push(
      `Page-prefixed CSS allowlist can shrink (${unusedAllowlist.length} removed, e.g. ${unusedAllowlist.slice(0, 5).join(", ")}). Run \`bun scripts/lint.ts --update-baseline\`.`,
    );
  }

  for (const relPath of options.sourceFiles) {
    const ext = relPath.slice(relPath.lastIndexOf("."));
    if (!SOURCE_EXTENSIONS.has(ext)) continue;
    const fullPath = resolve(options.repoRoot, relPath);
    if (!existsSync(fullPath)) continue;
    const content = readFileSync(fullPath, "utf8");
    errors.push(...checkDirectivesInContent(relPath, content));
  }

  return { errors, snapshot };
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

export function defaultStylesFiles(repoRoot: string): {
  cssFiles: string[];
  sourceFiles: string[];
} {
  const tracked = listTrackedFiles(repoRoot);
  const cssFiles = tracked.filter(
    (file) => file.startsWith("apps/web/") && file.endsWith(".css"),
  );
  const sourceFiles = tracked.filter((file) => {
    const dot = file.lastIndexOf(".");
    return dot >= 0 && SOURCE_EXTENSIONS.has(file.slice(dot));
  });
  return { cssFiles, sourceFiles };
}

if (import.meta.main) {
  const repoRoot = resolve(import.meta.dir, "..");
  const baselinePath = resolve(repoRoot, "scripts/lint-baseline.json");
  const baselineJson = JSON.parse(readFileSync(baselinePath, "utf8")) as {
    styles: StylesBaseline;
  };
  const { cssFiles, sourceFiles } = defaultStylesFiles(repoRoot);
  const result = checkStylesAndDirectives({
    repoRoot,
    cssFiles,
    sourceFiles,
    baseline: baselineJson.styles,
  });

  if (result.errors.length > 0) {
    for (const err of result.errors) {
      console.error(`style-check: ${err}`);
    }
    process.exit(1);
  }
  console.log(
    `style-check: ok (${result.snapshot.totalCssLines}/${baselineJson.styles.cssMaxLines} CSS lines across ${cssFiles.length} files, ${sourceFiles.length} files checked for suppression reasons; root=${relative(process.cwd(), repoRoot) || "."})`,
  );
}
