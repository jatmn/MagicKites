import { Fragment, useState } from "react";
import { createRoot } from "react-dom/client";
import { dashboardHref } from "./dashboard-navigation.ts";
import { fetchJson, queries } from "./queries.ts";
import { send, poolCapabilities, type EditorSession } from "./settings.ts";
import {
  filterPoolReleases,
  releaseStatus,
  releaseStatuses,
  releaseWarnings,
  replacementBlocked,
  samePin,
  type PoolReleaseFilter,
  type PoolReleaseView,
  type ReleasesView,
  type VersionPin,
} from "./releases-model.ts";
import { RolloutActions, RolloutState } from "./rollout-status.tsx";
import {
  ActionButton,
  Alert,
  Button,
  Checkbox,
  DetailList,
  EmptyState,
  FormField,
  Input,
  Label,
  MissingDash,
  NativeSelect,
  PageHeader,
  PageShell,
  SkeletonRows,
  StatusBadge,
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  UnavailableState,
  type DataTableColumn,
} from "./ui/index.ts";

type Change = (
  pool: PoolReleaseView,
  version: string,
  digest: string,
  reducedCapacity: boolean,
  verb: string,
) => void;
type Drafts = Map<string, VersionPin>;

function releaseAccess(pool: PoolReleaseView, capabilities: readonly string[]) {
  const canChange =
    !!pool.digest && capabilities.includes("change-pool-release");
  return {
    upgrade: canChange && capabilities.includes("upgrade"),
    rollback: canChange && capabilities.includes("rollback"),
    overview: capabilities.includes("view-status"),
  };
}

type ReleaseRow = {
  pool: PoolReleaseView;
  access: ReturnType<typeof releaseAccess>;
  pending: boolean;
  reduced: boolean;
  change: Change;
  session?: EditorSession | undefined;
  onRetried?: (() => void) | undefined;
};

/** A pool's digests and manual pin, shown in the detail row directly beneath the pool's row. */
export function ReleaseTechnicalDetails({
  row: { pool, access, pending, reduced, change },
  drafts,
  onReduced,
}: {
  row: ReleaseRow;
  drafts: Drafts;
  onReduced: (value: boolean) => void;
}) {
  const id = pool.poolId;
  const [pin, setPin] = useState(
    () =>
      drafts.get(id) ?? { version: pool.version, digest: pool.digest ?? "" },
  );
  function edit(next: VersionPin) {
    drafts.set(id, next);
    setPin(next);
  }
  const digest = pin.digest.trim();
  const version = pin.version.trim();
  const rollback = samePin(pool.previous, { version, digest });
  return (
    <div
      data-slot="release-details"
      className="grid min-w-0 gap-3 py-2 wrap-anywhere"
    >
      <DetailList
        items={[
          { label: "Current digest", value: pool.digest ?? "—" },
          ...(pool.previous
            ? [
                { label: "Previous version", value: pool.previous.version },
                { label: "Previous digest", value: pool.previous.digest },
                {
                  label: "Rollback capacity",
                  value: pool.reducedCapacity
                    ? "One fewer runner allowed"
                    : "Create first",
                },
              ]
            : []),
        ]}
      />
      {access.upgrade && (
        <form
          className="grid min-w-0 gap-3"
          aria-label={`Set the version for pool ${id}`}
          onSubmit={(event) => {
            event.preventDefault();
            change(
              pool,
              version,
              digest,
              rollback ? pool.reducedCapacity : reduced,
              rollback ? "Roll back" : "Move",
            );
          }}
        >
          <div className="grid min-w-0 gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,3fr)]">
            <FormField htmlFor={`version-${id}`} label="Version">
              <Input
                id={`version-${id}`}
                name="version"
                required
                maxLength={128}
                value={pin.version}
                onChange={(event) =>
                  edit({ ...pin, version: event.target.value })
                }
              />
            </FormField>
            <FormField
              htmlFor={`digest-${id}`}
              label="Image ID (digest), Linux AMD64"
              help="For images outside the list, use the exact Linux AMD64 digest from your registry."
            >
              <Input
                id={`digest-${id}`}
                name="digest"
                required
                maxLength={71}
                pattern="sha256:[0-9a-f]{64}"
                aria-describedby={`digest-${id}-help`}
                value={pin.digest}
                onChange={(event) =>
                  edit({ ...pin, digest: event.target.value })
                }
              />
            </FormField>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Label>
              <Checkbox
                checked={reduced}
                onCheckedChange={(value) => onReduced(value === true)}
              />
              Allow one fewer runner during updates
            </Label>
            <ActionButton
              disabled={
                pending ||
                (rollback && !access.rollback) ||
                replacementBlocked(pool, digest)
              }
              icon="save"
              type="submit"
              variant="default"
            >
              Set version
            </ActionButton>
          </div>
        </form>
      )}
    </div>
  );
}

