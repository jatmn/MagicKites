import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

export type RawControlTag =
  "button" | "table" | "dialog" | "select" | "input" | "textarea";

export interface SemanticControlException {
  file: string;
  tag: RawControlTag;
  count: number;
  reason: string;
}

export interface WebRulesBaseline {
  violations: Record<string, Record<string, number>>;
  semanticControlExceptions: SemanticControlException[];
  /** Every web rule the baseline has recorded, kept after its count reaches zero. */
  knownRules?: string[];
}

export interface WebRuleViolation {
  file: string;
  rule: string;
  detail: string;
}

export interface WebRulesCheckResult {
  errors: string[];
  violations: WebRuleViolation[];
  counts: Record<string, Record<string, number>>;
}

const RAW_CONTROL_TAGS: ReadonlySet<string> = new Set<RawControlTag>([
  "button",
  "table",
  "dialog",
  "select",
  "input",
  "textarea",
]);

const PAGE_BODY_CONTAINERS: ReadonlySet<string> = new Set([
  "div",
  "section",
  "main",
  "article",
  "aside",
  "header",
  "footer",
  "nav",
  "form",
  "fieldset",
  "ul",
  "ol",
  "dl",
  "li",
  "span",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "small",
  "blockquote",
  "Card",
]);

const SHARED_HEADER_COMPONENTS: ReadonlySet<string> = new Set([
  "PageHeader",
  "PageTemplate",
  "PageShell",
]);

const SHARED_EMPTY_COMPONENTS: ReadonlySet<string> = new Set([
  "EmptyState",
  "UnavailableState",
  "Empty",
  "Unavailable",
]);

const COLOR_STYLE_PROPS: ReadonlySet<string> = new Set([
  "color",
  "background",
  "backgroundColor",
  "borderColor",
  "borderTopColor",
  "borderRightColor",
  "borderBottomColor",
  "borderLeftColor",
  "outlineColor",
  "fill",
  "stroke",
  "accentColor",
  "caretColor",
  "textDecorationColor",
]);

const JSX_COLOR_PROPS: ReadonlySet<string> = new Set([
  "fill",
  "stroke",
  "color",
  "stopColor",
  "floodColor",
  "lightingColor",
]);

const DISPLAY_TEXT_PROPS: ReadonlySet<string> = new Set([
  "label",
  "title",
  "placeholder",
  "aria-label",
  "emptyText",
  "emptyMessage",
  "fallback",
  "text",
  "message",
  "description",
]);

const ALLOWED_COLOR_KEYWORDS: ReadonlySet<string> = new Set([
  "none",
  "currentcolor",
  "transparent",
  "inherit",
  "initial",
  "unset",
  "revert",
]);

const BARE_PLACEHOLDER_VALUES: ReadonlySet<string> = new Set([
  "unavailable",
  "not checked",
  "none found",
]);

const LEGACY_ROUTED_PAGE_FILES: ReadonlySet<string> = new Set([
  "apps/web/activity.tsx",
  "apps/web/api-usage.tsx",
  "apps/web/build-view.tsx",
  "apps/web/dashboard-pages.tsx",
  "apps/web/github-app.tsx",
  "apps/web/history.tsx",
  "apps/web/job-history.tsx",
  "apps/web/jobs.tsx",
  "apps/web/limits.tsx",
  "apps/web/pool-create.tsx",
  "apps/web/pool-overview.tsx",
  "apps/web/releases.tsx",
  "apps/web/savings.tsx",
  "apps/web/usage.tsx",
  "apps/web/users.tsx",
]);

/** The one module allowed to build `Intl` formatters and `$` amounts. */
const SHARED_FORMAT_FILE = "apps/web/format.ts";
/** The global chrome that owns the dashboard-wide Refresh control. */
const GLOBAL_CHROME_FILE = "apps/web/dashboard-shell.tsx";

const INTL_FORMATTERS: ReadonlySet<string> = new Set([
  "NumberFormat",
  "DateTimeFormat",
  "RelativeTimeFormat",
]);

const LOCALE_FORMAT_METHODS: ReadonlySet<string> = new Set([
  "toLocaleString",
  "toLocaleDateString",
  "toLocaleTimeString",
]);

const BUTTON_COMPONENTS: ReadonlySet<string> = new Set([
  "Button",
  "IconButton",
  "ActionButton",
]);

const REFETCH_CALLS: ReadonlySet<string> = new Set([
  "refetch",
  "invalidateQueries",
  "refetchQueries",
  "resetQueries",
]);

const SETTINGS_SECTIONS = new Set(["Card", "FormSection"]);
const SETTINGS_CONTROLS = new Set([
  "FormField",
  "NumberField",
  "Input",
  "Textarea",
  "NativeSelect",
  "Select",
  "Switch",
  "LabeledSwitch",
  "Checkbox",
  "input",
  "select",
  "textarea",
]);

// Legacy settings bodies also live in modules with non-settings helpers
// (notably github-app.tsx, shared with pool creation and Jobs).
const SETTINGS_BODIES = new Set([
  "RouteEditor",
  "RoutingFields",
  "GitHubApp",
  "Buildkite",
  "Regions",
  "General",
  "RunnerSizeEditor",
  "ApiUsage",
  "ApiReport",
  "CapacityLimits",
  "createFleetCapacity",
  "createFleetMaintenance",
]);

interface LayoutParent {
  tag: string;
  end: number;
  sectionProps: ObjectPropertySlice[] | undefined;
  row: boolean;
  stacked: boolean;
  actions?: { submit?: FormAction; secondary: FormAction[] };
}

interface FormAction {
  row: LayoutParent;
  region: ObjectPropertySlice | undefined;
}

// Bun emits named functions and parenthesized arrow parameters. Bound each
// settings body so another export in the same module can render unrelated UI.
function settingsBodyEnd(
  tokens: readonly JsToken[],
  start: number,
  settingsFile: boolean,
) {
  const name = tokens[start + 1]?.value ?? "";
  const previous =
    tokens[start - (tokens[start - 1]?.value === "async" ? 2 : 1)]?.value;
  if (
    !name.includes("Settings") &&
    !SETTINGS_BODIES.has(name) &&
    !(
      settingsFile &&
      (previous === "export" ||
        previous === "default" ||
        /(?:Tab|Page)$/.test(name)) &&
      !name.endsWith("Field")
    )
  )
    return -1;
  let open = start + 2;
  if (tokens[start]?.value === "const") {
    if (tokens[open]?.value !== "=") return -1;
    open += tokens[open + 1]?.value === "async" ? 2 : 1;
  }
  if (tokens[open]?.value !== "(") return -1;
  let body = findMatchingClose(tokens, open, "(", ")") + 1;
  if (tokens[body]?.value === "=>") body++;
  if (tokens[body]?.value === "{")
    return findMatchingClose(tokens, body, "{", "}");
  return expressionEnd(tokens, body);
}

// Stop at the next top-level comma or statement.
function expressionEnd(tokens: readonly JsToken[], body: number) {
  for (let i = body; i < tokens.length; i++) {
    const token = tokens[i];
    if (token?.kind !== "punct") continue;
    if (token.value === ";" || token.value === ",") return i;
    if (token.value === "(") i = findMatchingClose(tokens, i, "(", ")");
    if (token.value === "{") i = findMatchingClose(tokens, i, "{", "}");
    if (token.value === "[") i = findMatchingClose(tokens, i, "[", "]");
  }
  return tokens.length;
}

const CARD_SECTIONS: ReadonlySet<string> = new Set([
  "CardHeader",
  "CardContent",
  "CardFooter",
]);

/** Bare containers that become an ad-hoc card or panel when given a surface. */
const SURFACE_CONTAINER_TAGS: ReadonlySet<string> = new Set([
  "div",
  "section",
  "article",
  "aside",
]);

/** Shared components that own their surface; pages pick a variant instead. */
const SHARED_SURFACE_COMPONENTS: ReadonlySet<string> = new Set([
  "Card",
  "StatCard",
  "Panel",
  "Alert",
  "AttentionList",
  "Disclosure",
  "TechnicalDetails",
  "FormSection",
  "TableRow",
]);

/** Elevation surfaces owned by `Card` (`--paper`) and `StatCard` / `Panel` (`--tile`). */
const OWNED_SURFACE_TOKENS: ReadonlySet<string> = new Set(["paper", "tile"]);

const OVERLAY_POSITION_CLASSES: ReadonlySet<string> = new Set([
  "absolute",
  "fixed",
  "sticky",
]);

const PAGE_DISCLOSURE_PACKAGES: ReadonlySet<string> = new Set([
  "@radix-ui/react-collapsible",
  "@radix-ui/react-accordion",
]);
const PAGE_SWITCH_PACKAGE = "@radix-ui/react-switch";

// An optional opacity suffix (`bg-[var(--tile)]/50`) still paints that surface.
const SURFACE_BG_RE =
  /^bg-(?:\[var\(--(page|paper|surface|tile)\)\]|\(--(page|paper|surface|tile)\))(?:\/\d+)?$/;
const SOFT_BG_RE =
  /^bg-(?:\[var\(--[a-z]+-soft\)\]|\(--[a-z]+-soft\))(?:\/\d+)?$/;
const FULL_BORDER_RE = /^border(?:-\d+)?$/;
const PANEL_RADIUS_RE =
  /^rounded(?:-(?:xs|sm|md|lg|xl|[234]xl|\[[^\]]+\]|\([^)]+\)))?$/;

const EXACT_HEX_COLOR_RE =
  /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const INLINE_HEX_COLOR_RE =
  /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})\b/;
