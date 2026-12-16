# Dashboard Agent Rules (`apps/web`)

Read the repository-wide rules in [../../AGENTS.md](../../AGENTS.md) first. Before pushing any dashboard change, run `bun run lint` at the repository root, plus `bun run check`, `bun test`, and `bun run build` in `apps/web`.

## UI stack

- Build dashboard pages from **shadcn/ui components on Radix** in `apps/web/ui/`, styled with **Tailwind v4** utilities on the shared design tokens, on **React 19**. Use **TanStack Query** for data fetching and **ECharts** for charts.
- Currently implemented primitives in `apps/web/ui/`: `Button` (`button.tsx`), `Card` / `CardTitle` (`card.tsx`), `IconButton` / `ActionButton` (`icon-button.tsx`), `InfoTip` / `MissingDash` (`info-tip.tsx`), `OverflowMenu` (`overflow-menu.tsx`), and `TabBar` (`tabs.tsx`). Remaining shared-layer primitives (`PageHeader`, `StatCard`, data table, status badge, attention list, `EmptyState`, form section, side menu, and the "Technical details" disclosure) land under `#268`.
- If `apps/web/ui/` does not yet have a needed component, add it to `apps/web/ui/` as a shadcn/ui component, with a test, in the same PR.
- Components in `apps/web/ui/` own their look. Pages pick a `variant` or `size` and do not restyle a shared component with extra classes. Layout classes (width, flex, margin, position) belong on the parent. A new generic look becomes a new variant of the shared component.
- `apps/web/styles.css` is reserved for design tokens and base styles only — do not add page-specific CSS classes or selectors. Legacy page-prefixed selectors are frozen in `scripts/lint-baseline.json` and shrink to zero during `#268`.
- Do not add another UI framework or component library without a decided issue.

## Use the stack first

Dashboard work uses the stack above.

- **Exception:** custom work is allowed only when the change cannot be done within the stack — for example, a UI element that neither `apps/web/ui/` nor shadcn/ui/Radix provides.
- Build custom work once as a shared component in `apps/web/ui/`, styled with Tailwind on the shared design tokens, with a test. Never build it as page-local markup or page-specific CSS.
- Explain in the PR description why the stack could not cover it and which shadcn/ui or Radix options were checked.
- Reviewers reject dashboard PRs that add custom markup or CSS without that justification.

## Reuse styles

- Reuse existing styles and components wherever possible. Before adding CSS, use an existing shared class, component, or design token.
- Add a new style only as a shared, generic class or component variant, never as a page-prefixed one-off.
- Keep the shared layer as one small set of generic components — page header, card, stat card, table, badge, button variants, form section, empty state, tabs, and side menu — built on design tokens.

## Page template

- Every routed page uses the shared page template (landed in `#268` or added to `apps/web/ui/` first): shared page header (`PageHeader` from `apps/web/ui/`, title plus optional page-level actions), optional sub-navigation, then content made only of shared components (`StatCard`, data table, status badge, attention list, `EmptyState` / unavailable state, form section). No raw text nodes or `<p>` paragraphs directly in page bodies.
- One job per page. Place new information on the page whose job it is, or on a new drill-down page or route, never appended as another section or line of text on an existing page.
- Text budget: a short title, no explanatory paragraphs, and help only in a help tip (`InfoTip`) or a docs link. Every number has a label, with no slash-separated values.
- Buttons use the shared `Button` variants in `apps/web/ui/button.tsx` — primary (`variant="default"`), secondary (`variant="outline"`), and danger (`variant="destructive"`), plus `variant="ghost"` for subtle actions — with visible labels. Icon-only buttons (`IconButton`) are allowed only for universal toolbar actions with an accessible name.
- Unavailable or empty states use the shared `EmptyState` / unavailable component in `apps/web/ui/` with a reason and a next step. A bare `"unavailable"`, `"Not checked"`, or `"None found"` is never allowed.
- Put digests, IDs, and raw timestamps behind the shared "Technical details" disclosure (to be shared under `apps/web/ui/` in `#268`).
- Analytics is the visual reference: new pages reuse its tab bar, cards, and type scale.
- Use design tokens and Tailwind utilities only — no static inline `style` props and no hard-coded colors or font sizes (runtime-computed values such as dynamic widths or coordinates are allowed).

## CI enforcement

`bun run lint` enforces these rules on every PR via `oxlint`, `scripts/check-styles.ts`, and `scripts/check-web-rules.ts`:

- Raw string children and `<p>` elements in page components outside shared components fail.
- Static inline `style` props and hard-coded color or font-size values fail (runtime-computed values are allowed).
- Raw `<button>`, `<table>`, `<dialog>`, `<select>`, `<input>`, or `<textarea>` in `.tsx` files outside `apps/web/ui/` fail unless explicitly allowlisted as a non-control element (such as a resize handle or semantic row).
- Bare `"unavailable"`, `"Not checked"`, or `"None found"` placeholders outside the shared empty/unavailable component in `apps/web/ui/` fail.
- Routed pages that do not render a shared page header imported from `apps/web/ui/` fail.
- Duplicate CSS declaration blocks, duplicate selectors, CSS line-budget growth, and unallowlisted page-prefixed CSS selectors fail.

Existing pre-refactor violations live in `scripts/lint-baseline.json`, which shrinks strictly downward to zero as pages convert under `#268`. Run `bun scripts/lint.ts --update-baseline` after removing violations; `--update-baseline` refuses any increase.