function ReleaseActions({
  row: { pool, access, pending, reduced, change, session, onRetried },
  selected,
  detailsOpen,
  toggleDetails,
}: {
  row: ReleaseRow;
  selected: VersionPin | undefined;
  detailsOpen: boolean;
  toggleDetails: () => void;
}) {
  const { poolId, previous } = pool;
  return (
    <div
      className="flex flex-wrap items-center gap-2 whitespace-nowrap"
      onFocus={(event) => {
        if (event.target.matches(":focus-visible"))
          event.target.scrollIntoView({ block: "nearest", inline: "nearest" });
      }}
    >
      {access.upgrade &&
        selected &&
        !samePin(selected, pool) &&
        !samePin(previous, selected) && (
          <ActionButton
            icon="upgrade"
            variant="default"
            size="sm"
            disabled={pending || replacementBlocked(pool, selected.digest)}
            onClick={() =>
              change(pool, selected.version, selected.digest, reduced, "Update")
            }
          >
            Update
          </ActionButton>
        )}
      {access.rollback && previous && (
        <ActionButton
          icon="undo"
          size="sm"
          variant="outline"
          tooltip={`Roll back to ${previous.version}`}
          disabled={pending || replacementBlocked(pool, previous.digest)}
          onClick={() =>
            change(
              pool,
              previous.version,
              previous.digest,
              pool.reducedCapacity,
              "Roll back",
            )
          }
        >
          Roll back
        </ActionButton>
      )}
      {pool.outdated > 0 && pool.rollout && (
        <RolloutActions
          poolId={poolId}
          revision={pool.revision}
          rollout={pool.rollout}
          session={session}
          onSubmitted={onRetried}
        />
      )}
      <Button
        id={`release-details-button-${poolId}`}
        size="sm"
        aria-label={`Technical details for pool ${poolId}`}
        aria-expanded={detailsOpen}
        aria-controls={detailsOpen ? `release-details-${poolId}` : undefined}
        onClick={toggleDetails}
      >
        Technical details
      </Button>
    </div>
  );
}

function VersionStatus({ pool }: { pool: PoolReleaseView }) {
  const status = releaseStatus(pool);
  const { tone, label } = releaseStatuses[status];
  const total = pool.runners || pool.rollout?.runners || 0;
  const updated = pool.runners - pool.outdated;
  const badge = (
    <StatusBadge tone={tone}>
      {status === "updating"
        ? `${label} · ${updated} of ${total} runners`
        : label}
    </StatusBadge>
  );
  if (status !== "updating" || !pool.rollout) return badge;
  return (
    <span className="grid justify-items-start gap-1">
      {badge}
      <RolloutState rollout={pool.rollout} />
    </span>
  );
}

type Choice = {
  revision: number;
  selected?: VersionPin | undefined;
  reduced: boolean;
};

