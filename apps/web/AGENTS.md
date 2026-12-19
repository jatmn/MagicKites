# Dashboard Agent Rules (`apps/web`)

Read the repository-wide rules in [../../AGENTS.md](../../AGENTS.md) first. Before pushing any dashboard change, run `bun run lint` at the repository root, plus `bun run check`, `bun test`, and `bun run build` in `apps/web`.

## UI stack

- Build dashboard pages from **shadcn/ui components on Radix** in `apps/web/ui/`, styled with **Tailwind v4** utilities on the shared design tokens, on **React 19**. Use **TanStack Query** for data fetching and **ECharts** for charts.
- Shared primitives in `apps/web/ui/` (exported from `apps/web/ui/index.ts`):
  - Layout & navigation: `PageHeader`, `PageShell`, `Breadcrumb` (`breadcrumb.tsx`), `SidebarNav` (`sidebar-nav.tsx`), `SideMenu` (`side-menu.tsx`), `TabBar` (URL-backed page tabs) and Radix `Tabs` (local stateful tabs) in `tabs.tsx`.
  - Data display & feedback: `Card` / `CardHeader` / `CardTitle` / `CardContent` / `CardFooter` and the nested `Panel` (`card.tsx`), `StatCard` / `StatCardGrid` (`stat-card.tsx`), `DataTable` / `Table` / `TableRow` (`table.tsx`), `StatusBadge` / `Badge` (`badge.tsx`), `AttentionList` (`attention-list.tsx`), `EmptyState` / `UnavailableState` (`empty-state.tsx`), `Alert` (`alert.tsx`), `Toaster` / `toast` (`toast.tsx`), `Skeleton` / `SkeletonRows` (`skeleton.tsx`), `Disclosure` (`disclosure.tsx`), `TechnicalDetails` / `DetailList` (`technical-details.tsx`), `DetailsSheet` (`details-sheet.tsx`), `InfoTip` / `MissingDash` (`info-tip.tsx`), `UtilizationGauge` / `UtilizationBar` (`utilization.tsx`, usage against a limit; `StatCard` takes a gauge via `utilization`; `UsageReadout` and `usageReading` pair a gauge or bar with the explicit limit text), `StatusMessage` (`status-message.tsx`, a polite live result line beside a control), and Radix `Tooltip` / `TooltipHint` (`tooltip.tsx`).
  - Forms & overlays: `Button` (`button.tsx`), `IconButton` / `ActionButton` (`icon-button.tsx`), `CopyButton` (`copy-button.tsx`, copies a value such as a URL), `FormSection` / `FormField` (`form-section.tsx`), `Input` / `Textarea` / `Label` (`input.tsx`), Radix `Select` / `NativeSelect` (`select.tsx`), Radix `Switch` / `LabeledSwitch` (`switch.tsx`), Radix `Checkbox` (`checkbox.tsx`), Radix `Dialog` (`dialog.tsx`), Radix `Sheet` (`sheet.tsx`), and Radix `DropdownMenu` / `DropdownMenuCheckboxItem` (`dropdown-menu.tsx`). Use `InfoTip` for label help tips, `Tooltip` for general hover tips, and `TooltipHint` for a reason or explanation on a control or tag, including disabled controls.
  - Formatting: `apps/web/format.ts` (not a component) holds every number, currency, date, duration, hour and runner-size formatter.
- If `apps/web/ui/` does not yet have a needed component, add it to `apps/web/ui/` as a shadcn/ui component, with a test, in the same PR.
- Components in `apps/web/ui/` own their look. Pages pick a `variant` or `size` and do not restyle a shared component with extra classes. Layout classes (width, flex, margin, position) belong on the parent. A new generic look becomes a new variant of the shared component.
- `apps/web/styles.css` is reserved for design tokens and base styles only — do not add page-specific CSS classes or selectors. Legacy page-prefixed selectors are frozen in `scripts/lint-baseline.json` and shrink to zero during `#268`.
- Do not add another UI framework or component library without a decided issue.

## Shared building blocks