const COLOR_FN_RE = /\b(?:rgba?|hsla?|oklch|oklab|lch|lab|hwb)\s*\(/i;
const TW_ARBITRARY_COLOR_RE =
  /\b(?:text|bg|border|border-[trblxy]|fill|stroke|ring|outline|decoration|accent|caret|from|via|to|divide|placeholder|shadow)-\[(?:#[0-9a-fA-F]{3,8}|(?:rgba?|hsla?|oklch|oklab|lch|lab|hwb)\([^\]]+\))\]/i;
const TW_ARBITRARY_FONT_SIZE_RE =
  /\btext-\[\d+(?:\.\d+)?(?:px|rem|em|pt|%|ch|vw|vh)\]/i;
const CSS_VALUE_HARDCODED_COLOR_RE =
  /(?:#(?:[0-9a-fA-F]{3,8})\b|\b(?:rgba?|hsla?|oklch|oklab|lch|lab|hwb)\s*\(|\b(?:white|black)\b)/i;

const tsxTranspiler = new Bun.Transpiler({
  loader: "tsx",
  tsconfig: JSON.stringify({ compilerOptions: { jsx: "react-jsx" } }),
});

const tsTranspiler = new Bun.Transpiler({
  loader: "ts",
});

type TokenKind =
  | "ident"
  | "string"
  | "template_no_sub"
  | "template_head"
  | "template_mid"
  | "template_tail"
  | "number"
  | "punct";

interface JsToken {
  kind: TokenKind;
  value: string;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "new",
  "else",
  "do",
  "yield",
  "await",
]);

function canStartRegex(prev: JsToken | undefined): boolean {
  if (!prev) return true;
  if (prev.kind === "ident") return REGEX_PRECEDING_KEYWORDS.has(prev.value);
  if (prev.kind === "punct") {
    return (
      prev.value !== ")" &&
      prev.value !== "]" &&
      prev.value !== "}" &&
      prev.value !== "++" &&
      prev.value !== "--"
    );
  }
  return false;
}

function unescapeJsString(raw: string): string {
  return raw.replace(
    /\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[nrtbfv'"`\\0])/g,
    (_, seq: string) => {
      if (seq === "n") return "\n";
      if (seq === "r") return "\r";
      if (seq === "t") return "\t";
      if (seq === "b") return "\b";
      if (seq === "f") return "\f";
      if (seq === "v") return "\v";
      if (seq === "0") return "\0";
      if (seq.startsWith("u{")) {
        return String.fromCodePoint(Number.parseInt(seq.slice(2, -1), 16));
      }
      if (seq.startsWith("u") || seq.startsWith("x")) {
        return String.fromCharCode(Number.parseInt(seq.slice(1), 16));
      }
      return seq;
    },
  );
}

/**
 * Lightweight JS tokenizer for Bun.Transpiler output. Handles strings, nested
 * template literals, regex literals, comments, identifiers, numbers, and
 * punctuation so JSX factory calls and object literals can be inspected
 * structurally without external parser dependencies.
 */
function tokenizeJs(source: string): JsToken[] {
  const tokens: JsToken[] = [];
  const templateBraceStack: number[] = [];
  let braceDepth = 0;
  let i = 0;

  const readTemplateChunk = (isStart: boolean): void => {
    let raw = "";
    while (i < source.length) {
      const ch = source[i];
      if (ch === undefined) break;
      if (ch === "\\" && i + 1 < source.length) {
        raw += ch + (source[i + 1] ?? "");
        i += 2;
        continue;
      }
      if (ch === "`") {
        i += 1;
        tokens.push({
          kind: isStart ? "template_no_sub" : "template_tail",
          value: unescapeJsString(raw),
        });
        return;
      }
      if (ch === "$" && source[i + 1] === "{") {
        i += 2;
        tokens.push({
          kind: isStart ? "template_head" : "template_mid",
          value: unescapeJsString(raw),
        });
        templateBraceStack.push(braceDepth);
        braceDepth += 1;
        tokens.push({ kind: "punct", value: "${" });
        return;
      }
      raw += ch;
      i += 1;
    }
    tokens.push({
      kind: isStart ? "template_no_sub" : "template_tail",
      value: unescapeJsString(raw),
    });
  };

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === undefined) break;

    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i += 1;
      continue;
    }

    // Comments
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (
        i < source.length &&
        !(source[i] === "*" && source[i + 1] === "/")
      ) {
        i += 1;
      }
      i += 2;
      continue;
    }

    // Strings
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      let raw = "";
      while (i < source.length && source[i] !== quote) {
        const cur = source[i];
        if (cur === undefined) break;
        if (cur === "\\" && i + 1 < source.length) {
          raw += cur + (source[i + 1] ?? "");
          i += 2;
          continue;
        }
        raw += cur;
        i += 1;
      }
      i += 1;
      tokens.push({ kind: "string", value: unescapeJsString(raw) });
      continue;
    }

    // Template literals
    if (ch === "`") {
      i += 1;
      readTemplateChunk(true);
      continue;
    }

    // Regex literal
    if (ch === "/" && canStartRegex(tokens[tokens.length - 1])) {
      i += 1;
      let inClass = false;
      while (i < source.length) {
        const rch = source[i];
        if (rch === undefined) break;
        if (rch === "\\" && i + 1 < source.length) {
          i += 2;
          continue;
        }
        if (rch === "[") inClass = true;
        else if (rch === "]") inClass = false;
        else if (rch === "/" && !inClass) {
          i += 1;
          while (i < source.length) {
            const flag = source[i];
            if (flag === undefined || !/[a-z]/i.test(flag)) break;
            i += 1;
          }
          break;
        } else if (rch === "\n") {
          break;
        }
        i += 1;
      }
      tokens.push({ kind: "ident", value: "__REGEX__" });
      continue;
    }

    // Numbers
    if (
      (ch >= "0" && ch <= "9") ||
      (ch === "." && next !== undefined && next >= "0" && next <= "9")
    ) {
      const start = i;
      i += 1;
      while (i < source.length) {
        const cur = source[i];
        if (cur === undefined || !/[0-9a-fA-FxXoObBn._eE]/.test(cur)) break;
        if (
          (cur === "e" || cur === "E") &&
          (source[i + 1] === "+" || source[i + 1] === "-")
        ) {
          i += 2;
          continue;
        }
        i += 1;
      }
      tokens.push({ kind: "number", value: source.slice(start, i) });
      continue;
    }

    // Identifiers
    if (/[a-zA-Z_$]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < source.length) {
        const cur = source[i];
        if (cur === undefined || !/[a-zA-Z0-9_$]/.test(cur)) break;
        i += 1;
      }
      tokens.push({ kind: "ident", value: source.slice(start, i) });
      continue;
    }

    // Braces (including template interpolation closing)
    if (ch === "{") {
      braceDepth += 1;
      tokens.push({ kind: "punct", value: "{" });
      i += 1;
      continue;
    }
    if (ch === "}") {
      braceDepth -= 1;
      const top = templateBraceStack[templateBraceStack.length - 1];
      if (top !== undefined && braceDepth === top) {
        templateBraceStack.pop();
        tokens.push({ kind: "punct", value: "}" });
        i += 1;
        readTemplateChunk(false);
        continue;
      }
      tokens.push({ kind: "punct", value: "}" });
      i += 1;
      continue;
    }

    // Multi-char operators
    const three = source.slice(i, i + 3);
    if (three === "..." || three === "===" || three === "!==") {
      tokens.push({ kind: "punct", value: three });
      i += 3;
      continue;
    }
    const two = source.slice(i, i + 2);
    if (
      two === "=>" ||
      two === "&&" ||
      two === "||" ||
      two === "??" ||
      two === "==" ||
      two === "!=" ||
      two === "<=" ||
      two === ">=" ||
      two === "++" ||
      two === "--" ||
      two === "?."
    ) {
      tokens.push({ kind: "punct", value: two });
      i += 2;
      continue;
    }

    tokens.push({ kind: "punct", value: ch });
    i += 1;
  }

  return tokens;
}

function findMatchingClose(
  tokens: readonly JsToken[],
  openIndex: number,
  openPunct: string,
  closePunct: string,
): number {
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok || tok.kind !== "punct") continue;
    if (tok.value === openPunct || (openPunct === "{" && tok.value === "${")) {
      depth += 1;
    } else if (tok.value === closePunct) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return tokens.length - 1;
}

/** Split a balanced slice of tokens at top-level commas. */
function splitTopLevelCommas(
  tokens: readonly JsToken[],
  start: number,
  end: number,
): Array<[number, number]> {
  const parts: Array<[number, number]> = [];
  let depth = 0;
  let segStart = start;
  for (let i = start; i < end; i += 1) {
    const tok = tokens[i];
    if (!tok) continue;
    if (tok.kind === "punct") {
      if (
        tok.value === "(" ||
        tok.value === "{" ||
        tok.value === "[" ||
        tok.value === "${"
      ) {
        depth += 1;
      } else if (tok.value === ")" || tok.value === "}" || tok.value === "]") {
        depth = Math.max(0, depth - 1);
      } else if (tok.value === "," && depth === 0) {
        if (i > segStart) parts.push([segStart, i]);
        segStart = i + 1;
      }
    }
  }
  if (end > segStart) parts.push([segStart, end]);
  return parts;
}

interface ObjectPropertySlice {
  key: string;
  valStart: number;
  valEnd: number;
}