function releaseColumns(
  rows: ReleaseRow[],
  selected: (pool: PoolReleaseView) => VersionPin | undefined,
  choose: (pool: PoolReleaseView, values: Partial<Choice>) => void,
  detailsOpen: (id: string) => boolean,
  toggleDetails: (id: string) => void,
  discoveryFailed: boolean,
): DataTableColumn<ReleaseRow>[] {
  return [
    {
      id: "pool",
      header: "Pool",
      cellClassName: "wrap-anywhere",
      cell: ({ pool, access }) =>
        access.overview ? (
          <a href={dashboardHref({ section: "pools", poolId: pool.poolId })}>
            {pool.poolId}
          </a>
        ) : (
          pool.poolId
        ),
    },
    {
      id: "state",
      header: "State",
      cell: ({ pool }) => (
        <StatusBadge tone={pool.powerOff ? "inactive" : "active"}>
          {pool.powerOff ? (pool.runners ? "Shutting down" : "Off") : "On"}
        </StatusBadge>
      ),
    },
    {
      id: "current",
      header: "Current version",
      cellClassName: "wrap-anywhere",
      cell: ({ pool }) =>
        pool.digest ? (
          pool.version
        ) : (
          <MissingDash reason="Pin a runner image" />
        ),
    },
    {
      id: "newest",
      header: "Newest version",
      cellClassName: "wrap-anywhere",
      cell: ({ pool }) =>
        !pool.discoveryError && pool.versions?.[0] ? (
          <span className="wrap-anywhere whitespace-normal">
            {pool.versions[0].version}
          </span>
        ) : pool.digest && !pool.discoveryError && !pool.versions ? (
          <MissingDash
            reason={
              discoveryFailed
                ? "Couldn’t check the registry for versions"
                : "Checking the registry for versions"
            }
          />
        ) : (
          <MissingDash reason="Newest version could not be verified" />
        ),
    },
    {
      id: "status",
      header: "Status",
      cell: ({ pool }) => <VersionStatus pool={pool} />,
    },
    ...(rows.some((row) => row.access.upgrade && row.pool.versions?.length)
      ? [
          {
            id: "version",
            header: "Version",
            cell: ({ pool, access }: ReleaseRow) =>
              access.upgrade && pool.versions?.length ? (
                <div className="grid w-48 grid-cols-1">
                  <NativeSelect
                    onFocus={(event) =>
                      event.currentTarget.scrollIntoView({
                        block: "nearest",
                        inline: "nearest",
                      })
                    }
                    aria-label={`Version for pool ${pool.poolId}`}
                    value={selected(pool)?.version ?? ""}
                    onChange={(event) =>
                      choose(pool, {
                        selected: pool.versions?.find(
                          (pin) => pin.version === event.target.value,
                        ),
                      })
                    }
                  >
                    {!selected(pool) && (
                      <option value="" disabled>
                        Choose version
                      </option>
                    )}
                    {pool.versions.map((pin) => (
                      <option
                        key={pin.version}
                        value={pin.version}
                        disabled={
                          samePin(pool.previous, pin) && !access.rollback
                        }
                      >
                        {pin.version}
                        {samePin(pin, pool)
                          ? " (current)"
                          : samePin(pool.previous, pin)
                            ? " (rollback)"
                            : pin.version === pool.version
                              ? " (new image)"
                              : ""}
                      </option>
                    ))}
                  </NativeSelect>
                </div>
              ) : null,
          },
        ]
      : []),
    {
      id: "actions",
      header: "Actions",
      cell: (row) => (
        <ReleaseActions
          row={row}
          selected={selected(row.pool)}
          detailsOpen={detailsOpen(row.pool.poolId)}
          toggleDetails={() => toggleDetails(row.pool.poolId)}
        />
      ),
    },
  ];
}

