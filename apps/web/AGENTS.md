# Dashboard Agent Rules (`apps/web`)

Read the repository-wide rules in [../../AGENTS.md](../../AGENTS.md) first. Before pushing any dashboard change, run `bun run lint` at the repository root, plus `bun run check`, `bun test`, and `bun run build` in `apps/web`.

## UI stack

- Build dashboard pages from **shadcn/ui components on Radix** in `apps/web/ui/`, styled with **Tailwind v4** utilities on the shared design tokens, on **React 19**. Use **TanStack Query** for data fetching and **ECharts** for charts.
- Shared primitives in `apps/web/ui/` (exported from `apps/web/ui/index.ts`):
  - Layout & navigation: `PageHeader`, `PageShell`, `Breadcrumb` (`breadcrumb.tsx`), `SidebarNav` (`sidebar-nav.tsx`), `SideMenu` (`side-menu.tsx`), `TabBar` (URL-backed page tabs) and Radix `Tabs` (local stateful tabs) in `tabs.tsx`.
  - Data display & feedback: `Card` / `CardHeader` / `CardTitle` / `CardContent` / `CardFooter` (`card.tsx`), `StatCard` / `StatCardGrid` (`stat-card.tsx`), `DataTable` / `Table` (`table.tsx`), `StatusBadge` / `Badge` (`badge.tsx`), `AttentionList` (`attention-list.tsx`), `EmptyState` / `UnavailableState` (`empty-state.tsx`), `Alert` (`alert.tsx`), `Toaster` / `toast` (`toast.tsx`), `Skeleton` / `SkeletonRows` (`skeleton.tsx`), `Disclosure` (`disclosure.tsx`), `TechnicalDetails` / `DetailList` (`technical-details.tsx`), `DetailsSheet` (`details-sheet.tsx`), `InfoTip` / `MissingDash` (`info-tip.tsx`), `UtilizationGauge` / `UtilizationBar` (`utilization.tsx`, usage against a limit; `StatCard` takes a gauge via `utilization`; `UsageReadout` and `usageReading` pair a gauge or bar with the explicit limit text), `StatusMessage` (`status-message.tsx`, a polite live result line beside a control), and Radix `Tooltip` / `TooltipHint` (`tooltip.tsx`).
  - Forms & overlays: `Button` (`button.tsx`), `IconButton` / `ActionButton` (`icon-button.tsx`), `FormSection` / `FormField` (`form-section.tsx`), `Input` / `Textarea` / `Label` (`input.tsx`), Radix `Select` / `NativeSelect` (`select.tsx`), Radix `Switch` (`switch.tsx`), Radix `Checkbox` (`checkbox.tsx`), Radix `Dialog` (`dialog.tsx`), Radix `Sheet` (`sheet.tsx`), and Radix `DropdownMenu` / `DropdownMenuCheckboxItem` (`dropdown-menu.tsx`). Use `InfoTip` for label help tips, `Tooltip` for general hover tips, and `TooltipHint` for a reason or explanation on a control or tag, including disabled controls.
  - Formatting: `apps/web/format.ts` (not a component) holds every number, currency, date, duration, hour and runner-size formatter.
- If `apps/web/ui/` does not yet have a needed component, add it to `apps/web/ui/` as a shadcn/ui component, with a test, in the same PR.
- Components in `apps/web/ui/` own their look. Pages pick a `variant` or `size` and do not restyle a shared component with extra classes. Layout classes (width, flex, margin, position) belong on the parent. A new generic look becomes a new variant of the shared component.
- `apps/web/styles.css` is reserved for design tokens and base styles only — do not add page-specific CSS classes or selectors. Legacy page-prefixed selectors are frozen in `scripts/lint-baseline.json` and shrink to zero during `#268`.
- Do not add another UI framework or component library without a decided issue.

## Shared building blocks

