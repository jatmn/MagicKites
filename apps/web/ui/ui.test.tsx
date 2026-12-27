import { afterEach, describe, expect, test } from "bun:test";
import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";
import { renderToStaticMarkup } from "react-dom/server";
import { activeToastDialog } from "./toast.tsx";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  AttentionList,
  Badge,
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
  ActionButton,
  Button,
  IconButton,
  InfoTip,
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
  Checkbox,
  ChoiceCard,
  CopyButton,
  copyButtonState,
  copyToClipboard,
  DataTable,
  DetailsSheet,
  Dialog,
  Disclosure,
  NativeDialog,
  LabeledSwitch,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  EntityLink,
  FormField,
  FormSection,
  Input,
  Label,
  MissingDash,
  NativeSelect,
  PageHeader,
  PageShell,
  Panel,
  PhaseTimeline,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
  ShareBar,
  SideMenu,
  SidebarNav,
  Skeleton,
  SkeletonRows,
  StatCard,
  StatCardGrid,
  StatusBadge,
  Switch,
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  TechnicalDetails,
  Textarea,
  Toaster,
  Tooltip,
  StatusMessage,
  TooltipContent,
  TooltipHint,
  TooltipProvider,
  TooltipTrigger,
  UnavailableState,
  UsageReadout,
  UtilizationBar,
  UtilizationGauge,
  clearToasts,
  dismissToast,
  getToastSnapshot,
  shouldDismissToastOnEscape,
  toast,
  usageReading,
  utilizationLevel,
  utilizationThresholds,
} from "./index.ts";
import {
  sidebarNavCurrentBranches,
  sidebarNavExpansion,
  type SidebarNavExpansion,
  type SidebarNavGroup,
} from "./sidebar-nav.tsx";
import { hides, shows } from "../tests/markup.ts";

afterEach(() => {
  clearToasts();
});

function cores(value: number | null) {
  return value === null ? "—" : `${value} cores`;
}

function gauge(value: number, max = 100) {
  return renderToStaticMarkup(
    <UtilizationGauge
      label="Memory use"
      value={value}
      max={max}
      valueText={`${value} MB / ${max} MB`}
    />,
  );
}

/** Class names on the first opening tag that matches `tag`. */
function classList(html: string, tag: RegExp): string[] {
  const element = tag.exec(html)?.[0] ?? "";
  return (/class="([^"]*)"/.exec(element)?.[1] ?? "").split(" ");
}

function poolsNavTree(
  current: { pool: string; page: string } | null,
): [SidebarNavGroup] {
  return [
    {
      id: "pools",
      label: "Pools",
      items: [
        {
          id: "pools",
          label: "Pools",
          href: "#/pools",
          icon: "pools" as const,
          current: current ? ("location" as const) : undefined,
          children: ["alpha", "beta"].map((pool) => ({
            id: `pool:${pool}`,
            label: `Pool ${pool}`,
            current: current?.pool === pool ? ("location" as const) : undefined,
            children: ["overview", "jobs"].map((page) => ({
              id: `pool:${pool}:${page}`,
              label: page,
              href: `#/pools/${pool}/${page}`,
              current:
                current?.pool === pool && current.page === page
                  ? ("page" as const)
                  : undefined,
            })),
          })),
        },
      ],
    },
  ];
}