export function ReleaseDetails({
  view,
  capabilities,
  session,
  change,
  drafts,
  pending,
  initialQuery = "",
  initialFilter = "all",
  initialDetails,
  retry,
  onRetried,
  messages = "",
  loadFailed = false,
  discoveryFailed = false,
  uncertain = false,
}: {
  view: ReleasesView | null;
  capabilities: string[];
  session?: EditorSession | undefined;
  change: Change;
  drafts?: Drafts;
  pending?: ReadonlySet<string>;
  initialQuery?: string;
  initialFilter?: PoolReleaseFilter;
  /** Pools whose Technical details row starts open. */
  initialDetails?: string[];
  retry?: () => void;
  /** Called after a rollout retry was sent, to read the pool again. */
  onRetried?: () => void;
  messages?: string;
  loadFailed?: boolean;
  /** The last registry discovery request failed, so undiscovered versions won't arrive without a retry. */
  discoveryFailed?: boolean;
  uncertain?: boolean;
}) {
  const [query, setQuery] = useState(initialQuery);
  const [filter, setFilter] = useState(initialFilter);
  const [details, setDetails] = useState(() => initialDetails ?? []);
  const [choices, setChoices] = useState(new Map<string, Choice>());
  const [localDrafts] = useState<Drafts>(() => new Map());
  function choice(pool: PoolReleaseView): Choice {
    const saved = choices.get(pool.poolId);
    return saved?.revision === pool.revision
      ? saved
      : { revision: pool.revision, reduced: false };
  }
  function choose(pool: PoolReleaseView, values: Partial<Choice>) {
    setChoices(
      new Map(choices).set(pool.poolId, { ...choice(pool), ...values }),
    );
  }
  const rows = filterPoolReleases(view?.pools ?? [], query, filter).map(
    (pool) => ({
      pool,
      access: releaseAccess(
        pool,
        session ? poolCapabilities(session, pool.poolId) : capabilities,
      ),
      pending: pending?.has(pool.poolId) ?? false,
      reduced: choice(pool).reduced,
      change,
      session,
      onRetried,
    }),
  );
  function selected(pool: PoolReleaseView) {
    const saved = choice(pool).selected;
    if (saved) return pool.versions?.find((pin) => samePin(saved, pin));
    if (pool.discoveryError) return undefined;
    return pool.upgradeAvailable
      ? pool.versions?.[0]
      : pool.versions?.find((pin) => samePin(pin, pool));
  }
  const columns = releaseColumns(
    rows,
    selected,
    choose,
    (id) => details.includes(id),
    // The detail row follows its toggle in reading order, so focus stays on the toggle.
    (id) =>
      setDetails(
        details.includes(id)
          ? details.filter((open) => open !== id)
          : [...details, id],
      ),
    discoveryFailed,
  );
  const warnings = releaseWarnings(view?.pools ?? []);
  return (
    <PageShell
      header={
        <PageHeader
          as="h2"
          title="Releases"
          actions={
            <>
              <div className="min-w-0">
                <Input
                  id="release-search"
                  type="search"
                  placeholder="Search pools or versions"
                  aria-label="Search pools or versions"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </div>
              <NativeSelect
                aria-label="Filter by version status"
                value={filter}
                onChange={(event) =>
                  setFilter(event.target.value as PoolReleaseFilter)
                }
              >
                <option value="all">All statuses</option>
                {Object.entries(releaseStatuses).map(([id, status]) => (
                  <option key={id} value={id}>
                    {status.label}
                  </option>
                ))}
              </NativeSelect>
            </>
          }
        />
      }
    >
      <Alert tone={uncertain ? "attention" : "info"}>{messages}</Alert>
      {loadFailed && (
        <UnavailableState
          message="Couldn’t load pool versions. Check your connection and retry."
          actionLabel="Retry"
          onAction={retry}
        />
      )}
      {!view && !loadFailed && <SkeletonRows label="Loading versions" />}
      {view && discoveryFailed && (
        <UnavailableState
          message="Couldn’t check the registry for new versions. Check registry access and retry."
          actionLabel="Retry"
          onAction={retry}
        />
      )}
      {view && (
        <>
          {warnings.length > 0 && (
            <Alert
              tone="attention"
              badge="Needs attention"
              actions={
                retry && (
                  <ActionButton icon="refresh" onClick={retry}>
                    Retry
                  </ActionButton>
                )
              }
            >
              <div className="grid min-w-0 gap-1 wrap-anywhere">
                {warnings.map((line) => (
                  <span key={line}>{line}</span>
                ))}
              </div>
            </Alert>
          )}
          {rows.length === 0 ? (
            <EmptyState
              {...(view.pools.length
                ? {
                    message: "No pools match these filters.",
                    actionLabel: "Reset filters",
                    onAction: () => {
                      setQuery("");
                      setFilter("all");
                    },
                  }
                : {
                    message:
                      "No pools are visible. Ask an administrator for policy access.",
                  })}
            />
          ) : (
            <Table>
              <TableCaption className="sr-only">
                Runner versions by pool
              </TableCaption>
              <TableHeader>
                <TableRow>
                  {columns.map((column) => (
                    <TableHead key={column.id}>{column.header}</TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((row) => (
                  <Fragment key={row.pool.poolId}>
                    <TableRow>
                      {columns.map((column) => (
                        <TableCell
                          key={column.id}
                          className={column.cellClassName}
                        >
                          {column.cell(row)}
                        </TableCell>
                      ))}
                    </TableRow>
                    {details.includes(row.pool.poolId) && (
                      <TableRow
                        id={`release-details-${row.pool.poolId}`}
                        aria-label={`Technical details for pool ${row.pool.poolId}`}
                      >
                        <TableCell colSpan={columns.length}>
                          <ReleaseTechnicalDetails
                            key={row.pool.revision}
                            row={row}
                            drafts={drafts ?? localDrafts}
                            onReduced={(reduced) =>
                              choose(row.pool, { reduced })
                            }
                          />
                        </TableCell>
                      </TableRow>
                    )}
                  </Fragment>
                ))}
              </TableBody>
            </Table>
          )}
        </>
      )}
    </PageShell>
  );
}
/** A per-pool result of null clears the prerequisite. Only fall back for managers that omit the field. */
function visible(latest: ReleasesView, editor: EditorSession) {
  latest.pools = latest.pools.filter((pool) =>
    poolCapabilities(editor, pool.poolId).includes("view-policy"),
  );
  if (latest.upgradeSmokeConfigured === false)
    for (const pool of latest.pools)
      if (pool.runners && pool.digest && pool.smokeError === undefined)
        pool.smokeError = "upgrade-smoke-not-configured";
  return latest;
}

/**
 * Preserve pending writes across display refreshes within the same access lifetime. The table first shows the
 * manager's stored state and last discovery, then discovery refreshes in a second request and replaces it.
 */
export function createReleases(
  container: HTMLElement,
  makeRoot: (
    element: HTMLElement,
  ) => Pick<ReturnType<typeof createRoot>, "render"> = createRoot,
) {
  const root = makeRoot(container);
  let session: EditorSession | null = null;
  let accessGeneration = 0;
  let request = 0;
  let discovery = 0;
  let loadedAt = 0;
  let view: ReleasesView | null = null;
  const pending = new Set<string>();
  const unconfirmed = new Set<string>();
  const drafts: Drafts = new Map();
  let changeStatus = "";
  let loadFailed = false;
  let discoveryFailed = false;

  function render() {
    const messages = Array.from(
      unconfirmed,
      (id) =>
        `MagicKites didn't confirm the version change for pool ${id}. Check its version before trying again.`,
    );
    if (changeStatus) messages.push(changeStatus);
    root.render(
      <ReleaseDetails
        key={accessGeneration}
        session={session ?? undefined}
        view={view}
        capabilities={session?.capabilities.pool ?? []}
        change={(...args) => void change(...args)}
        drafts={drafts}
        pending={pending}
        loadFailed={loadFailed}
        discoveryFailed={discoveryFailed}
        messages={messages.join(" ")}
        uncertain={unconfirmed.size > 0}
        retry={() => void refresh()}
        onRetried={() => void load(true)}
      />,
    );
  }

  async function change(
    pool: PoolReleaseView,
    version: string,
    digest: string,
    reducedCapacity: boolean,
    verb: string,
  ) {
    const editor = session;
    if (
      !editor ||
      pending.has(pool.poolId) ||
      replacementBlocked(pool, digest) ||
      !window.confirm(
        `${verb} pool ${pool.poolId} to ${version}? Its runners are replaced one at a time.${reducedCapacity ? " This allows one fewer runner during replacement." : ""}`,
      )
    )
      return;
    const generation = accessGeneration;
    const id = pool.poolId;
    pending.add(id);
    changeStatus = "";
    render();
    // Edits typed while this write is pending replace the draft and outlive its success.
    const submitted = drafts.get(id);
    const response = await send(
      `/v1/pools/${encodeURIComponent(id)}/release`,
      editor,
      "PUT",
      { revision: pool.revision, version, digest, reducedCapacity },
    ).catch(() => null);
    const refusal =
      response?.status === 409
        ? ((await response.json().catch(() => null)) as {
            error?: string;
          } | null)
        : null;
    if (accessGeneration !== generation) return;
    const conflict = refusal?.error === "revision-conflict";
    if ((response?.ok || conflict) && drafts.get(id) === submitted)
      drafts.delete(id);
    if (!response) unconfirmed.add(id);
    if (response?.ok) {
      unconfirmed.delete(id);
      changeStatus = `Pool ${id} is moving to ${version}.`;
    }
    // A business-rule refusal cannot be fixed by resetting the form.
    if (
      !response ||
      response.ok ||
      conflict ||
      refusal?.error === "runner-inventory-changed"
    ) {
      await load(true);
      void discover();
    }
    if (accessGeneration !== generation) return;
    pending.delete(id);
    render();
  }

  /** The stored state and last discovery, which the manager answers without waiting on the registry. */
  async function load(force = false): Promise<void> {
    const current = ++request;
    loadedAt = Date.now();
    const queryKey = [
      "manager-releases",
      "table",
      accessGeneration,
      "stored",
    ] as const;
    try {
      // Readback after a write must start a fresh request if an earlier poll is still pending.
      if (force) {
        await queries.cancelQueries({ queryKey, exact: true });
        if (current !== request) return;
        queries.removeQueries({ queryKey, exact: true });
      }
      const latest = await queries.fetchQuery({
        queryKey,
        staleTime: force ? 0 : 30_000,
        queryFn: ({ signal }) =>
          fetchJson<ReleasesView>("/v1/releases", signal),
      });
      if (current !== request) return;
      const editor = session;
      if (!editor) return;
      visible(latest, editor);
      // The manager leaves versions out when its last discovery no longer applies, such as after a new
      // release publishes. Show that, and look the versions up again rather than keep a stale list.
      const shown = new Set(
        view?.pools.flatMap((pool) => (pool.versions ? [pool.poolId] : [])),
      );
      const dropped = latest.pools.some(
        (pool) => pool.versions === undefined && shown.has(pool.poolId),
      );
      view = latest;
      loadFailed = false;
      if (dropped) void discover();
    } catch {
      if (current !== request) return;
      // The stored view failing still lets a running discovery fill the table.
      if (!view) loadFailed = true;
    }
    render();
  }

  /** Registry discovery and smoke checks, after the stored view is on screen. */
  async function discover(): Promise<void> {
    const current = ++discovery;
    const generation = accessGeneration;
    const queryKey = [
      "manager-releases",
      "table",
      generation,
      "discover",
    ] as const;
    if (discoveryFailed) {
      discoveryFailed = false;
      render();
    }
    try {
      await queries.cancelQueries({ queryKey, exact: true });
      queries.removeQueries({ queryKey, exact: true });
      const latest = await queries.fetchQuery({
        queryKey,
        staleTime: 0,
        queryFn: ({ signal }) =>
          fetchJson<ReleasesView>("/v1/releases?discover=1", signal),
      });
      const editor = session;
      if (current !== discovery || generation !== accessGeneration || !editor)
        return;
      view = visible(latest, editor);
      loadFailed = false;
      render();
    } catch {
      // The stored view stays, with the failure shown so undiscovered versions don't look pending forever.
      if (current !== discovery || generation !== accessGeneration) return;
      discoveryFailed = true;
      render();
    }
  }

  function refresh() {
    void load(true).then(() => discover());
  }

  return {
    show(next: EditorSession) {
      session = next;
      if (!container.hidden) {
        this.poll();
        return;
      }
      container.hidden = false;
      render();
      refresh();
    },
    hide() {
      accessGeneration++;
      request++;
      discovery++;
      session = null;
      view = null;
      pending.clear();
      unconfirmed.clear();
      drafts.clear();
      changeStatus = "";
      loadFailed = false;
      discoveryFailed = false;
      container.hidden = true;
      queries.removeQueries({ queryKey: ["manager-releases", "table"] });
      root.render(null);
    },
    refresh: () => {
      if (!container.hidden) refresh();
    },
    poll: () => {
      const editing =
        container.contains(document.activeElement) ||
        container.querySelector("input:checked") !== null;
      if (!container.hidden && !editing && Date.now() - loadedAt >= 60_000)
        void load();
    },
  };
}