- **Cards:** a `Card` contains only `CardHeader` (title and header actions), `CardContent` (the body) and `CardFooter`. Never build a header from a bare `<div>` inside a `Card`, and never put `CardHeader` inside `CardContent`. A second titled section is a second `Card`.
- **Disclosures:** `Disclosure` is the one shared disclosure, and `TechnicalDetails` is built on it. Never use raw `<details>`/`<summary>`. A list of options or actions is a `DropdownMenu`, not a disclosure. Table cells never contain a disclosure; row details open a `DetailsSheet`.
- **Formatters:** format numbers, currency, dates, durations, hours and runner sizes with the helpers in `apps/web/format.ts`. Never create an `Intl.NumberFormat`, `Intl.DateTimeFormat` or `Intl.RelativeTimeFormat`, call `toLocaleString` / `toLocaleDateString` / `toLocaleTimeString`, or build a `$` amount by hand anywhere else. If no helper fits, add a named one to `format.ts`. Page and model code may compose these helpers into labels. Money amounts use `formatDollars` / `formatMicrodollars` (two decimals, `< $0.01` below a cent); only unit prices and rates (such as a rate per GB or a preset's estimated cost per hour), sub-dollar USD chart axis ticks, and an exact value shown behind a rounded amount use the `…Precise` variants. Runner hours and minutes use `formatHours` / `formatMinutes`, and runner sizes use `formatDisplaySizeLabel`.
- **Global chrome:** the dashboard shell owns page-wide controls. Do not add page-level controls that duplicate it, such as a Refresh button. When a page adds a query, invalidate it from the global Refresh (`triggerRefresh` in `main.tsx`). A Retry action in an error state is not a refresh button.
- **Themes:** every color comes from a design token in `apps/web/styles.css` that defines both a light and a dark value (`light-dark()`). Check every UI change in both the light and the dark theme before pushing.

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

- Every routed page uses the shared page template in `apps/web/ui/`: shared page header (`PageHeader` / `PageShell`), optional sub-navigation (`TabBar` or `SideMenu`), then content made only of shared components (`StatCard`, `DataTable`, `StatusBadge`, `AttentionList`, `EmptyState` / `UnavailableState`, `FormSection`). No raw text nodes or `<p>` paragraphs directly in page bodies.
- One job per page. Place new information on the page whose job it is, or on a new drill-down page or route, never appended as another section or line of text on an existing page.
- Text budget: a short title, no explanatory paragraphs, and help only in a help tip (`InfoTip`) or a docs link. Every number has a label, with no slash-separated values.
- Buttons use the shared `Button` variants in `apps/web/ui/button.tsx` — primary (`variant="default"`), secondary (`variant="outline"`), and danger (`variant="destructive"`), plus `variant="ghost"` for subtle actions — with visible labels. Icon-only buttons (`IconButton`) are allowed only for universal toolbar actions with an accessible name.
- Unavailable or empty states use the shared `EmptyState` / unavailable component in `apps/web/ui/` with a reason and a next step. A bare `"unavailable"`, `"Not checked"`, or `"None found"` is never allowed.
- Put digests, IDs, and raw timestamps behind the shared `TechnicalDetails` disclosure in `apps/web/ui/technical-details.tsx`, or in a `DetailsSheet` (`apps/web/ui/details-sheet.tsx`) inside table cells. Table cells never contain a disclosure.
- Analytics is the visual reference: new pages reuse its tab bar, cards, and type scale.
- Use design tokens and Tailwind utilities only — no static inline `style` props and no hard-coded colors or font sizes (runtime-computed values such as dynamic widths or coordinates are allowed).

## CI enforcement

`bun run lint` enforces these rules on every PR via `oxlint`, `scripts/check-styles.ts`, and `scripts/check-web-rules.ts`:

- Raw string children and `<p>` elements in page components outside shared components fail.
- Static inline `style` props and hard-coded color or font-size values fail (runtime-computed values are allowed).
- Raw `<button>`, `<table>`, `<dialog>`, `<select>`, `<input>`, or `<textarea>` in `.tsx` files outside `apps/web/ui/` fail unless explicitly allowlisted as a non-control element (such as a resize handle or semantic row).
- Bare `"unavailable"`, `"Not checked"`, or `"None found"` placeholders outside the shared empty/unavailable component in `apps/web/ui/` fail.
- `Intl` number/date formatters, `toLocale*String` calls, and hand-built `$` amounts outside `apps/web/format.ts` fail (`local-formatter`, `local-currency-format`).
- Raw `<details>` outside `apps/web/ui/` fails (`raw-disclosure`).
- `Card` children other than `CardHeader`, `CardContent`, or `CardFooter`, and `CardHeader` inside `CardContent`, fail (`card-structure`).
- A button labelled exactly "Refresh", or a refresh-labelled button whose handler refetches queries, outside the dashboard shell fails (`page-refresh-button`).
- Routed pages that do not render a shared page header imported from `apps/web/ui/` fail.
- Duplicate CSS declaration blocks, duplicate selectors, CSS line-budget growth, and unallowlisted page-prefixed CSS selectors fail.

Existing pre-refactor violations live in `scripts/lint-baseline.json`, which shrinks strictly downward to zero as pages convert under `#268`. Run `bun scripts/lint.ts --update-baseline` after removing violations; `--update-baseline` refuses any increase.