describe("apps/web/ui shared layer", () => {
  test("PageHeader and PageShell render breadcrumbs, status, actions, sub-nav, and side menu", () => {
    const html = renderToStaticMarkup(
      <PageShell
        header={
          <PageHeader
            title="Linux pool"
            headingId="pool-heading"
            breadcrumbs={[
              { label: "Pools", href: "#/pools" },
              { label: "Linux pool" },
            ]}
            status={<StatusBadge tone="good">Healthy</StatusBadge>}
            actions={<Button variant="default">New pool</Button>}
          />
        }
        subNav={<div data-slot="test-subnav">Tabs</div>}
        sideMenu={
          <SideMenu
            ariaLabel="Pool settings"
            activeId="scaling"
            items={[
              {
                id: "scaling",
                label: "Scaling",
                href: "#/pools/linux/settings/scaling",
              },
              {
                id: "routing",
                label: "Routing",
                href: "#/pools/linux/settings/routing",
              },
            ]}
          />
        }
      >
        <div>Body</div>
      </PageShell>,
    );

    shows(html, 'data-slot="page-shell"', 'data-slot="page-header"');
    shows(html, 'id="pool-heading"', 'href="#/pools"', 'aria-current="page"');
    shows(html, "Healthy", "New pool", 'data-slot="side-menu"');
    shows(html, 'href="#/pools/linux/settings/scaling"');
  });

  test("labelled switches are compact without an outer pill; the track shows the state", () => {
    const html = renderToStaticMarkup(
      <LabeledSwitch checked data-state="on" aria-label="Power">
        On
      </LabeledSwitch>,
    );
    const root = classList(
      html,
      /<button[^>]*data-slot="labeled-switch"[^>]*>/,
    );
    shows(root, "border-0", "bg-transparent", "p-0");
    // A 24px hit area without the pill, and hover feedback on the track.
    shows(root, "min-h-6", "data-[state=on]:text-[var(--accent)]");
    for (const cls of root) {
      expect(cls).not.toMatch(/^(rounded-full|min-h-9|py-|ps-|pe-)/);
      expect(cls).not.toMatch(/(^|:)border-\[var|(^|:)bg-\[var/);
    }
    const track = classList(
      html,
      /<span[^>]*data-slot="labeled-switch-track"[^>]*>/,
    );
    shows(track, "rounded-full", "h-4", "group-enabled:group-hover:ring-2");
    shows(track, "bg-[var(--quiet-border)]");
    shows(track, "group-data-[state=on]:bg-[var(--accent-border)]");
    shows(track, "group-data-[state=draining]:bg-[var(--warn-border)]");
    expect(html).toContain(">On<");
  });

  test("StatCard and StatCardGrid render label, KPI tone, detail, help tip, sparkline, and link", () => {
    const html = renderToStaticMarkup(
      <StatCardGrid>
        <StatCard
          label="Active runners"
          value={12}
          tone="good"
          detail="Across 3 pools"
          help="Runners currently reporting to the manager."
          href="#/runners"
          sparkline={<svg data-spark="1" />}
        />
        <StatCard
          label="Memory"
          value="39.9 MB"
          tone="critical"
          utilization={{
            label: "Memory use",
            value: 39.9,
            max: 1024,
            valueText: "4%",
          }}
        />
      </StatCardGrid>,
    );

    shows(html, 'data-slot="stat-card-grid"', 'data-slot="stat-card"');
    shows(html, 'data-tone="good"', 'data-tone="critical"', 'href="#/runners"');
    shows(html, "Across 3 pools");
    expect(html).toMatch(
      /<button[^>]*data-slot="tooltip-trigger"[^>]*type="button"[^>]*aria-label="Runners currently reporting to the manager\."[^>]*><svg[^>]*aria-hidden="true"/,
    );
    expect(html).toContain('data-spark="1"');
    expect(html.match(/data-slot="utilization-gauge"/g)).toHaveLength(1);
    expect(html).toMatch(
      /data-slot="stat-value"[^>]*>39\.9 MB<\/div><span role="meter" aria-label="Memory use"/,
    );
  });

  test("utilization levels switch from low to elevated at 70% and to high at 90%", () => {
    expect(utilizationThresholds).toEqual({ elevated: 0.7, high: 0.9 });
    expect(utilizationLevel(0)).toBe("low");
    expect(utilizationLevel(0.6999)).toBe("low");
    expect(utilizationLevel(0.7)).toBe("elevated");
    expect(utilizationLevel(0.8999)).toBe("elevated");
    expect(utilizationLevel(0.9)).toBe("high");
    expect(utilizationLevel(1.5)).toBe("high");
  });

  test("UtilizationGauge is a labelled meter coloured by level and clamped to its limit", () => {
    const low = gauge(4);
    expect(low).toContain(
      'role="meter" aria-label="Memory use" aria-valuemin="0" aria-valuemax="100" aria-valuenow="4" aria-valuetext="4 MB / 100 MB"',
    );
    shows(low, 'data-level="low"', 'stroke-dasharray="4 100"');
    shows(low, "stroke-[var(--accent)]", "stroke-[var(--meter-track)]");
    shows(low, 'title="4 MB / 100 MB"');
    const elevated = gauge(75);
    shows(elevated, 'data-level="elevated"', "stroke-[var(--warn-border)]");
    const over = gauge(150);
    shows(over, 'data-level="high"', 'aria-valuenow="100"');
    shows(over, 'stroke-dasharray="100 100"', "stroke-[var(--error)]");
    // A tiny non-zero reading stays visible; zero draws only the track.
    expect(gauge(0.1, 1000)).toContain('stroke-dasharray="2 100"');
    expect(gauge(0)).not.toContain("stroke-dasharray");
    expect(
      renderToStaticMarkup(
        <UtilizationGauge
          size="sm"
          label="CPU use"
          value={1}
          max={2}
          valueText="1 / 2"
        />,
      ),
    ).toContain("size-4");
    expect(gauge(1, 0)).toBe("");
    expect(gauge(Number.NaN)).toBe("");
  });

  test("UtilizationBar shows the explicit limit text above a coloured meter bar", () => {
    const html = renderToStaticMarkup(
      <UtilizationBar
        label="Runner CPU use"
        value={1.9}
        max={2}
        valueText="1.9 cores / 2 cores · 95%"
      />,
    );
    shows(html, 'data-slot="utilization-bar" data-level="high"');
    shows(html, "<span>1.9 cores / 2 cores · 95%</span>");
    expect(html).toContain(
      'role="meter" aria-label="Runner CPU use" aria-valuemin="0" aria-valuemax="2" aria-valuenow="1.9" aria-valuetext="1.9 cores / 2 cores · 95%"',
    );
    shows(html, "bg-[var(--meter-track)]", "bg-[var(--error)]");
    shows(html, 'style="width:95%"');
    expect(
      renderToStaticMarkup(
        <UtilizationBar
          label="CPU"
          value={1}
          max={0}
          valueText="1 core / 0 cores"
        />,
      ),
    ).toBe("1 core / 0 cores");
  });

  test("ShareBar shows a part's share of a whole above a neutral accent bar", () => {
    const html = renderToStaticMarkup(<ShareBar value={95} total={100} />);
    shows(html, 'data-slot="share-bar"', "<span>95%</span>");
    shows(html, 'aria-hidden="true"', "bg-[var(--accent)]");
    shows(html, 'style="width:95%"');
    hides(html, "bg-[var(--error)]");
    // A tiny share stays visible; zero draws no fill.
    expect(renderToStaticMarkup(<ShareBar value={1} total={1000} />)).toContain(
      'style="width:2%"',
    );
    expect(renderToStaticMarkup(<ShareBar value={0} total={10} />)).toContain(
      'style="width:0%"',
    );
    expect(renderToStaticMarkup(<ShareBar value={1} total={0} />)).toBe("—");
  });

  test("UsageReadout pairs the explicit limit text with a bar or inline gauge, and falls back to text", () => {
    expect(usageReading("CPU use", 1.5, 2, cores)).toEqual({
      label: "CPU use",
      value: 1.5,
      max: 2,
      valueText: "1.5 cores / 2 cores · 75%",
    });
    expect(usageReading("CPU use", null, 2, cores)).toBeUndefined();
    expect(usageReading("CPU use", 1, 0, cores)).toBeUndefined();
    expect(usageReading("CPU use", 1, undefined, cores)).toBeUndefined();

    const bar = renderToStaticMarkup(
      <UsageReadout
        variant="bar"
        label="CPU use"
        used={1.5}
        limit={2}
        format={cores}
      />,
    );
    expect(bar).toContain('data-slot="utilization-bar" data-level="elevated"');
    expect(bar).toContain("<span>1.5 cores / 2 cores · 75%</span>");
    expect(
      renderToStaticMarkup(
        <UsageReadout
          variant="bar"
          label="CPU use"
          used={null}
          limit={2}
          format={cores}
        />,
      ),
    ).toBe("— / 2 cores");

    const inline = renderToStaticMarkup(
      <UsageReadout
        variant="gauge"
        label="Disk use"
        used={9.5}
        limit={10}
        format={cores}
      >
        <b>Near limit</b>
      </UsageReadout>,
    );
    expect(inline).toMatch(
      /^<span data-slot="usage-readout" class="inline-flex flex-wrap items-center gap-x-2 gap-y-1"><span role="meter" aria-label="Disk use"[^]*data-level="high"[^]*<\/svg><\/span>9\.5 cores \/ 10 cores · 95%<b>Near limit<\/b><\/span>$/,
    );
    const textOnly = renderToStaticMarkup(
      <UsageReadout
        variant="gauge"
        label="Disk use"
        used={null}
        limit={null}
        format={cores}
      />,
    );
    expect(textOnly).not.toContain("meter");
    expect(textOnly).toContain(">—</span>");
  });

  test("optional help preserves values and omits empty triggers", () => {
    expect(renderToStaticMarkup(<InfoTip />)).toBe("");
    expect(renderToStaticMarkup(<InfoTip text="">$0.00</InfoTip>)).toBe(
      "$0.00",
    );
    expect(renderToStaticMarkup(<InfoTip>{0}</InfoTip>)).toBe("0");
    const zero = renderToStaticMarkup(<InfoTip text="Exact zero">{0}</InfoTip>);
    shows(zero, "decoration-dotted", ">0</button>");
    const html = renderToStaticMarkup(
      <InfoTip text="Exact price">$0.01</InfoTip>,
    );
    shows(html, 'aria-label="Exact price"', ">$0.01</button>");
  });

  test("compact actions share sizing across buttons and links", () => {
    for (const control of [
      <Button key="apply" size="xs">
        Apply
      </Button>,
      <ActionButton key="reset" size="xs" icon="reset">
        Reset
      </ActionButton>,
      <ActionButton key="pools" size="xs" icon="reset" href="#/pools">
        Pools
      </ActionButton>,
    ]) {
      const html = renderToStaticMarkup(control);
      shows(html, "min-h-7", "text-[length:var(--text-xs)]");
      hides(html, "min-h-9");
    }
    expect(
      renderToStaticMarkup(<IconButton label="Refresh" icon="refresh" />),
    ).toContain("aria-disabled:opacity-65");
  });

  test("dialog headers wrap long unbroken names without widening the action row", () => {
    const label = "A".repeat(129);
    const html = renderToStaticMarkup(<DialogHeader>{label}</DialogHeader>);
    shows(html, "min-w-0", "wrap-anywhere", label);
  });

  test("fixed stat grids do not inherit auto-fit widths on narrow screens", () => {
    for (const columns of [
      "overview",
      "overview-compact",
      "metrics",
    ] as const) {
      const grid = renderToStaticMarkup(<StatCardGrid columns={columns} />);
      expect(grid).toContain("grid-cols-2");
      expect(grid).not.toContain("auto-fit");
    }
    const badge = renderToStaticMarkup(
      <Badge wrap>
        <code>{"ENV_".repeat(25)}</code>
        <Button>Remove</Button>
      </Badge>,
    );
    expect(badge).toContain("wrap-anywhere");
    expect(badge).not.toContain("whitespace-nowrap");
  });

  test("six-column stat rows preserve long details at desktop width", () => {
    const html = renderToStaticMarkup(
      <StatCardGrid columns={6}>
        <StatCard
          label="Jobs"
          value={42}
          wrapDetail
          detail="38 passed, 4 failed"
        />
      </StatCardGrid>,
    );
    shows(html, "xl:grid-cols-6");
    shows(html, 'data-slot="stat-detail" class="wrap-anywhere');
    hides(html, "auto-fit", "truncate");
  });

  test("StatusBadge supports all fixed semantic tones and stale hollow indicator", () => {
    const tones = [
      "good",
      "active",
      "attention",
      "critical",
      "inactive",
    ] as const;
    const html = renderToStaticMarkup(
      <div>
        {tones.map((tone) => (
          <StatusBadge key={tone} tone={tone}>
            {tone}
          </StatusBadge>
        ))}
        <Badge tone="attention" size="compact" stale>
          Stale
        </Badge>
      </div>,
    );

    for (const tone of tones) {
      expect(html).toContain(`data-tone="${tone}"`);
    }
    shows(html, 'data-size="compact"', "border-current bg-transparent");
  });

  test("DataTable renders aligned columns, unavailable note, and EmptyState fallback", () => {
    interface Row {
      id: string;
      name: string;
      running: number | null;
    }

    const filledHtml = renderToStaticMarkup(
      <DataTable<Row>
        caption="Runner pools"
        rows={[
          { id: "pool-a", name: "Linux", running: 3 },
          { id: "pool-b", name: "ARM", running: null },
        ]}
        rowKey={(row) => row.id}
        unavailableNote={{
          tone: "unavailable",
          message: "Queue counts unavailable",
          reason: "Buildkite token missing read_builds scope.",
        }}
        footnote={
          <>
            Counts refresh every minute.{" "}
            <a href="https://example.org/docs">Docs</a>
          </>
        }
        columns={[
          { id: "name", header: "Pool", cell: (row) => row.name },
          {
            id: "running",
            header: "Running",
            align: "right",
            cell: (row) =>
              row.running === null ? (
                <MissingDash reason="Not reported" />
              ) : (
                row.running
              ),
          },
        ]}
      />,
    );

    shows(filledHtml, "Runner pools", "text-right tabular-nums");
    shows(filledHtml, "Queue counts unavailable", "Not reported");
    expect(filledHtml).toContain(
      '</table></div><p data-slot="data-table-footnote" class="text-[length:var(--text-xs)] text-[var(--muted)]">Counts refresh every minute. <a href="https://example.org/docs">Docs</a></p>',
    );

    const emptyHtml = renderToStaticMarkup(
      <DataTable<Row>
        rows={[]}
        rowKey={(row) => row.id}
        columns={[{ id: "name", header: "Pool", cell: (row) => row.name }]}
        empty={{
          message: "No pools configured",
          reason: "Create a pool to start running jobs.",
          actionLabel: "New pool",
          actionHref: "#/pools/new",
        }}
      />,
    );
    shows(emptyHtml, 'data-slot="empty-state"', "No pools configured");
    shows(emptyHtml, 'href="#/pools/new"');
    hides(emptyHtml, "<table");

    const rawTableHtml = renderToStaticMarkup(
      <Table>
        <TableCaption>Totals</TableCaption>
        <TableHeader>
          <TableRow>
            <TableHead>Metric</TableHead>
            <TableHead align="right">Value</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow>
            <TableCell>Runners</TableCell>
            <TableCell align="right">4</TableCell>
          </TableRow>
        </TableBody>
        <TableFooter>
          <TableRow>
            <TableCell>Total</TableCell>
            <TableCell align="right">4</TableCell>
          </TableRow>
        </TableFooter>
      </Table>,
    );
    expect(rawTableHtml).toContain('data-slot="table-footer"');
  });

  test("AttentionList hides when empty and renders severity items when populated", () => {
    expect(renderToStaticMarkup(<AttentionList items={[]} />)).toBe("");

    const html = renderToStaticMarkup(
      <AttentionList
        headerAction={<a href="#/activity">All alerts</a>}
        items={[
          {
            id: "a1",
            severity: "critical",
            label: "Pool exceeds active maximum",
            detail: "DE",
            href: "#/pools/pool-a",
          },
          {
            id: "a2",
            severity: "attention",
            label: "Update available",
          },
        ]}
      />,
    );
    shows(html, "Needs attention", 'data-severity="critical"');
    shows(html, 'data-severity="attention"');
    // Whole rows are tinted by severity, not just a left sliver.
    expect(html).toMatch(
      /<li[^>]*class="[^"]*bg-\[var\(--error-soft\)\][^"]*"[^>]*data-severity="critical"|<li[^>]*data-severity="critical"[^>]*class="[^"]*bg-\[var\(--error-soft\)\]/,
    );
    expect(html).toMatch(
      /<li[^>]*class="[^"]*bg-\[var\(--warn-soft\)\][^"]*"[^>]*data-severity="attention"|<li[^>]*data-severity="attention"[^>]*class="[^"]*bg-\[var\(--warn-soft\)\]/,
    );
    hides(html, "bg-[var(--paper)]");
    shows(html, 'href="#/pools/pool-a"', "All alerts");
  });

  test("choice cards use native radio groups and collapsed form fields remain mounted on request", () => {
    const html = renderToStaticMarkup(
      <TechnicalDetails label="Advanced" keepMounted>
        <ChoiceCard name="size" value="small" label="Small" defaultChecked />
        <ChoiceCard name="size" value="large" label="Large" disabled />
      </TechnicalDetails>,
    );
    expect(html).toContain('aria-expanded="false"');
    expect(html).toMatch(
      /<div[^>]*hidden=""[^>]*data-slot="technical-details-content"|<div[^>]*data-slot="technical-details-content"[^>]*hidden=""/,
    );
    expect(html.match(/type="radio"/g)).toHaveLength(2);
    expect(html.match(/name="size"/g)).toHaveLength(2);
    shows(html, 'checked=""', 'disabled=""');
  });

  test("TechnicalDetails stays collapsed by default and renders items when open", () => {
    expect(renderToStaticMarkup(<TechnicalDetails items={[]} />)).toBe("");

    const closedHtml = renderToStaticMarkup(
      <TechnicalDetails
        items={[{ label: "Image digest", value: "sha256:abc123" }]}
      />,
    );
    shows(closedHtml, "Technical details", 'data-state="closed"');
    hides(closedHtml, "sha256:abc123");

    const openHtml = renderToStaticMarkup(
      <TechnicalDetails
        defaultOpen
        items={[{ label: "Image digest", value: "sha256:abc123" }]}
      />,
    );
    shows(openHtml, 'data-state="open"', "Image digest", "sha256:abc123");
  });

  test("Disclosure is a bordered accordion with a full-width trigger row and separated content", () => {
    const html = renderToStaticMarkup(
      <Disclosure label="Advanced scaling" keepMounted>
        <span>Fields</span>
      </Disclosure>,
    );
    const classOf = (slot: string) =>
      classList(html, new RegExp(`<[^>]*data-slot="${slot}"[^>]*>`));
    const root = classOf("disclosure");
    shows(root, "border", "border-[var(--border)]", "rounded-[var(--radius)]");
    hides(root, "justify-items-start");
    // The trigger row is surfaced at the tile level for the surface it sits on.
    expect(classOf("disclosure-header")).toContain("bg-[var(--tile)]");
    const trigger = classOf("disclosure-trigger");
    shows(trigger, "flex-1", "px-3", "text-[var(--ink)]");
    hides(trigger, "p-0");
    const content = classOf("disclosure-content");
    shows(content, "border-t", "p-3");
    hides(content, "ps-5");
    expect(html).toContain('aria-expanded="false"');
    expect(html).toMatch(
      /<svg[^>]*aria-hidden="true"[^>]*>[\s\S]*Advanced scaling/,
    );
    expect(html).toContain("Fields");

    // TechnicalDetails is the same disclosure with a label/value list.
    const details = renderToStaticMarkup(
      <TechnicalDetails
        defaultOpen
        items={[{ label: "Job ID", value: "7" }]}
      />,
    );
    shows(details, 'data-slot="technical-details-trigger"');
    shows(details, 'data-slot="technical-details-header"');
    shows(details, `class="${trigger.join(" ")}"`, 'data-slot="detail-list"');

    // A help tip sits beside the trigger, never inside the trigger button.
    const helped = renderToStaticMarkup(
      <Disclosure label="Presets" help="Choose a preset to fill the form.">
        <span>Fields</span>
      </Disclosure>,
    );
    expect(helped).toMatch(
      /<\/button><button[^>]*aria-label="Choose a preset to fill the form\."/,
    );
    expect(helped).not.toMatch(
      /data-slot="disclosure-trigger"[^>]*>(?:(?!<\/button>)[\s\S])*aria-label="Choose a preset/,
    );
  });

  test("StatusMessage is a polite live region that stays mounted while empty", () => {
    const empty = renderToStaticMarkup(<StatusMessage>{""}</StatusMessage>);
    // <output> is an implicit role="status" (polite) live region.
    expect(empty).toMatch(
      /^<output data-slot="status-message" class="[^"]*empty:sr-only[^"]*"><\/output>$/,
    );
    expect(empty).toContain("text-[var(--muted)]");
    expect(
      renderToStaticMarkup(<StatusMessage>Pool turned off.</StatusMessage>),
    ).toContain(">Pool turned off.</output>");
  });

  test("TooltipHint wraps disabled and enabled controls so the tip still opens", () => {
    const disabled = renderToStaticMarkup(
      <TooltipHint text="Pool is turned off">
        <Button disabled>Start runner</Button>
      </TooltipHint>,
    );
    // The Radix trigger is the wrapper, which still gets pointer events over
    // the disabled button, and the button keeps the tip as its description.
    const match =
      /^<span data-slot="tooltip-hint" data-hint="Pool is turned off"[^>]*data-state="closed"><button[^>]*disabled="" aria-describedby="([^"]+)">Start runner<\/button><span id="([^"]+)" hidden="">Pool is turned off<\/span><\/span>$/.exec(
        disabled,
      );
    expect(match).not.toBeNull();
    expect(match?.[1]).toBe(match?.[2]);
    expect(disabled).not.toContain("tabindex");
    const enabled = renderToStaticMarkup(
      <TooltipHint text="Start a runner now">
        <Button>Start runner</Button>
      </TooltipHint>,
    );
    expect(enabled).toContain('data-hint="Start a runner now"');
    // Without text the child renders unwrapped.
    expect(
      renderToStaticMarkup(
        <TooltipHint text={undefined}>
          <Button>Start runner</Button>
        </TooltipHint>,
      ),
    ).toBe(renderToStaticMarkup(<Button>Start runner</Button>));
  });

  test("DropdownMenuCheckboxItem shows a check only when checked", () => {
    // The shared content portals on the client, so render the primitive content inline.
    const html = renderToStaticMarkup(
      <DropdownMenuPrimitive.Root open modal={false}>
        <DropdownMenuPrimitive.Trigger>Options</DropdownMenuPrimitive.Trigger>
        <DropdownMenuPrimitive.Content>
          <DropdownMenuCheckboxItem checked>Stacked</DropdownMenuCheckboxItem>
          <DropdownMenuCheckboxItem checked={false}>
            Compare
          </DropdownMenuCheckboxItem>
        </DropdownMenuPrimitive.Content>
      </DropdownMenuPrimitive.Root>,
    );
    const items = html.split('role="menuitemcheckbox"').slice(1);
    expect(items).toHaveLength(2);
    shows(items[0], 'aria-checked="true"', "<svg", "text-[var(--accent)]");
    expect(items[1]).toContain('aria-checked="false"');
    expect(items[1]).not.toContain("<svg");
  });

  test("DetailsSheet keeps multi-field row details out of table cells", () => {
    expect(
      renderToStaticMarkup(<DetailsSheet label="Usage" title="May" />),
    ).toBe("");
    const html = renderToStaticMarkup(
      <Table>
        <TableBody>
          <TableRow>
            <TableCell>
              <DetailsSheet
                label="Usage"
                triggerLabel="Usage for May"
                title="May"
                items={[{ label: "Jobs", value: "12" }]}
              />
            </TableCell>
          </TableRow>
        </TableBody>
      </Table>,
    );
    shows(html, 'data-slot="details-sheet-trigger"');
    shows(html, 'aria-label="Usage for May"', 'aria-haspopup="dialog"');
    hides(html, "Jobs", "disclosure");
  });

  test("EntityLink links a live pool or runner and labels a deleted one with a tip", () => {
    expect(
      renderToStaticMarkup(
        <EntityLink href="#/pools/pool-a" title="View pool">
          pool-a
        </EntityLink>,
      ),
    ).toBe('<a href="#/pools/pool-a" title="View pool">pool-a</a>');
    expect(renderToStaticMarkup(<EntityLink>ci-01</EntityLink>)).toBe(
      "<span>ci-01</span>",
    );
    for (const [deleted, tip] of [
      ["pool", "Pool deleted"],
      ["runner", "Runner deleted"],
    ] as const) {
      const html = renderToStaticMarkup(
        <EntityLink href="#/pools/pool-a" deleted={deleted}>
          pool-a
        </EntityLink>,
      );
      hides(html, "<a", "href=");
      shows(html, `data-hint="${tip}"`, `data-deleted="${deleted}"`);
      // Assistive technology reads the tip as the label's description.
      expect(html).toMatch(/data-deleted="[^"]+"[^>]*aria-describedby="[^"]+"/);
      expect(html).toContain(`>${tip}</span>`);
    }
  });

  test("a danger card sets itself apart with the danger border", () => {
    const html = renderToStaticMarkup(
      <Card tone="danger">
        <CardTitle>Danger zone</CardTitle>
      </Card>,
    );
    shows(html, 'data-tone="danger"', "border border-[var(--danger)]");
    hides(html, "border-[var(--border)]");
  });

  test("cards pad their content, stat values follow the label, and table rows stay compact", () => {
    const card = renderToStaticMarkup(
      <Card>
        <CardTitle>Pool activity</CardTitle>
      </Card>,
    );
    shows(card, "p-[var(--panel-space)]", "border border-[var(--border)]");
    shows(card, "gap-[var(--space-3)]");

    const stat = renderToStaticMarkup(<StatCard label="Busy" value={2} />);
    hides(stat, "mt-auto", "min-h-");

    const table = renderToStaticMarkup(
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Pool</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow>
            <TableCell>
              Build #4<small>acme/app</small>
            </TableCell>
          </TableRow>
        </TableBody>
      </Table>,
    );
    expect(table.match(/py-1\.5/g)).toHaveLength(2);
    expect(table).not.toContain("py-2.5");
    expect(table).toContain("[&amp;_small]:text-[var(--muted)]");
  });

  test("KPI tiles use the tile surface, which cards and dialogs inset", () => {
    expect(
      classList(
        renderToStaticMarkup(<StatCard label="Busy" value={2} />),
        /<div[^>]*data-slot="stat-card"[^>]*>/,
      ),
    ).toContain("bg-[var(--tile)]");
    // Linked tiles shade relative to the tile itself, so hover shows at any level.
    const linked = classList(
      renderToStaticMarkup(<StatCard label="Busy" value={2} href="#/fleet" />),
      /<a[^>]*data-slot="stat-card"[^>]*>|<div[^>]*data-slot="stat-card"[^>]*>/,
    );
    shows(linked, "hover:bg-[color-mix(in_srgb,var(--tile)_92%,var(--ink))]");
    hides(linked, "hover:bg-[var(--paper)]");
    expect(
      renderToStaticMarkup(
        <Card>
          <CardContent>
            <StatCard label="Busy" value={2} />
          </CardContent>
        </Card>,
      ),
    ).toMatch(/<section[^>]*class="[^"]*\[--tile:var\(--surface\)\]/);
    expect(renderToStaticMarkup(<NativeDialog aria-label="Dialog" />)).toMatch(
      /<dialog[^>]*\[--tile:var\(--surface\)\][^>]* aria-label="Dialog"/,
    );
  });

  test("nested panels share the bordered tile surface, inset inside a card", () => {
    const panel = classList(
      renderToStaticMarkup(<Panel>CPU 2 of 4</Panel>),
      /<div[^>]*data-slot="panel"[^>]*>/,
    );
    shows(panel, "rounded-[var(--radius)]", "border", "border-[var(--border)]");
    shows(panel, "bg-[var(--tile)]");
    hides(panel, "bg-[var(--surface)]", "bg-[var(--paper)]");
    expect(
      renderToStaticMarkup(
        <Card>
          <CardContent>
            <Panel>CPU 2 of 4</Panel>
          </CardContent>
        </Card>,
      ),
    ).toMatch(
      /<section[^>]*\[--tile:var\(--surface\)\][^>]*>.*data-slot="panel"/s,
    );
  });

  test("group table rows shade a parent row; plain rows keep the table background", () => {
    const html = renderToStaticMarkup(
      <Table>
        <TableBody>
          <TableRow variant="group">
            <TableCell>Pool A</TableCell>
          </TableRow>
          <TableRow>
            <TableCell>Standard</TableCell>
          </TableRow>
        </TableBody>
      </Table>,
    );
    const [group, child] = html.match(/<tr[^>]*>/g) ?? [];
    expect(group).toContain('data-variant="group"');
    expect(group).toMatch(/class="[^"]*(?:^|\s)bg-\[var\(--surface\)\]/);
    expect(child).not.toContain("data-variant");
    expect(child).not.toMatch(/class="(?:[^"]*\s)?bg-\[/);
  });

  test("selects match button height and radius with an inset chevron, and short fields keep a content width", () => {
    const select = renderToStaticMarkup(
      <NativeSelect>
        <option>All pools</option>
      </NativeSelect>,
    );
    const button = renderToStaticMarkup(<Button>Apply</Button>);
    for (const shared of ["min-h-9", "rounded-md"]) {
      expect(select).toContain(shared);
      expect(button).toContain(shared);
    }
    shows(select, "appearance-none", "pr-8", "w-fit");
    const compact = renderToStaticMarkup(
      <NativeSelect variant="compact">
        <option>1</option>
      </NativeSelect>,
    );
    expect(compact).toContain("min-h-8");
    expect(renderToStaticMarkup(<Button size="sm">More</Button>)).toContain(
      "min-h-8",
    );

    expect(renderToStaticMarkup(<Input type="number" />)).toContain("max-w-40");
    expect(renderToStaticMarkup(<Input />)).toContain("max-w-md");
    expect(renderToStaticMarkup(<Input type="range" />)).not.toContain(
      "max-w-",
    );
  });

  test("FormSection, FormField, and form controls render with labels, help tips, and validation errors", () => {
    const html = renderToStaticMarkup(
      <FormSection
        title="Scaling"
        help="Control how many runners stay warm."
        footer={
          <Button variant="default" size="sm" type="submit">
            Save
          </Button>
        }
      >
        <FormField
          label="Maximum runners"
          htmlFor="max-runners"
          help="Limit the number of runners."
          error="Must be at least 1"
        >
          <Input id="max-runners" type="number" aria-invalid="true" />
        </FormField>
        <FormField label="Notes" htmlFor="pool-notes">
          <Textarea id="pool-notes" rows={2} />
        </FormField>
        <FormField label="Region" htmlFor="pool-region">
          <NativeSelect id="pool-region" defaultValue="DE">
            <option value="DE">Frankfurt</option>
          </NativeSelect>
        </FormField>
        <div className="flex items-center gap-3">
          <Label htmlFor="auto-scale">Scale to zero</Label>
          <Switch id="auto-scale" defaultChecked />
          <Checkbox id="allow-spot" defaultChecked />
        </div>
        <Select defaultValue="queue">
          <SelectTrigger aria-label="Scaling mode">
            <SelectValue placeholder="Choose mode" />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              <SelectLabel>Modes</SelectLabel>
              <SelectItem value="queue">Queue</SelectItem>
              <SelectSeparator />
              <SelectItem value="fixed">Fixed</SelectItem>
            </SelectGroup>
          </SelectContent>
        </Select>
      </FormSection>,
    );

    shows(html, 'data-slot="form-section"', "Must be at least 1");
    expect(html).toMatch(
      /<button[^>]*type="button"[^>]*aria-label="Maximum runners help"[^>]*><svg/,
    );
    shows(html, 'id="max-runners-help">Limit the number of runners.</span>');
    shows(html, 'data-slot="input"', 'data-slot="textarea"');
    shows(html, 'data-slot="native-select"', 'data-slot="switch"');
    shows(html, 'data-state="checked"', 'data-slot="checkbox"');
    shows(html, 'data-slot="select-trigger"');
  });

  test("empty status alerts stay mounted without an empty box", () => {
    const html = renderToStaticMarkup(<Alert>{""}</Alert>);
    shows(html, 'role="status"', 'class="sr-only"');
    expect(renderToStaticMarkup(<Alert>Saved</Alert>)).not.toContain("sr-only");
  });

  test("quiet alerts and labelled outline actions use distinct tones", () => {
    const html = renderToStaticMarkup(
      <>
        <Alert
          tone="neutral"
          badge="Info"
          actions={<Button variant="accent-outline">Acknowledge</Button>}
        >
          Notice
        </Alert>
        <Alert
          tone="muted"
          badge="Resolved"
          actions={<Button variant="destructive-outline">Dismiss</Button>}
        >
          Past event
        </Alert>
      </>,
    );
    shows(html, 'data-tone="neutral"', 'data-tone="muted"');
    shows(html, "border-[var(--accent-border)]", "border-[var(--danger)]");
  });

  test("Radix overlays, tabs, alerts, breadcrumb, skeleton, and card subcomponents render cleanly", () => {
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <Card>
          <CardHeader>
            <CardTitle>Release</CardTitle>
          </CardHeader>
          <CardContent>
            <Breadcrumb>
              <BreadcrumbList>
                <BreadcrumbItem>
                  <BreadcrumbLink href="#/fleet">Fleet</BreadcrumbLink>
                </BreadcrumbItem>
                <BreadcrumbSeparator />
                <BreadcrumbItem>
                  <BreadcrumbPage>Runners</BreadcrumbPage>
                </BreadcrumbItem>
              </BreadcrumbList>
            </Breadcrumb>
            <Alert
              tone="critical"
              badge="Critical"
              time="2m ago"
              actions={<Button variant="outline">Retry</Button>}
            >
              <AlertTitle>Save failed</AlertTitle>
              <AlertDescription>Upgrade smoke not configured.</AlertDescription>
            </Alert>
            <EmptyState
              message="No recent events"
              reason="Activity will appear here as pools run jobs."
            />
            <UnavailableState
              message="Queue data unavailable"
              reason="Token missing scope."
            />
            <Tabs defaultValue="live">
              <TabsList>
                <TabsTrigger value="live">Live</TabsTrigger>
                <TabsTrigger value="failed">Failed</TabsTrigger>
              </TabsList>
              <TabsContent value="live">Live jobs</TabsContent>
              <TabsContent value="failed">Failed jobs</TabsContent>
            </Tabs>
            <Dialog>
              <DialogTrigger asChild>
                <Button variant="outline">Open dialog</Button>
              </DialogTrigger>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>Confirm</DialogTitle>
                  <DialogDescription>Proceed?</DialogDescription>
                </DialogHeader>
                <DialogFooter>
                  <Button variant="default">Confirm</Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
            <Sheet>
              <SheetTrigger asChild>
                <Button variant="outline">Open sheet</Button>
              </SheetTrigger>
              <SheetContent side="right">
                <SheetHeader>
                  <SheetTitle>Filters</SheetTitle>
                  <SheetDescription>Narrow results</SheetDescription>
                </SheetHeader>
                <SheetFooter>
                  <Button variant="default">Apply</Button>
                </SheetFooter>
              </SheetContent>
            </Sheet>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" aria-label="More">
                  …
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent>
                <DropdownMenuLabel>Actions</DropdownMenuLabel>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive">
                  Delete
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="outline" size="lg">
                  Hover
                </Button>
              </TooltipTrigger>
              <TooltipContent>Help text</TooltipContent>
            </Tooltip>
            <Skeleton className="h-4 w-24" />
            <SkeletonRows rows={2} label="Loading pools" />
          </CardContent>
          <CardFooter>
            <Button variant="default">Done</Button>
          </CardFooter>
        </Card>
      </TooltipProvider>,
    );

    shows(html, 'data-slot="card-header"', 'data-slot="card-footer"');
    shows(html, 'data-slot="breadcrumb"', 'data-slot="alert"', 'role="alert"');
    shows(html, 'data-slot="tabs"', "Live jobs", 'data-slot="skeleton-rows"');
  });

  test("SidebarNav renders groups and skips empty groups", () => {
    const html = renderToStaticMarkup(
      <SidebarNav
        groups={[
          {
            id: "overview",
            label: "Overview",
            items: [
              {
                id: "fleet",
                label: "Fleet",
                href: "#/fleet",
                icon: "fleet",
                current: "page",
              },
              {
                id: "runners",
                label: "Runners",
                href: "#/runners",
                icon: "runners",
              },
            ],
          },
          { id: "empty", label: "Hidden", items: [] },
        ]}
      />,
    );

    shows(html, 'data-slot="sidebar-nav"', "min-[68rem]:grid");
    shows(html, 'data-group="overview"', "Overview", 'aria-current="page"');
    hides(html, "Hidden");
  });

  test("SidebarNav tree opens the branches around the current item and marks the path", () => {
    const [closed] = poolsNavTree(null);
    expect(sidebarNavCurrentBranches(closed.items)).toEqual([]);
    const collapsed = renderToStaticMarkup(
      <SidebarNav groups={poolsNavTree(null)} />,
    );
    // Pools stays a link to the list, with its own toggle for the tree.
    expect(collapsed).toMatch(
      /<a href="#\/pools" data-section="pools" class="[^"]*"><svg[^]*?<span[^>]*>Pools<\/span><\/a><button type="button" aria-expanded="false" aria-controls="([^"]+)-pools" aria-label="Pools submenu"/,
    );
    expect(collapsed).toMatch(/<ul id="[^"]+-pools" hidden=""/);
    expect(collapsed.match(/<ul [^>]*hidden=""/g)).toHaveLength(3);

    const groups = poolsNavTree({ pool: "beta", page: "jobs" });
    expect(sidebarNavCurrentBranches(groups[0].items)).toEqual([
      "pools",
      "pool:beta",
    ]);
    const html = renderToStaticMarkup(<SidebarNav groups={groups} />);
    expect(html).toContain('aria-expanded="true" aria-controls');
    expect(html).toMatch(
      /<button type="button" data-section="pool:beta" data-current="true" aria-expanded="true" aria-controls="[^"]+-pool:beta" class="[^"]*font-semibold text-\[var\(--sidebar-ink\)\][^"]*">/,
    );
    expect(html).toMatch(
      /<button type="button" data-section="pool:alpha" aria-expanded="false" aria-controls="[^"]+-pool:alpha"/,
    );
    expect(html).toMatch(
      /<a href="#\/pools\/beta\/jobs" data-section="pool:beta:jobs" aria-current="page" class="[^"]*bg-\[var\(--sidebar-active-bg\)\][^"]*">/,
    );
    // The open Pools branch marks the path; only the current page takes the active fill.
    expect(html).toMatch(
      /<a href="#\/pools" data-section="pools" aria-current="location" class="[^"]*font-semibold text-\[var\(--sidebar-ink\)\][^"]*">/,
    );
    expect(html.match(/bg-\[var\(--sidebar-active-bg\)\]/g)).toHaveLength(1);
    expect(html.match(/<ul [^>]*hidden=""/g)).toHaveLength(1);
  });

  test("SidebarNav keeps manual toggles only until the next navigation", () => {
    let state: SidebarNavExpansion = { expanded: new Set(), revealed: "" };
    const navigate = (route: string, ...ids: string[]) => {
      state = sidebarNavExpansion(state, { type: "reveal", route, ids });
      return [...state.expanded];
    };
    const pool = ["pools", "pool:alpha"];
    navigate("#/pools/alpha/settings/scaling", ...pool);
    state = sidebarNavExpansion(state, { type: "toggle", id: "pool:beta" });
    state = sidebarNavExpansion(state, { type: "toggle", id: "pool:alpha" });
    expect(navigate("#/pools/alpha/settings/scaling", ...pool)).toEqual([
      "pools",
      "pool:beta",
    ]);
    expect(navigate("#/pools/alpha/settings/routing", ...pool)).toEqual(pool);
    expect(navigate("#/pools/beta", "pools", "pool:beta")).toEqual([
      "pools",
      "pool:beta",
    ]);
    expect(navigate("#/pools", "pools")).toEqual(["pools"]);
    state = sidebarNavExpansion(state, { type: "toggle", id: "pools" });
    expect(state.expanded.has("pools")).toBe(false);
    for (const route of ["#/fleet", "#/usage"]) {
      navigate("#/pools/alpha", ...pool);
      expect(navigate(route)).toEqual([]);
    }
  });

  test("toast placement follows the focused modal and falls back to the open native or Radix dialog", () => {
    const outer = {} as Element;
    const nested = {} as Element;
    for (const selector of [
      "dialog[open]",
      '[role="dialog"][data-state="open"]',
      '[role="alertdialog"][data-state="open"]',
    ]) {
      const doc = {
        querySelector: (selectors: string) =>
          selectors.includes(selector) ? outer : null,
      };
      expect(activeToastDialog(doc)).toBe(outer);
      expect(
        activeToastDialog({
          ...doc,
          activeElement: {
            closest: (selectors: string) =>
              selectors.includes(selector) ? nested : null,
          } as Element,
        }),
      ).toBe(nested);
    }
    expect(activeToastDialog({ querySelector: () => null })).toBeNull();
  });

  test("toast store enqueues, bounds, dismisses, and Toaster renders overlay notifications", () => {
    const firstId = toast.error(
      "Could not save release",
      "Set BK_BUNNY_UPGRADE_SMOKE_PIPELINE first.",
    );
    const secondId = toast.success("Pool saved");
    expect(getToastSnapshot()).toHaveLength(2);

    const html = renderToStaticMarkup(<Toaster />);
    shows(html, 'data-slot="toast-viewport"', 'title="Dismiss notification"');
    shows(html, "Could not save release");
    shows(html, "Set BK_BUNNY_UPGRADE_SMOKE_PIPELINE first.");
    shows(html, 'data-tone="critical"', "Pool saved");

    dismissToast(firstId);
    expect(getToastSnapshot().map((item) => item.id)).toEqual([secondId]);

    for (let i = 0; i < 8; i += 1) {
      toast.info(`Message ${i}`);
    }
    expect(getToastSnapshot()).toHaveLength(5);

    // Critical save errors are retained when later info toasts arrive.
    clearToasts();
    const errorId = toast.error("Save failed", "Conflict on pool revision.");
    for (let i = 0; i < 6; i += 1) {
      toast.info(`Background notice ${i}`);
    }
    expect(getToastSnapshot()).toHaveLength(5);
    expect(getToastSnapshot().some((item) => item.id === errorId)).toBe(true);

    // Escape dismisses a toast only when unhandled and no dialog is open.
    const noDialogDoc = { querySelector: () => null };
    const openDialogDoc = { querySelector: () => ({}) as Element };
    for (const [name, key, defaultPrevented, doc, dismisses] of [
      ["Escape", "Escape", false, noDialogDoc, true],
      ["handled Escape", "Escape", true, noDialogDoc, false],
      ["Escape with an open dialog", "Escape", false, openDialogDoc, false],
      ["Enter", "Enter", false, noDialogDoc, false],
    ] as const)
      expect(
        shouldDismissToastOnEscape({ key, defaultPrevented }, doc),
        name,
      ).toBe(dismisses);

    clearToasts();
    expect(getToastSnapshot()).toHaveLength(0);
  });
});