function parseObjectProperties(
  tokens: readonly JsToken[],
  braceOpen: number,
  braceClose: number,
): ObjectPropertySlice[] {
  const props: ObjectPropertySlice[] = [];
  const entries = splitTopLevelCommas(tokens, braceOpen + 1, braceClose);
  for (const [entryStart, entryEnd] of entries) {
    const first = tokens[entryStart];
    if (!first) continue;
    if (first.kind === "punct" && first.value === "...") continue;
    let key: string | null = null;
    let colonIdx = -1;
    if (first.kind === "ident" || first.kind === "string") {
      key = first.value;
      const second = tokens[entryStart + 1];
      if (second?.kind === "punct" && second.value === ":") {
        colonIdx = entryStart + 1;
      } else if (entryStart + 1 === entryEnd && first.kind === "ident") {
        props.push({ key, valStart: entryStart, valEnd: entryEnd });
        continue;
      }
    }
    if (key !== null && colonIdx >= 0 && colonIdx + 1 < entryEnd) {
      props.push({ key, valStart: colonIdx + 1, valEnd: entryEnd });
    }
  }
  return props;
}

function isJsxFactoryIdent(name: string): boolean {
  return /^(?:jsxs?|jsxDEV)_[a-z0-9]+$/.test(name);
}

function isFragmentIdent(name: string): boolean {
  return /^Fragment_[a-z0-9]+$/.test(name) || name === "Fragment";
}

function trailingIdent(componentTag: string): string {
  const dot = componentTag.lastIndexOf(".");
  return dot >= 0 ? componentTag.slice(dot + 1) : componentTag;
}

function stripParens(
  tokens: readonly JsToken[],
  start: number,
  end: number,
): [number, number] {
  let s = start;
  let e = end;
  while (
    s < e &&
    tokens[s]?.kind === "punct" &&
    tokens[s]?.value === "(" &&
    findMatchingClose(tokens, s, "(", ")") === e - 1
  ) {
    s += 1;
    e -= 1;
  }
  return [s, e];
}

function isStaticLiteralExpr(
  tokens: readonly JsToken[],
  start: number,
  end: number,
): boolean {
  const [s, e] = stripParens(tokens, start, end);
  if (s >= e) return false;
  const first = tokens[s];
  if (!first) return false;
  if (e - s === 1) {
    return (
      first.kind === "string" ||
      first.kind === "template_no_sub" ||
      first.kind === "number" ||
      (first.kind === "ident" &&
        (first.value === "true" ||
          first.value === "false" ||
          first.value === "null" ||
          first.value === "undefined"))
    );
  }
  if (
    e - s === 2 &&
    first.kind === "punct" &&
    (first.value === "-" || first.value === "+") &&
    tokens[s + 1]?.kind === "number"
  ) {
    return true;
  }
  return false;
}

function extractStaticString(
  tokens: readonly JsToken[],
  start: number,
  end: number,
): { value: string; tokenIndex: number } | null {
  const [s, e] = stripParens(tokens, start, end);
  if (e - s === 1) {
    const tok = tokens[s];
    if (tok && (tok.kind === "string" || tok.kind === "template_no_sub")) {
      return { value: tok.value, tokenIndex: s };
    }
  }
  return null;
}

/**
 * Split conditional (`a ? b : c`) or logical (`a && b`, `a || b`, `a ?? b`)
 * expressions into leaf value expression slices so checks inspect both branches
 * of `{cond ? "Unavailable" : value}` and `{cond ? { color: "#fff" } : {}}`.
 */
function collectBranchExprs(
  tokens: readonly JsToken[],
  start: number,
  end: number,
): Array<[number, number]> {
  const [s, e] = stripParens(tokens, start, end);
  if (s >= e) return [];

  // Check for top-level ternary `? ... : ...`
  let depth = 0;
  let qIndex = -1;
  let colonIndex = -1;
  let ternaryDepth = 0;
  for (let i = s; i < e; i += 1) {
    const tok = tokens[i];
    if (!tok || tok.kind !== "punct") continue;
    if (
      tok.value === "(" ||
      tok.value === "{" ||
      tok.value === "[" ||
      tok.value === "${"
    ) {
      depth += 1;
    } else if (tok.value === ")" || tok.value === "}" || tok.value === "]") {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0) {
      if (tok.value === "?") {
        if (qIndex < 0) qIndex = i;
        ternaryDepth += 1;
      } else if (tok.value === ":" && qIndex >= 0) {
        ternaryDepth -= 1;
        if (ternaryDepth === 0) {
          colonIndex = i;
          break;
        }
      }
    }
  }
  if (qIndex >= 0 && colonIndex > qIndex) {
    return [
      ...collectBranchExprs(tokens, qIndex + 1, colonIndex),
      ...collectBranchExprs(tokens, colonIndex + 1, e),
    ];
  }

  // Check for top-level logical operators `&&`, `||`, `??`
  depth = 0;
  for (let i = s; i < e; i += 1) {
    const tok = tokens[i];
    if (!tok || tok.kind !== "punct") continue;
    if (
      tok.value === "(" ||
      tok.value === "{" ||
      tok.value === "[" ||
      tok.value === "${"
    ) {
      depth += 1;
    } else if (tok.value === ")" || tok.value === "}" || tok.value === "]") {
      depth = Math.max(0, depth - 1);
    } else if (
      depth === 0 &&
      (tok.value === "&&" || tok.value === "||" || tok.value === "??")
    ) {
      if (tok.value === "&&") {
        return collectBranchExprs(tokens, i + 1, e);
      }
      return [
        ...collectBranchExprs(tokens, s, i),
        ...collectBranchExprs(tokens, i + 1, e),
      ];
    }
  }

  return [[s, e]];
}

function isBarePlaceholderText(value: string): boolean {
  const normalized = value
    .trim()
    .replace(/[.…]+$/, "")
    .toLowerCase();
  return BARE_PLACEHOLDER_VALUES.has(normalized);
}

function isHardcodedColorValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed.includes("var(--")) return false;
  if (ALLOWED_COLOR_KEYWORDS.has(trimmed.toLowerCase())) return false;
  if (INLINE_HEX_COLOR_RE.test(trimmed) || COLOR_FN_RE.test(trimmed)) {
    return true;
  }
  return /^(?:white|black|red|blue|green|yellow|orange|purple|pink|gray|grey|cyan|magenta|navy|teal|maroon|olive|lime|aqua|fuchsia|silver)$/i.test(
    trimmed,
  );
}

function isSharedUiFile(relPath: string): boolean {
  return relPath.startsWith("apps/web/ui/");
}

function isSharedEmptyComponentFile(relPath: string): boolean {
  return isSharedUiFile(relPath) && /(?:empty|unavailable)/i.test(relPath);
}

function toPosixPath(value: string): string {
  return value.replaceAll("\\", "/");
}