- **Cards:** a `Card` contains only `CardHeader` (title and header actions), `CardContent` (the body) and `CardFooter`. Never build a header from a bare `<div>` inside a `Card`, and never put `CardHeader` inside `CardContent`. A second titled section is a second `Card`.
- **Surfaces:** a section surface is a `Card`, a KPI is a `StatCard`, and a nested panel is a `Panel`. Never build one from a bare `<div>` or `<section>` with border, radius and background classes. The elevation tokens belong to these components: `--paper` is the `Card` surface and `--tile` is the `StatCard` / `Panel` surface (raised on the page, inset inside a `Card`). Pages never paint `bg-[var(--paper)]` or `bg-[var(--tile)]` themselves and never override the background of a shared surface (`Card`, `StatCard`, `Panel`, `Alert`, `AttentionList`, `Disclosure`, `TechnicalDetails`, `FormSection`, `TableRow`).
- **Notices and Needs attention:** a notice is an `Alert` (pick a `tone`, `badge` and `actions`), and a Needs attention list is an `AttentionList`. `noticeClasses` exists only for the dashboard shell's `#notice` region, which the DOM controller updates.
- **Switches:** an on/off setting is a `Switch`; an inline power or state toggle that can lag the requested state is a `LabeledSwitch`. Never build `role="switch"` or `aria-checked` markup in a page.
- **Grouped tables:** a parent row above indented child rows is a `TableRow variant="group"`; never shade it with page classes.
- **Disclosures:** `Disclosure` is the one shared disclosure, and `TechnicalDetails` is built on it. Never use raw `<details>`/`<summary>` or build a disclosure from Radix Collapsible in a page. A list of options or actions is a `DropdownMenu`, not a disclosure. Table cells never contain a `Disclosure`; row details open a `DetailsSheet`. One exception: when a page's issue requires a row's details inline beside the rows it compares (Releases, #362, so an operator reads a pool's details without losing their place in the version table), the row may carry a plain toggle `Button` with `aria-expanded`/`aria-controls` that shows one full-width detail row directly beneath it. The toggle is a button, not a disclosure, and the details sit in that separate row, never inside the cell.
- **Formatters:** format numbers, currency, dates, durations, hours and runner sizes with the helpers in `apps/web/format.ts`. Never create an `Intl.NumberFormat`, `Intl.DateTimeFormat` or `Intl.RelativeTimeFormat`, call `toLocaleString` / `toLocaleDateString` / `toLocaleTimeString`, or build a `$` amount by hand anywhere else. If no helper fits, add a named one to `format.ts`. Page and model code may compose these helpers into labels. Money amounts use `formatDollars` / `formatMicrodollars` (two decimals, `< $0.01` below a cent); only unit prices and rates (such as a rate per GB or a preset's estimated cost per hour), sub-dollar USD chart axis ticks, and an exact value shown behind a rounded amount use the `…Precise` variants. Runner hours and minutes use `formatHours` / `formatMinutes`, and runner sizes use `formatDisplaySizeLabel`.
- **Global chrome:** the dashboard shell owns page-wide controls. Do not add page-level controls that duplicate it, such as a Refresh button. When a page adds a query, invalidate it from the global Refresh (`triggerRefresh` in `main.tsx`). A Retry action in an error state is not a refresh button.
- **Themes:** every color comes from a design token in `apps/web/styles.css` that defines both a light and a dark value (`light-dark()`).

## Light and dark review

Before pushing a UI change, open each changed page in the light theme and again in the dark theme and check that:

- cards, KPI tiles and nested panels stand out from the surface they sit on;
- text, icons, badges and focus rings stay readable;
- notices, Needs attention items and switch states show their tone;
- grouped table rows, disclosure headers and hover states are visible.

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
- Buttons use the shared `Button` variants in `apps/web/ui/button.tsx` — primary (`variant="default"`), secondary (`variant="outline"`), and danger (`variant="destructive"`), plus `variant="ghost"` for subtle actions — with visible labels. Icon-only buttons (`IconButton`) are allowed only for universal toolbar actions with an accessible name. One exception: per-row Acknowledge (✓) and Dismiss (✕) on alert and Needs attention rows are `IconButton`s with a tooltip and an accessible name that includes the row's text, because #360 asks for them so a long list stays scannable. The bulk **Acknowledge all** and **Dismiss all** keep their text labels.
- Unavailable or empty states use the shared `EmptyState` / unavailable component in `apps/web/ui/` with a reason and a next step. A bare `"unavailable"`, `"Not checked"`, or `"None found"` is never allowed.
- Put digests, IDs, and raw timestamps behind the shared `TechnicalDetails` disclosure in `apps/web/ui/technical-details.tsx`, or in a `DetailsSheet` (`apps/web/ui/details-sheet.tsx`) inside table cells, or in the full-width detail row a row's toggle expands. Table cells never contain a disclosure.
- Analytics is the visual reference: new pages reuse its tab bar, cards, and type scale.
- Use design tokens and Tailwind utilities only — no static inline `style` props and no hard-coded colors or font sizes (runtime-computed values such as dynamic widths or coordinates are allowed).

## Settings template

- Each pool settings tab and admin settings page groups editable content in one or more shared `Card` or `FormSection` sections. Use `StatCard` for read-only summary metrics.
- Keep help beside its label. Use `FormField` with `help`, or put the label and `FieldHelp` / `InfoTip` together in an inline flex row.
- Put the primary Save `Button` and secondary actions such as Reload or Cancel in one row. Prefer the `FormSection` footer. Allow wrapping on small screens.
- Hide fields that do not apply to the selected backend or mode. Preserve saved values for hidden fields.
- Extend the rendered settings tests when adding a tab or page. They cover composition across components that static checks cannot follow.

## CI enforcement

`bun run lint` enforces these rules on every PR via `oxlint`, `scripts/check-styles.ts`, and `scripts/check-web-rules.ts`:

- Raw string children and `<p>` elements in page components outside shared components fail.
- Static inline `style` props and hard-coded color or font-size values fail (runtime-computed values are allowed).
- Raw `<button>`, `<table>`, `<dialog>`, `<select>`, `<input>`, or `<textarea>` in `.tsx` files outside `apps/web/ui/` fail unless explicitly allowlisted as a non-control element (such as a resize handle or semantic row).
- Bare `"unavailable"`, `"Not checked"`, or `"None found"` placeholders outside the shared empty/unavailable component in `apps/web/ui/` fail.
- `Intl` number/date formatters, `toLocale*String` calls, and hand-built `$` amounts outside `apps/web/format.ts` fail (`local-formatter`, `local-currency-format`).
- Raw `<details>` or `<summary>`, or a Radix Collapsible or Accordion import, outside `apps/web/ui/` fails (`raw-disclosure`).
- A bare `<div>`, `<section>`, `<article>` or `<aside>` with a full border, a radius and a `--page`, `--paper`, `--surface` or `--tile` background fails (`ad-hoc-surface`); use `Card`, `StatCard` or `Panel`.
- Any other page element with a resting `bg-[var(--paper)]` or `bg-[var(--tile)]` fails (`surface-token`), and a `bg-*` class on a shared surface component fails (`surface-override`). Elements positioned `absolute`, `fixed` or `sticky` (popovers, sticky bars) are exempt from both surface checks.
- `noticeClasses`, or a `role="alert"` / `role="status"` element on a `*-soft` background, fails (`page-notice`); use `Alert`.
- An element labelled or headed "Needs attention" fails (`page-attention-list`); use `AttentionList`.
- `role="switch"` or `aria-checked` on a page element, or a Radix Switch import, fails (`page-switch`); use `Switch` or `LabeledSwitch`.
- `Card` children other than `CardHeader`, `CardContent`, or `CardFooter`, and `CardHeader` inside `CardContent`, fail (`card-structure`).
- Settings controls outside a shared section (`settings-section`), help tips directly in a grid or block (`field-help-inline`), and statically separate submit and secondary actions in a form (`form-action-row`) fail.
- A button labelled exactly "Refresh", or a refresh-labelled button whose handler refetches queries, outside the dashboard shell fails (`page-refresh-button`). The dashboard shell (`dashboard-shell.tsx`) is also exempt from `surface-token` and `page-notice`.
- Routed pages that do not render a shared page header imported from `apps/web/ui/` fail.
- Duplicate CSS declaration blocks, duplicate selectors, CSS line-budget growth, and unallowlisted page-prefixed CSS selectors fail.

The checks read class names from string literals and same-file string constants, so classes built at runtime and hand-rolled `aria-expanded` toggles are left to review; expand buttons such as table group toggles and comboboxes are legitimate.

Existing violations live in `scripts/lint-baseline.json`, which only shrinks toward zero as pages convert. The PR that adds a rule records that rule's current counts with `bun scripts/lint.ts --update-baseline --record-new-rule=<rule>`; after that, run `bun scripts/lint.ts --update-baseline` after removing violations. `--update-baseline` refuses any increase, and `--record-new-rule` refuses a rule the baseline has ever recorded (`web.knownRules` keeps rules whose count reached zero).