const renderTimeline = (span: number | null) =>
  renderToStaticMarkup(
    <PhaseTimeline
      label="Example"
      origin={100}
      span={span}
      phases={[
        { label: "Wait", start: 110, duration: 20, tone: "info" },
        { label: "Missing", start: null, duration: 20, tone: "info" },
        { label: "Invalid", start: 140, duration: -5, tone: "info" },
      ]}
    />,
  );
test("CopyButton copies its value and reports blocked clipboards", async () => {
  const html = renderToStaticMarkup(
    <CopyButton value="https://ci.example.org/cb" label="Copy callback URL" />,
  );
  shows(html, 'data-slot="copy-button"', 'aria-label="Copy callback URL"');
  shows(html, 'type="button"', "<span>Copy</span>");
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const written: string[] = [];
  try {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (text: string) => {
            if (text === "blocked") throw new Error("denied");
            written.push(text);
          },
        },
      },
    });
    expect(await copyToClipboard("https://ci.example.org/cb")).toBe(true);
    expect(written).toEqual(["https://ci.example.org/cb"]);
    expect(await copyToClipboard("blocked")).toBe(false);
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {},
    });
    expect(await copyToClipboard("anything")).toBe(false);
    // A blocked clipboard is reported, not silent.
    expect(copyButtonState("Copy callback URL", false)).toEqual({
      text: "Copy failed",
      name: "Copy failed: Copy callback URL. The browser blocked the clipboard, so select the text instead",
      icon: "copy",
    });
    expect(copyButtonState("Copy callback URL", true).text).toBe("Copied");
    expect(copyButtonState("Copy callback URL", null).name).toBe(
      "Copy callback URL",
    );
  } finally {
    if (original) Object.defineProperty(globalThis, "navigator", original);
  }
});

test("phase timeline shares one origin and excludes invalid intervals", () => {
  const html = renderTimeline(40);
  shows(html, 'aria-label="Example"', 'x="25%" width="50%"');
  expect(html.match(/<rect/g)).toHaveLength(1);
  for (const span of [0, null, NaN])
    expect(renderTimeline(span)).not.toContain("<svg");
});