function resolveLocalTsxImport(
  repoRoot: string,
  importerRelPath: string,
  specifier: string,
  trackedSet: ReadonlySet<string>,
): string | null {
  if (!specifier.startsWith(".")) return null;
  const clean = specifier.split(/[?#]/, 1)[0] ?? "";
  const baseAbs = resolve(repoRoot, dirname(importerRelPath), clean);
  for (const candidate of [
    baseAbs,
    `${baseAbs}.tsx`,
    resolve(baseAbs, "index.tsx"),
  ]) {
    const rel = toPosixPath(relative(repoRoot, candidate));
    if (trackedSet.has(rel)) return rel;
  }
  return null;
}

/**
 * Identify routed dashboard pages under `apps/web/`:
 * - any non-test `.tsx` file under `apps/web/pages/`
 * - any non-test `apps/web/**\/*-page.tsx` file
 * - any `.tsx` module lazy-loaded in `apps/web/main.tsx` or `apps/web/route*.tsx`
 * - existing legacy routed page modules from `apps/web/main.tsx` while they exist
 */
export function discoverRoutedPageFiles(
  repoRoot: string,
  trackedFiles: readonly string[],
): string[] {
  const normalized = trackedFiles.map(toPosixPath);
  const trackedSet = new Set(normalized);
  const routed = new Set<string>();

  for (const file of normalized) {
    if (!file.startsWith("apps/web/") || !file.endsWith(".tsx")) continue;
    if (/\.(?:test|spec)\.tsx$/.test(file)) continue;
    if (isSharedUiFile(file)) continue;

    if (file.startsWith("apps/web/pages/") || file.endsWith("-page.tsx")) {
      routed.add(file);
    }
    if (LEGACY_ROUTED_PAGE_FILES.has(file)) {
      routed.add(file);
    }
  }

  const routeEntryFiles = normalized.filter(
    (file) =>
      file === "apps/web/main.tsx" || /^apps\/web\/router?s?\.tsx?$/.test(file),
  );
  const lazyImportRe =
    /\blazy\(\s*\(\)\s*=>\s*import\(\s*["'](\.[^"']+)["']\s*\)/g;
  for (const entry of routeEntryFiles) {
    const full = resolve(repoRoot, entry);
    if (!existsSync(full)) continue;
    const src = readFileSync(full, "utf8");
    for (const match of src.matchAll(lazyImportRe)) {
      const spec = match[1];
      if (!spec) continue;
      const target = resolveLocalTsxImport(repoRoot, entry, spec, trackedSet);
      if (target && !isSharedUiFile(target)) {
        routed.add(target);
      }
    }
  }

  return [...routed].toSorted((a, b) => a.localeCompare(b));
}

function inspectStyleValue(
  file: string,
  tokens: readonly JsToken[],
  valStart: number,
  valEnd: number,
  violations: WebRuleViolation[],
  handledColorTokens: Set<number>,
  handledFontSizeTokens: Set<number>,
): void {
  const branches = collectBranchExprs(tokens, valStart, valEnd);
  for (const [bStart, bEnd] of branches) {
    const [s, e] = stripParens(tokens, bStart, bEnd);
    if (s >= e) continue;
    if (tokens[s]?.kind !== "punct" || tokens[s]?.value !== "{") continue;
    const close = findMatchingClose(tokens, s, "{", "}");
    if (close !== e - 1) continue;

    const styleProps = parseObjectProperties(tokens, s, close);
    for (const prop of styleProps) {
      if (isStaticLiteralExpr(tokens, prop.valStart, prop.valEnd)) {
        violations.push({
          file,
          rule: "inline-style",
          detail: `Static inline style property "${prop.key}"`,
        });
      }

      const propBranches = collectBranchExprs(
        tokens,
        prop.valStart,
        prop.valEnd,
      );
      for (const [ps, pe] of propBranches) {
        const [bs, be] = stripParens(tokens, ps, pe);
        const staticStr = extractStaticString(tokens, bs, be);
        if (prop.key === "fontSize") {
          const isStaticNum = be - bs === 1 && tokens[bs]?.kind === "number";
          if (
            isStaticNum ||
            (staticStr !== null &&
              !staticStr.value.includes("var(--") &&
              !ALLOWED_COLOR_KEYWORDS.has(staticStr.value.trim().toLowerCase()))
          ) {
            violations.push({
              file,
              rule: "hardcoded-font-size",
              detail: "Hard-coded inline fontSize value",
            });
            handledFontSizeTokens.add(
              staticStr !== null ? staticStr.tokenIndex : bs,
            );
          }
        } else if (staticStr !== null) {
          if (
            COLOR_STYLE_PROPS.has(prop.key)
              ? isHardcodedColorValue(staticStr.value)
              : INLINE_HEX_COLOR_RE.test(staticStr.value) ||
                COLOR_FN_RE.test(staticStr.value)
          ) {
            violations.push({
              file,
              rule: "hardcoded-color",
              detail: `Hard-coded inline style color on "${prop.key}": "${staticStr.value}"`,
            });
            handledColorTokens.add(staticStr.tokenIndex);
          }
        }
      }
    }
  }
}

function inspectClassNameValue(
  file: string,
  tokens: readonly JsToken[],
  valStart: number,
  valEnd: number,
  violations: WebRuleViolation[],
): void {
  for (let i = valStart; i < valEnd; i += 1) {
    const tok = tokens[i];
    if (!tok) continue;
    if (
      tok.kind !== "string" &&
      tok.kind !== "template_no_sub" &&
      tok.kind !== "template_head" &&
      tok.kind !== "template_mid" &&
      tok.kind !== "template_tail"
    ) {
      continue;
    }
    const colorMatch = tok.value.match(TW_ARBITRARY_COLOR_RE);
    if (colorMatch) {
      violations.push({
        file,
        rule: "hardcoded-color",
        detail: `Hard-coded Tailwind arbitrary color "${colorMatch[0]}"`,
      });
    }
    const fontMatch = tok.value.match(TW_ARBITRARY_FONT_SIZE_RE);
    if (fontMatch) {
      violations.push({
        file,
        rule: "hardcoded-font-size",
        detail: `Hard-coded Tailwind arbitrary font-size "${fontMatch[0]}"`,
      });
    }
  }
}

function inspectChildExpr(
  file: string,
  tagLabel: string,
  isContainer: boolean,
  isEmptyComponent: boolean,
  allowRawText: boolean,
  tokens: readonly JsToken[],
  start: number,
  end: number,
  violations: WebRuleViolation[],
  handledPlaceholderTokens: Set<number>,
): void {
  const [s, e] = stripParens(tokens, start, end);
  if (s >= e) return;

  if (tokens[s]?.kind === "punct" && tokens[s]?.value === "[") {
    const close = findMatchingClose(tokens, s, "[", "]");
    if (close === e - 1) {
      for (const [itemStart, itemEnd] of splitTopLevelCommas(
        tokens,
        s + 1,
        close,
      )) {
        inspectChildExpr(
          file,
          tagLabel,
          isContainer,
          isEmptyComponent,
          allowRawText,
          tokens,
          itemStart,
          itemEnd,
          violations,
          handledPlaceholderTokens,
        );
      }
      return;
    }
  }

  for (const [bStart, bEnd] of collectBranchExprs(tokens, s, e)) {
    const staticStr = extractStaticString(tokens, bStart, bEnd);
    if (staticStr !== null) {
      const trimmed = staticStr.value.trim();
      if (trimmed.length > 0) {
        if (isContainer && !allowRawText) {
          violations.push({
            file,
            rule: "raw-text-child",
            detail: `Raw text child "${trimmed.slice(0, 40)}" inside <${tagLabel}>`,
          });
        }
        if (isBarePlaceholderText(trimmed)) {
          handledPlaceholderTokens.add(staticStr.tokenIndex);
          if (!isEmptyComponent) {
            violations.push({
              file,
              rule: "bare-placeholder",
              detail: `Bare placeholder "${trimmed}" outside shared empty/unavailable component`,
            });
          }
        }
      }
    }
  }
}

interface JsxCall {
  /** Intrinsic tag name (`"div"`) or component expression (`"CardHeader"`). */
  tag: string;
  intrinsic: boolean;
  props: ObjectPropertySlice[];
}

/** Parse `jsx_*(tag, { ...props })` when the slice is exactly one JSX factory call. */
function parseJsxCall(
  tokens: readonly JsToken[],
  start: number,
  end: number,
): JsxCall | null {
  const [s, e] = stripParens(tokens, start, end);
  const head = tokens[s];
  if (!head || head.kind !== "ident" || !isJsxFactoryIdent(head.value)) {
    return null;
  }
  if (tokens[s + 1]?.kind !== "punct" || tokens[s + 1]?.value !== "(") {
    return null;
  }
  const close = findMatchingClose(tokens, s + 1, "(", ")");
  if (close !== e - 1) return null;
  const args = splitTopLevelCommas(tokens, s + 2, close);
  const [tagStart, tagEnd] = args[0] ?? [0, 0];
  const tagFirst = tokens[tagStart];
  if (!tagFirst) return null;
  const intrinsic = tagEnd - tagStart === 1 && tagFirst.kind === "string";
  const tag = intrinsic
    ? tagFirst.value
    : tokens
        .slice(tagStart, tagEnd)
        .map((t) => t.value)
        .join("");
  let props: ObjectPropertySlice[] = [];
  const propsSlice = args[1];
  if (propsSlice) {
    const [ps, pe] = stripParens(tokens, propsSlice[0], propsSlice[1]);
    if (tokens[ps]?.kind === "punct" && tokens[ps]?.value === "{") {
      const propsClose = findMatchingClose(tokens, ps, "{", "}");
      if (propsClose === pe - 1) {
        props = parseObjectProperties(tokens, ps, propsClose);
      }
    }
  }
  return { tag, intrinsic, props };
}

/**
 * Direct JSX children of a `children` prop value, looking through arrays,
 * conditionals and fragments. Non-JSX expressions (variables, `.map()`) are
 * skipped because their element type is unknown.
 */
function directJsxChildren(
  tokens: readonly JsToken[],
  start: number,
  end: number,
): JsxCall[] {
  const [s, e] = stripParens(tokens, start, end);
  if (s >= e) return [];
  const items: Array<[number, number]> =
    tokens[s]?.kind === "punct" &&
    tokens[s]?.value === "[" &&
    findMatchingClose(tokens, s, "[", "]") === e - 1
      ? splitTopLevelCommas(tokens, s + 1, e - 1)
      : [[s, e]];
  const children: JsxCall[] = [];
  for (const [itemStart, itemEnd] of items) {
    for (const [bs, be] of collectBranchExprs(tokens, itemStart, itemEnd)) {
      const call = parseJsxCall(tokens, bs, be);
      if (!call) continue;
      if (!call.intrinsic && isFragmentIdent(call.tag)) {
        const nested = call.props.find((p) => p.key === "children");
        if (nested) {
          children.push(
            ...directJsxChildren(tokens, nested.valStart, nested.valEnd),
          );
        }
        continue;
      }
      children.push(call);
    }
  }
  return children;
}

/** Static strings in a slice, including both branches of conditionals. */
function staticStringsIn(
  tokens: readonly JsToken[],
  start: number,
  end: number,
): string[] {
  const values: string[] = [];
  for (let i = start; i < end; i += 1) {
    const tok = tokens[i];
    if (tok && (tok.kind === "string" || tok.kind === "template_no_sub")) {
      values.push(tok.value);
    }
  }
  return values;
}

/** `const name = "literal"` bindings, so `className={panel}` resolves to its classes. */
function collectStringConstants(
  tokens: readonly JsToken[],
): Map<string, string> {
  const constants = new Map<string, string>();
  for (let i = 0; i + 3 < tokens.length; i += 1) {
    const name = tokens[i + 1];
    const value = tokens[i + 3];
    if (
      tokens[i]?.kind === "ident" &&
      tokens[i]?.value === "const" &&
      name?.kind === "ident" &&
      tokens[i + 2]?.value === "=" &&
      (value?.kind === "string" || value?.kind === "template_no_sub") &&
      (tokens[i + 4] === undefined ||
        tokens[i + 4]?.value === ";" ||
        tokens[i + 4]?.value === ",")
    ) {
      constants.set(name.value, value.value);
    }
  }
  return constants;
}

/**
 * Utility classes from a `className` value that apply in the resting state:
 * static strings and local string constants, without variant-prefixed classes
 * such as `hover:bg-…` or `data-[active=true]:bg-…`.
 */
function restingClasses(
  tokens: readonly JsToken[],
  start: number,
  end: number,
  constants: ReadonlyMap<string, string>,
): string[] {
  const parts: string[] = [];
  for (let i = start; i < end; i += 1) {
    const tok = tokens[i];
    if (!tok) continue;
    if (tok.kind === "ident") {
      const prev = tokens[i - 1];
      const value = constants.get(tok.value);
      if (value !== undefined && prev?.value !== "." && prev?.value !== "?.") {
        parts.push(value);
      }
    } else if (tok.kind !== "number" && tok.kind !== "punct") {
      parts.push(tok.value);
    }
  }
  return parts
    .join(" ")
    .split(/\s+/)
    .map((cls) => cls.replace(/^!/, ""))
    .filter((cls) => {
      if (!cls) return false;
      let depth = 0;
      for (const ch of cls) {
        if (ch === "[" || ch === "(") depth += 1;
        else if (ch === "]" || ch === ")") depth -= 1;
        else if (ch === ":" && depth === 0) return false;
      }
      return true;
    });
}

function isNeedsAttentionLabel(value: string): boolean {
  return value.trim().toLowerCase() === "needs attention";
}

function surfaceTokenOf(classes: readonly string[]): {
  cls: string;
  token: string;
} | null {
  for (const cls of classes) {
    const match = cls.match(SURFACE_BG_RE);
    const token = match?.[1] ?? match?.[2];
    if (token) return { cls, token };
  }
  return null;
}

interface SharedUiImports {
  headerLocalNames: Set<string>;
  emptyLocalNames: Set<string>;
  sectionLocalNames: Set<string>;
  uiNamespaces: Set<string>;
}

/**
 * Resolve static imports in `file` that point under `apps/web/ui/` so shared
 * page-header and empty-state exemptions only match genuine shared UI
 * components and cannot be bypassed by page-local helper functions with the
 * same name.
 */
function collectSharedUiImports(
  repoRoot: string,
  file: string,
  source: string,
): SharedUiImports {
  const headerLocalNames = new Set<string>();
  const emptyLocalNames = new Set<string>();
  const sectionLocalNames = new Set<string>();
  const uiNamespaces = new Set<string>();

  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\r\n]*/g, "");

  const importRe =
    /(?:^|\n)[ \t]*import[ \t]+(?!type\b)([^;"']{1,800}?)[ \t]+from[ \t]+["'](\.[^"'\r\n]+)["']/g;

  for (const match of stripped.matchAll(importRe)) {
    const clause = (match[1] ?? "").trim();
    const specifier = (match[2] ?? "").split(/[?#]/, 1)[0] ?? "";
    if (!clause || !specifier.startsWith(".")) continue;

    const targetAbs = resolve(repoRoot, dirname(file), specifier);
    const targetRel = toPosixPath(relative(repoRoot, targetAbs));
    if (!isSharedUiFile(targetRel)) continue;

    const isHeaderModule = /(?:page-header|page-template|page-shell)/i.test(
      targetRel,
    );
    const isEmptyModule = /(?:empty|unavailable)/i.test(targetRel);

    const nsMatch = clause.match(/^\*\s+as\s+([a-zA-Z_$][a-zA-Z0-9_$]*)$/);
    if (nsMatch?.[1]) {
      uiNamespaces.add(nsMatch[1]);
      continue;
    }

    const defaultMatch = clause.match(/^([a-zA-Z_$][a-zA-Z0-9_$]*)\b/);
    if (defaultMatch?.[1]) {
      const local = defaultMatch[1];
      if (SHARED_HEADER_COMPONENTS.has(local) || isHeaderModule) {
        headerLocalNames.add(local);
      }
      if (SHARED_EMPTY_COMPONENTS.has(local) || isEmptyModule) {
        emptyLocalNames.add(local);
      }
    }

    const namedMatch = clause.match(/\{([\s\S]*)\}/);
    if (namedMatch?.[1]) {
      for (const rawSpec of namedMatch[1].split(",")) {
        const spec = rawSpec.trim();
        if (!spec || spec.startsWith("type ")) continue;
        const parts = spec.split(/\s+as\s+/);
        const imported = (parts[0] ?? "").trim();
        const local = (parts[1] ?? imported).trim();
        if (!imported || !local) continue;
        if (SHARED_HEADER_COMPONENTS.has(imported)) {
          headerLocalNames.add(local);
        }
        if (SETTINGS_SECTIONS.has(imported)) sectionLocalNames.add(local);
        if (SHARED_EMPTY_COMPONENTS.has(imported)) {
          emptyLocalNames.add(local);
        }
      }
    }
  }

  return { headerLocalNames, emptyLocalNames, sectionLocalNames, uiNamespaces };
}

function matchesSharedUiComponent(
  componentTag: string | null,
  localNames: ReadonlySet<string>,
  uiNamespaces: ReadonlySet<string>,
  allowedLeafNames: ReadonlySet<string>,
): boolean {
  if (componentTag === null) return false;
  if (localNames.has(componentTag)) return true;
  const dot = componentTag.indexOf(".");
  if (dot > 0) {
    const ns = componentTag.slice(0, dot);
    const leaf = componentTag.slice(dot + 1);
    return uiNamespaces.has(ns) && allowedLeafNames.has(leaf);
  }
  return false;
}

function analyzeTsOrTsxFile(
  repoRoot: string,
  file: string,
  source: string,
  isRoutedPage: boolean,
): WebRuleViolation[] {
  const violations: WebRuleViolation[] = [];
  const isTsx = file.endsWith(".tsx");
  const isUiFile = isSharedUiFile(file);
  const isIconsFile = file === "apps/web/icons.tsx";
  const isEmptyFile = isSharedEmptyComponentFile(file);
  const sharedUiImports = isTsx
    ? collectSharedUiImports(repoRoot, file, source)
    : {
        headerLocalNames: new Set<string>(),
        emptyLocalNames: new Set<string>(),
        sectionLocalNames: new Set<string>(),
        uiNamespaces: new Set<string>(),
      };

  const transpiled = isTsx
    ? tsxTranspiler.transformSync(source)
    : tsTranspiler.transformSync(source);
  const tokens = tokenizeJs(transpiled);
  const isPageTsx = isTsx && !isUiFile && !isIconsFile;
  const isGlobalChrome = file === GLOBAL_CHROME_FILE;
  const stringConstants = isPageTsx
    ? collectStringConstants(tokens)
    : new Map<string, string>();

  if (isPageTsx) {
    for (const { path } of tsxTranspiler.scanImports(source)) {
      if (PAGE_DISCLOSURE_PACKAGES.has(path)) {
        violations.push({
          file,
          rule: "raw-disclosure",
          detail: `Page-local disclosure built on ${path}; use Disclosure or TechnicalDetails from apps/web/ui/`,
        });
      } else if (path === PAGE_SWITCH_PACKAGE) {
        violations.push({
          file,
          rule: "page-switch",
          detail: `Page-local switch built on ${path}; use Switch or LabeledSwitch from apps/web/ui/switch.tsx`,
        });
      }
    }
  }

  const handledColorTokens = new Set<number>();
  const handledFontSizeTokens = new Set<number>();
  const handledPlaceholderTokens = new Set<number>();
  let rendersSharedHeader = false;
  const parents: LayoutParent[] = [];
  const forms: LayoutParent[] = [];
  const settingsFile = /settings[./-]/i.test(file);
  let detachedEnd = -1;
  let settingsEnd = -1;

  // Pass 1: Walk every JSX factory call `jsx_*(tag, props)` / `jsxs_*(tag, props)`.
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (
      isPageTsx &&
      i > settingsEnd &&
      tok?.kind === "ident" &&
      (tok.value === "function" || tok.value === "const")
    ) {
      settingsEnd = settingsBodyEnd(tokens, i, settingsFile);
    } else if (
      i < settingsEnd &&
      i > detachedEnd &&
      tok?.kind === "ident" &&
      tok.value === "const" &&
      tokens[i + 2]?.value === "="
    ) {
      // JSX saved in a local variable or field factory has no lexical section.
      // Its enclosing section can only be checked on the rendered page.
      detachedEnd = expressionEnd(tokens, i + 3);
    }
    if (!tok || tok.kind !== "ident" || !isJsxFactoryIdent(tok.value)) {
      continue;
    }
    const parenOpen = i + 1;
    if (
      tokens[parenOpen]?.kind !== "punct" ||
      tokens[parenOpen]?.value !== "("
    ) {
      continue;
    }
    const parenClose = findMatchingClose(tokens, parenOpen, "(", ")");
    const args = splitTopLevelCommas(tokens, parenOpen + 1, parenClose);
    const tagSlice = args[0];
    if (!tagSlice) continue;
    const [tagStart, tagEnd] = tagSlice;
    const tagFirst = tokens[tagStart];
    if (!tagFirst) continue;

    let intrinsicTag: string | null = null;
    let componentTag: string | null = null;
    if (tagEnd - tagStart === 1 && tagFirst.kind === "string") {
      intrinsicTag = tagFirst.value;
    } else if (tagFirst.kind === "ident") {
      componentTag = tokens
        .slice(tagStart, tagEnd)
        .map((t) => t.value)
        .join("");
    }

    const componentLeaf =
      componentTag !== null ? trailingIdent(componentTag) : null;
    if (
      matchesSharedUiComponent(
        componentTag,
        sharedUiImports.headerLocalNames,
        sharedUiImports.uiNamespaces,
        SHARED_HEADER_COMPONENTS,
      )
    ) {
      rendersSharedHeader = true;
    }

    if (isTsx && !isUiFile && !isIconsFile && intrinsicTag === "p") {
      violations.push({
        file,
        rule: "raw-paragraph",
        detail:
          "Raw <p> element in page component outside shared UI components",
      });
    }

    if (
      isTsx &&
      !isUiFile &&
      intrinsicTag !== null &&
      RAW_CONTROL_TAGS.has(intrinsicTag)
    ) {
      violations.push({
        file,
        rule: `raw-control:${intrinsicTag}`,
        detail: `Raw <${intrinsicTag}> element outside apps/web/ui/`,
      });
    }

    if (
      isTsx &&
      !isUiFile &&
      (intrinsicTag === "details" || intrinsicTag === "summary")
    ) {
      violations.push({
        file,
        rule: "raw-disclosure",
        detail: `Raw <${intrinsicTag}> outside apps/web/ui/; use Disclosure, TechnicalDetails, DetailsSheet or DropdownMenu`,
      });
    }

    const propsSlice = args[1];
    if (!propsSlice) continue;
    const [propsStart, propsEnd] = stripParens(
      tokens,
      propsSlice[0],
      propsSlice[1],
    );
    if (
      tokens[propsStart]?.kind !== "punct" ||
      tokens[propsStart]?.value !== "{"
    ) {
      continue;
    }
    const propsClose = findMatchingClose(tokens, propsStart, "{", "}");
    if (propsClose !== propsEnd - 1) continue;

    const props = parseObjectProperties(tokens, propsStart, propsClose);
    const isContainer =
      (intrinsicTag !== null && PAGE_BODY_CONTAINERS.has(intrinsicTag)) ||
      (componentTag !== null &&
        ((componentLeaf !== null && PAGE_BODY_CONTAINERS.has(componentLeaf)) ||
          isFragmentIdent(componentTag)));
    const isEmptyComponent =
      isEmptyFile ||
      matchesSharedUiComponent(
        componentTag,
        sharedUiImports.emptyLocalNames,
        sharedUiImports.uiNamespaces,
        SHARED_EMPTY_COMPONENTS,
      );
    const tagLabel = intrinsicTag ?? componentTag ?? "Fragment";

    if (isPageTsx) {
      const propOf = (key: string) => props.find((prop) => prop.key === key);
      const staticPropValue = (key: string): string | null => {
        const prop = propOf(key);
        return prop
          ? (extractStaticString(tokens, prop.valStart, prop.valEnd)?.value ??
              null)
          : null;
      };
      const classNameProp = propOf("className");
      const classes = classNameProp
        ? restingClasses(
            tokens,
            classNameProp.valStart,
            classNameProp.valEnd,
            stringConstants,
          )
        : [];

      // Factory calls are nested in source order. Keep their closing offsets so
      // conditional children, list items and fragments retain their actual parent.
      while (parents.length && (parents.at(-1)?.end ?? -1) < i) parents.pop();
      const parent = parents.at(-1);
      const tag = componentLeaf ?? tagLabel;
      const type = staticPropValue("type");
      const button = BUTTON_COMPONENTS.has(tag) || tag === "button";
      const submit = type === "submit" && button;
      if (
        i < settingsEnd &&
        i > detachedEnd &&
        (SETTINGS_CONTROLS.has(tag) || submit) &&
        type !== "hidden" &&
        !parents.some((p) => p.sectionProps || p.tag === "FormField")
      ) {
        violations.push({
          file,
          rule: "settings-section",
          detail: `<${tag}> outside a shared Card or FormSection`,
        });
      }
      if (
        (tag === "FieldHelp" || tag === "InfoTip") &&
        parent &&
        !parent.row &&
        (parent.stacked ||
          [
            "div",
            "fieldset",
            "form",
            "section",
            "FormField",
            "FormSection",
            "CardContent",
          ].includes(parent.tag))
      ) {
        violations.push({
          file,
          rule: "field-help-inline",
          detail: `<${tag}> in <${parent.tag}> needs an inline row with its label`,
        });
      }
      if (parent && button) {
        const form = parents.findLast((p) => p.tag === "form");
        const children = propOf("children");
        if (form?.actions) {
          const row =
            parents.findLast((p) => p.row && p.end <= form.end) ?? parent;
          // A FormSection puts its header, body and footer in different
          // containers even when the buttons have the same JSX parent.
          const region = parents
            .findLast((p) => p.sectionProps && p.end < form.end)
            ?.sectionProps?.find(
              ({ valStart, valEnd }) => valStart <= i && i < valEnd,
            );
          const action = { row, region };
          if (submit) form.actions.submit = action;
          else if (
            type === "reset" ||
            (children &&
              staticStringsIn(tokens, children.valStart, children.valEnd).some(
                (text) => /^(?:reload|cancel|reset)\b/i.test(text.trim()),
              ))
          )
            form.actions.secondary.push(action);
        }
      }
      if (!isFragmentIdent(tag)) {
        const stacked = classes.some(
          (cls) =>
            cls === "grid" || cls.startsWith("flex-col") || cls === "block",
        );
        const node: LayoutParent = {
          tag,
          end: parenClose,
          stacked,
          row:
            !stacked &&
            classes.some((cls) => cls === "flex" || cls === "inline-flex"),
          sectionProps: matchesSharedUiComponent(
            componentTag,
            sharedUiImports.sectionLocalNames,
            sharedUiImports.uiNamespaces,
            SETTINGS_SECTIONS,
          )
            ? props
            : undefined,
        };
        parents.push(node);
        if (tag === "form") {
          node.actions = { secondary: [] };
          forms.push(node);
        }
      }

      if (intrinsicTag !== null) {
        // Popovers, sticky bars and floating labels need an opaque fill, not an elevation.
        const positioned = classes.some((cls) =>
          OVERLAY_POSITION_CLASSES.has(cls),
        );
        const surface = positioned ? null : surfaceTokenOf(classes);
        if (
          surface &&
          SURFACE_CONTAINER_TAGS.has(intrinsicTag) &&
          classes.some((cls) => FULL_BORDER_RE.test(cls)) &&
          classes.some((cls) => PANEL_RADIUS_RE.test(cls))
        ) {
          violations.push({
            file,
            rule: "ad-hoc-surface",
            detail: `Ad-hoc <${intrinsicTag}> surface (border, radius and ${surface.cls}); use Card for a section, StatCard for a KPI or Panel for a nested panel from apps/web/ui/`,
          });
        } else if (
          surface &&
          !isGlobalChrome &&
          OWNED_SURFACE_TOKENS.has(surface.token)
        ) {
          violations.push({
            file,
            rule: "surface-token",
            detail: `${surface.cls} on a page <${intrinsicTag}>; the paper and tile surfaces belong to Card, StatCard and Panel in apps/web/ui/`,
          });
        }

        const role = staticPropValue("role");
        const usesNoticeClasses =
          classNameProp !== undefined &&
          tokens
            .slice(classNameProp.valStart, classNameProp.valEnd)
            .some((t) => t.kind === "ident" && t.value === "noticeClasses");
        if (
          !isGlobalChrome &&
          (usesNoticeClasses ||
            ((role === "alert" || role === "status") &&
              classes.some((cls) => SOFT_BG_RE.test(cls))))
        ) {
          violations.push({
            file,
            rule: "page-notice",
            detail: `Page-local notice markup on <${intrinsicTag}>; use Alert from apps/web/ui/alert.tsx`,
          });
        }

        const children = propOf("children");
        if (
          isNeedsAttentionLabel(staticPropValue("aria-label") ?? "") ||
          (/^h[1-6]$/.test(intrinsicTag) &&
            children !== undefined &&
            staticStringsIn(tokens, children.valStart, children.valEnd).some(
              isNeedsAttentionLabel,
            ))
        ) {
          violations.push({
            file,
            rule: "page-attention-list",
            detail: `Page-local Needs attention markup on <${intrinsicTag}>; use AttentionList from apps/web/ui/attention-list.tsx`,
          });
        }

        if (role === "switch" || propOf("aria-checked") !== undefined) {
          violations.push({
            file,
            rule: "page-switch",
            detail: `Page-local switch markup (role="switch" or aria-checked) on <${intrinsicTag}>; use Switch or LabeledSwitch from apps/web/ui/switch.tsx`,
          });
        }
      } else if (
        componentLeaf !== null &&
        SHARED_SURFACE_COMPONENTS.has(componentLeaf)
      ) {
        const override = classes.find((cls) => cls.startsWith("bg-"));
        if (override) {
          violations.push({
            file,
            rule: "surface-override",
            detail: `<${componentLeaf}> surface overridden with "${override}"; the shared component owns its background, so pick a variant (such as TableRow variant="group")`,
          });
        }
      }
    }

    if (
      isTsx &&
      !isUiFile &&
      (componentLeaf === "Card" || componentLeaf === "CardContent")
    ) {
      const children = props.find((prop) => prop.key === "children");
      const direct = children
        ? directJsxChildren(tokens, children.valStart, children.valEnd)
        : [];
      for (const child of direct) {
        const childLeaf = child.intrinsic ? null : trailingIdent(child.tag);
        const misplaced =
          componentLeaf === "Card"
            ? childLeaf === null || !CARD_SECTIONS.has(childLeaf)
            : childLeaf === "CardHeader";
        if (misplaced) {
          violations.push({
            file,
            rule: "card-structure",
            detail:
              componentLeaf === "Card"
                ? `<${child.tag}> directly inside <Card>; wrap it in CardHeader, CardContent or CardFooter`
                : "<CardHeader> inside <CardContent>; make it a direct child of <Card>",
          });
        }
      }
    }

    if (
      isTsx &&
      !isUiFile &&
      file !== GLOBAL_CHROME_FILE &&
      (intrinsicTag === "button" ||
        (componentLeaf !== null && BUTTON_COMPONENTS.has(componentLeaf)))
    ) {
      const stringsOf = (keys: readonly string[]) =>
        props
          .filter((prop) => keys.includes(prop.key))
          .flatMap((prop) =>
            staticStringsIn(tokens, prop.valStart, prop.valEnd),
          );
      const labels = stringsOf([
        "children",
        "label",
        "aria-label",
        "tooltip",
        "title",
      ]);
      const onClick = props.find((prop) => prop.key === "onClick");
      const refetches =
        onClick !== undefined &&
        tokens
          .slice(onClick.valStart, onClick.valEnd)
          .some((t) => t.kind === "ident" && REFETCH_CALLS.has(t.value));
      if (
        labels.some((label) => label.trim().toLowerCase() === "refresh") ||
        (refetches &&
          [...labels, ...stringsOf(["icon"])].some((label) =>
            /\brefresh\b/i.test(label),
          ))
      ) {
        violations.push({
          file,
          rule: "page-refresh-button",
          detail:
            "Page-level refresh button duplicates the global Refresh in the dashboard shell",
        });
      }
    }

    for (const prop of props) {
      if (prop.key === "style") {
        inspectStyleValue(
          file,
          tokens,
          prop.valStart,
          prop.valEnd,
          violations,
          handledColorTokens,
          handledFontSizeTokens,
        );
      } else if (prop.key === "className") {
        inspectClassNameValue(
          file,
          tokens,
          prop.valStart,
          prop.valEnd,
          violations,
        );
      } else if (JSX_COLOR_PROPS.has(prop.key)) {
        for (const [bs, be] of collectBranchExprs(
          tokens,
          prop.valStart,
          prop.valEnd,
        )) {
          const staticStr = extractStaticString(tokens, bs, be);
          if (staticStr !== null && isHardcodedColorValue(staticStr.value)) {
            violations.push({
              file,
              rule: "hardcoded-color",
              detail: `Hard-coded color prop ${prop.key}="${staticStr.value}"`,
            });
            handledColorTokens.add(staticStr.tokenIndex);
          }
        }
      } else if (prop.key === "children") {
        inspectChildExpr(
          file,
          tagLabel,
          isContainer,
          isEmptyComponent,
          isUiFile || isIconsFile,
          tokens,
          prop.valStart,
          prop.valEnd,
          violations,
          handledPlaceholderTokens,
        );
      } else if (DISPLAY_TEXT_PROPS.has(prop.key)) {
        for (const [bs, be] of collectBranchExprs(
          tokens,
          prop.valStart,
          prop.valEnd,
        )) {
          const staticStr = extractStaticString(tokens, bs, be);
          if (staticStr !== null && isBarePlaceholderText(staticStr.value)) {
            handledPlaceholderTokens.add(staticStr.tokenIndex);
            if (!isEmptyComponent) {
              violations.push({
                file,
                rule: "bare-placeholder",
                detail: `Bare placeholder ${prop.key}="${staticStr.value}" outside shared empty/unavailable component`,
              });
            }
          }
        }
      }
    }
  }

  for (const form of forms) {
    const { submit, secondary } = form.actions ?? {};
    if (
      submit &&
      secondary?.some(
        ({ row, region }) =>
          row !== submit.row || region !== submit.region || row.stacked,
      )
    ) {
      violations.push({
        file,
        rule: "form-action-row",
        detail: "Put submit and secondary actions together in one row",
      });
    }
  }

  // Pass 2: Scan non-JSX object literals & standalone literals for hard-coded
  // colors, hard-coded fontSize, and bare display placeholders (e.g. model files).
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok) continue;

    if (file !== SHARED_FORMAT_FILE) {
      const next = tokens[i + 1];
      const nextName = tokens[i + 2];
      if (
        tok.kind === "ident" &&
        tok.value === "Intl" &&
        next?.kind === "punct" &&
        next.value === "." &&
        nextName?.kind === "ident" &&
        INTL_FORMATTERS.has(nextName.value)
      ) {
        violations.push({
          file,
          rule: "local-formatter",
          detail: `Local Intl.${nextName.value}; use a formatter from ${SHARED_FORMAT_FILE}`,
        });
      }
      if (
        tok.kind === "punct" &&
        (tok.value === "." || tok.value === "?.") &&
        next?.kind === "ident" &&
        LOCALE_FORMAT_METHODS.has(next.value) &&
        nextName?.kind === "punct" &&
        nextName.value === "("
      ) {
        violations.push({
          file,
          rule: "local-formatter",
          detail: `Local ${next.value}(); use a formatter from ${SHARED_FORMAT_FILE}`,
        });
      }
      const prev = tokens[i - 1];
      const buildsDollarAmount =
        tok.value.endsWith("$") &&
        (tok.kind === "template_head" ||
          tok.kind === "template_mid" ||
          (tok.kind === "string" &&
            next?.kind === "punct" &&
            (next.value === "+" ||
              (next.value === "," &&
                prev?.kind === "punct" &&
                (prev.value === "," || prev.value === "[")))));
      if (buildsDollarAmount) {
        violations.push({
          file,
          rule: "local-currency-format",
          detail: `Hand-built "$" amount; use a currency formatter from ${SHARED_FORMAT_FILE}`,
        });
      }
    }

    if (
      (tok.kind === "ident" || tok.kind === "string") &&
      tokens[i + 1]?.kind === "punct" &&
      tokens[i + 1]?.value === ":"
    ) {
      const valTok = tokens[i + 2];
      if (!valTok) continue;

      if (tok.value === "fontSize" && !handledFontSizeTokens.has(i + 2)) {
        if (
          valTok.kind === "number" ||
          ((valTok.kind === "string" || valTok.kind === "template_no_sub") &&
            !valTok.value.includes("var(--") &&
            !ALLOWED_COLOR_KEYWORDS.has(valTok.value.trim().toLowerCase()))
        ) {
          violations.push({
            file,
            rule: "hardcoded-font-size",
            detail: `Hard-coded fontSize value ${valTok.value}`,
          });
          handledFontSizeTokens.add(i + 2);
        }
      }

      if (
        !isEmptyFile &&
        DISPLAY_TEXT_PROPS.has(tok.value) &&
        !handledPlaceholderTokens.has(i + 2) &&
        (valTok.kind === "string" || valTok.kind === "template_no_sub") &&
        isBarePlaceholderText(valTok.value)
      ) {
        const prev = tokens[i - 1];
        if (
          prev?.kind === "punct" &&
          (prev.value === "{" || prev.value === ",")
        ) {
          violations.push({
            file,
            rule: "bare-placeholder",
            detail: `Bare placeholder property ${tok.value}: "${valTok.value}"`,
          });
          handledPlaceholderTokens.add(i + 2);
        }
      }
    }

    if (
      !handledColorTokens.has(i) &&
      (tok.kind === "string" || tok.kind === "template_no_sub")
    ) {
      const trimmed = tok.value.trim();
      if (EXACT_HEX_COLOR_RE.test(trimmed)) {
        violations.push({
          file,
          rule: "hardcoded-color",
          detail: `Hard-coded hex color literal "${trimmed}"`,
        });
        handledColorTokens.add(i);
      } else if (COLOR_FN_RE.test(trimmed) && !trimmed.includes("var(--")) {
        violations.push({
          file,
          rule: "hardcoded-color",
          detail: `Hard-coded color function literal "${trimmed.slice(0, 40)}"`,
        });
        handledColorTokens.add(i);
      }
    }

    if (
      !isEmptyFile &&
      !handledPlaceholderTokens.has(i) &&
      (tok.kind === "string" || tok.kind === "template_no_sub") &&
      isBarePlaceholderText(tok.value)
    ) {
      const prev = tokens[i - 1];
      if (
        prev?.kind === "punct" &&
        (prev.value === "?" || prev.value === ":")
      ) {
        let depth = 0;
        let inTemplateExpr = false;
        for (let b = i - 1; b >= 0; b -= 1) {
          const bt = tokens[b];
          if (!bt || bt.kind !== "punct") continue;
          if (bt.value === "}" || bt.value === ")" || bt.value === "]") {
            depth += 1;
          } else if (bt.value === "${") {
            if (depth === 0) {
              inTemplateExpr = true;
              break;
            }
            depth -= 1;
          } else if (bt.value === "{" || bt.value === "(" || bt.value === "[") {
            if (depth === 0) break;
            depth -= 1;
          } else if (bt.value === ";" && depth === 0) {
            break;
          }
        }
        if (inTemplateExpr) {
          violations.push({
            file,
            rule: "bare-placeholder",
            detail: `Bare placeholder "${tok.value}" in interpolated text`,
          });
          handledPlaceholderTokens.add(i);
        }
      }
    }
  }

  if (isRoutedPage && !rendersSharedHeader) {
    violations.push({
      file,
      rule: "missing-page-header",
      detail:
        "Routed page does not render a shared PageHeader imported from apps/web/ui/",
    });
  }

  return violations;
}

/**
 * Extract CSS `property: value` declarations from rule bodies only (never from
 * selector headers such as `#add-row` or `@media` conditions) so ID selectors
 * cannot be mistaken for hex colors.
 */
function extractCssDeclarations(
  source: string,
): Array<{ prop: string; value: string }> {
  const withoutComments = source.replace(/\/\*[\s\S]*?\*\//g, "");
  const declarations: Array<{ prop: string; value: string }> = [];

  const scanBody = (body: string, inRuleBody: boolean): void => {
    let i = 0;
    let buf = "";
    let parenDepth = 0;
    let inSingle = false;
    let inDouble = false;

    const flushDecl = (raw: string): void => {
      if (!inRuleBody) return;
      const trimmed = raw.trim();
      const colon = trimmed.indexOf(":");
      if (colon <= 0) return;
      const prop = trimmed.slice(0, colon).trim().toLowerCase();
      const value = trimmed.slice(colon + 1).trim();
      if (prop && value) {
        declarations.push({ prop, value });
      }
    };

    while (i < body.length) {
      const ch = body[i];
      if (ch === undefined) break;

      if (inSingle) {
        buf += ch;
        if (ch === "\\" && i + 1 < body.length) {
          buf += body[i + 1] ?? "";
          i += 2;
          continue;
        }
        if (ch === "'") inSingle = false;
        i += 1;
        continue;
      }
      if (inDouble) {
        buf += ch;
        if (ch === "\\" && i + 1 < body.length) {
          buf += body[i + 1] ?? "";
          i += 2;
          continue;
        }
        if (ch === '"') inDouble = false;
        i += 1;
        continue;
      }
      if (ch === "'") {
        inSingle = true;
        buf += ch;
        i += 1;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        buf += ch;
        i += 1;
        continue;
      }
      if (ch === "(") {
        parenDepth += 1;
        buf += ch;
        i += 1;
        continue;
      }
      if (ch === ")" && parenDepth > 0) {
        parenDepth -= 1;
        buf += ch;
        i += 1;
        continue;
      }
      if (ch === ";" && parenDepth === 0) {
        flushDecl(buf);
        buf = "";
        i += 1;
        continue;
      }
      if (ch === "{" && parenDepth === 0) {
        const header = buf.trim();
        buf = "";
        let depth = 1;
        let inner = "";
        i += 1;
        let bSingle = false;
        let bDouble = false;
        while (i < body.length && depth > 0) {
          const bch = body[i];
          if (bch === undefined) break;
          if (bSingle) {
            inner += bch;
            if (bch === "\\" && i + 1 < body.length) {
              inner += body[i + 1] ?? "";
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
              inner += body[i + 1] ?? "";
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
          if (bch === "{") depth += 1;
          else if (bch === "}") {
            depth -= 1;
            i += 1;
            if (depth === 0) break;
            inner += bch;
            continue;
          }
          inner += bch;
          i += 1;
        }
        const isAtRule = header.startsWith("@");
        const isContainerAt =
          isAtRule &&
          /^@(?:media|supports|layer|container|scope)\b/i.test(header);
        const isKeyframesAt =
          isAtRule && /^@(?:-[a-z]+-)?keyframes\b/i.test(header);
        const isDeclarationAt =
          isAtRule && /^@(?:font-face|page|property)\b/i.test(header);
        if (!isAtRule || isDeclarationAt) {
          scanBody(inner, true);
        } else if (isContainerAt) {
          scanBody(inner, inRuleBody);
        } else if (isKeyframesAt) {
          scanBody(inner, false);
        }
        continue;
      }
      buf += ch;
      i += 1;
    }

    if (buf.trim().length > 0) {
      flushDecl(buf);
    }
  };

  scanBody(withoutComments, false);
  return declarations;
}

function analyzeCssHardcodedValues(
  file: string,
  source: string,
): WebRuleViolation[] {
  const violations: WebRuleViolation[] = [];
  for (const { prop, value } of extractCssDeclarations(source)) {
    if (prop.startsWith("--")) continue;

    if (prop === "font-size") {
      if (
        !value.includes("var(--") &&
        !ALLOWED_COLOR_KEYWORDS.has(value.toLowerCase())
      ) {
        violations.push({
          file,
          rule: "hardcoded-font-size",
          detail: `Hard-coded CSS font-size: ${value}`,
        });
      }
    }

    const colorMatches = value.match(
      new RegExp(CSS_VALUE_HARDCODED_COLOR_RE.source, "gi"),
    );
    if (colorMatches) {
      for (const hit of colorMatches) {
        violations.push({
          file,
          rule: "hardcoded-color",
          detail: `Hard-coded CSS color "${hit.trim()}" in ${prop}`,
        });
      }
    }
  }

  return violations;
}

export function aggregateWebRuleCounts(
  violations: readonly WebRuleViolation[],
): Record<string, Record<string, number>> {
  const perFile = new Map<string, Map<string, number>>();
  for (const v of violations) {
    let rules = perFile.get(v.file);
    if (!rules) {
      rules = new Map<string, number>();
      perFile.set(v.file, rules);
    }
    rules.set(v.rule, (rules.get(v.rule) ?? 0) + 1);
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

export function scanWebRules(options: {
  repoRoot: string;
  trackedFiles: readonly string[];
}): {
  violations: WebRuleViolation[];
  counts: Record<string, Record<string, number>>;
} {
  const normalized = options.trackedFiles.map(toPosixPath);
  const routedPages = new Set(
    discoverRoutedPageFiles(options.repoRoot, normalized),
  );
  const violations: WebRuleViolation[] = [];

  for (const file of normalized) {
    if (!file.startsWith("apps/web/")) continue;
    if (/\.(?:test|spec)\.(?:ts|tsx)$/.test(file)) continue;
    if (file === "apps/web/build.ts") continue;

    const fullPath = resolve(options.repoRoot, file);
    if (!existsSync(fullPath)) continue;
    const source = readFileSync(fullPath, "utf8");

    if (file.endsWith(".tsx") || file.endsWith(".ts")) {
      violations.push(
        ...analyzeTsOrTsxFile(
          options.repoRoot,
          file,
          source,
          routedPages.has(file),
        ),
      );
    } else if (file.endsWith(".css")) {
      violations.push(...analyzeCssHardcodedValues(file, source));
    }
  }

  return {
    violations,
    counts: aggregateWebRuleCounts(violations),
  };
}

export function checkWebRules(options: {
  repoRoot: string;
  trackedFiles: readonly string[];
  baseline: WebRulesBaseline;
}): WebRulesCheckResult {
  const { violations, counts } = scanWebRules({
    repoRoot: options.repoRoot,
    trackedFiles: options.trackedFiles,
  });

  const errors: string[] = [];

  const adjustedCounts: Record<string, Record<string, number>> = {};
  for (const [file, rules] of Object.entries(counts)) {
    adjustedCounts[file] = { ...rules };
  }

  const seenExceptionKeys = new Set<string>();
  for (const exc of options.baseline.semanticControlExceptions) {
    const key = `${exc.file}::${exc.tag}`;
    if (seenExceptionKeys.has(key)) {
      errors.push(
        `Duplicate semanticControlExceptions entry for ${exc.file} <${exc.tag}>`,
      );
      continue;
    }
    seenExceptionKeys.add(key);

    if (!RAW_CONTROL_TAGS.has(exc.tag)) {
      errors.push(
        `Invalid tag "${exc.tag}" in semanticControlExceptions for ${exc.file}`,
      );
      continue;
    }
    if (!exc.reason || exc.reason.trim().length < 10) {
      errors.push(
        `semanticControlExceptions entry for ${exc.file} <${exc.tag}> must include a reason (>= 10 chars)`,
      );
      continue;
    }
    if (!Number.isInteger(exc.count) || exc.count <= 0) {
      errors.push(
        `semanticControlExceptions entry for ${exc.file} <${exc.tag}> must have a positive integer count`,
      );
      continue;
    }

    const rule = `raw-control:${exc.tag}`;
    const fileRules = adjustedCounts[exc.file];
    const actualCount = fileRules?.[rule] ?? 0;
    if (actualCount < exc.count) {
      errors.push(
        `Stale semanticControlExceptions entry for ${exc.file} <${exc.tag}>: expected ${exc.count}, found ${actualCount}`,
      );
      continue;
    }
    const remaining = actualCount - exc.count;
    if (fileRules) {
      if (remaining === 0) {
        delete fileRules[rule];
        if (Object.keys(fileRules).length === 0) {
          delete adjustedCounts[exc.file];
        }
      } else {
        fileRules[rule] = remaining;
      }
    }
  }

  const stale: string[] = [];

  for (const [file, rules] of Object.entries(adjustedCounts)) {
    const allowedRules = options.baseline.violations[file] ?? {};
    for (const [rule, count] of Object.entries(rules)) {
      const allowed = allowedRules[rule] ?? 0;
      if (count > allowed) {
        const sample = violations.find(
          (v) => v.file === file && v.rule === rule,
        );
        const detail = sample ? ` (${sample.detail})` : "";
        errors.push(
          `${file}: ${rule} has ${count} violation${count === 1 ? "" : "s"} (baseline allows ${allowed})${detail}`,
        );
      }
    }
  }

  for (const [file, allowedRules] of Object.entries(
    options.baseline.violations,
  )) {
    const actualRules = adjustedCounts[file] ?? {};
    for (const [rule, allowed] of Object.entries(allowedRules)) {
      const count = actualRules[rule] ?? 0;
      if (count < allowed) {
        stale.push(`${file}: ${rule} improved (${allowed} -> ${count})`);
      }
    }
  }

  if (stale.length > 0) {
    errors.push(
      `web rules baseline can shrink (${stale.length} entries improved, e.g. ${stale.slice(0, 5).join("; ")}). Run \`bun scripts/lint.ts --update-baseline\` to lock in the lower counts.`,
    );
  }

  return { errors, violations, counts: adjustedCounts };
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
  const baselinePath = resolve(repoRoot, "scripts/lint-baseline.json");
  const baselineJson = JSON.parse(readFileSync(baselinePath, "utf8")) as {
    web: WebRulesBaseline;
  };
  const trackedFiles = listTrackedFiles(repoRoot);
  const result = checkWebRules({
    repoRoot,
    trackedFiles,
    baseline: baselineJson.web,
  });

  if (result.errors.length > 0) {
    for (const err of result.errors) {
      console.error(`web-rules: ${err}`);
    }
    process.exit(1);
  }
  const total = result.violations.length;
  console.log(`web-rules: ok (0 new violations; ${total} baseline-tracked)`);
}
