import { useRef, useState } from "react";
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
import {
  ActionButton,
  Alert,
  Button,
  Checkbox,
  DataTable,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  FormField,
  Input,
  Label,
  MissingDash,
  NativeSelect,
  PageHeader,
  PageShell,
  SkeletonRows,
  StatusBadge,
  TechnicalDetails,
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
};

export function ReleaseTechnicalDetails({
  row: { pool, access, pending, reduced, change },
  drafts,
  onReduced,
  onClose,
}: {
  row: ReleaseRow;
  drafts: Drafts;
  onReduced: (value: boolean) => void;
  onClose: () => void;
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
    <div id={`release-details-${id}`} className="min-w-0 wrap-anywhere">
      <TechnicalDetails
        label={`Technical details · ${id}`}
        open
        onOpenChange={onClose}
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
      >
        {access.upgrade && (
          <form
            className="mt-4 grid min-w-0 gap-3"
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
      </TechnicalDetails>
    </div>
  );
}

function ReleaseActions({
  row: { pool, access, pending, reduced, change },
  selected,
  open,
}: {
  row: ReleaseRow;
  selected: VersionPin | undefined;
  open: () => void;
}) {
  const { poolId, previous } = pool;
  const focusDetails = useRef(false);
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
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            id={`release-menu-${poolId}`}
            size="sm"
            aria-label={`More for pool ${poolId}`}
          >
            More
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          onCloseAutoFocus={(event) => {
            if (!focusDetails.current) return;
            focusDetails.current = false;
            event.preventDefault();
            const trigger = document
              .getElementById(`release-details-${poolId}`)
              ?.querySelector("button");
            trigger?.focus();
            trigger?.scrollIntoView({ block: "nearest" });
          }}
        >
          <DropdownMenuItem
            onSelect={() => {
              focusDetails.current = true;
              open();
            }}
          >
            Technical details
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function VersionStatus({ pool }: { pool: PoolReleaseView }) {
  const status = releaseStatus(pool);
  const { tone, label } = releaseStatuses[status];
  const updated = pool.runners - pool.outdated;
  return (
    <StatusBadge tone={tone}>
      {status === "updating"
        ? `${label} · ${updated} of ${pool.runners} runners`
        : label}
    </StatusBadge>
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
  showDetails: (id: string) => void,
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
          open={() => showDetails(row.pool.poolId)}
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
  retry,
  messages = "",
  loadFailed = false,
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
  retry?: () => void;
  messages?: string;
  loadFailed?: boolean;
  uncertain?: boolean;
}) {
  const [query, setQuery] = useState(initialQuery);
  const [filter, setFilter] = useState(initialFilter);
  const [details, setDetails] = useState<string[]>([]);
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
  const columns = releaseColumns(rows, selected, choose, (id) => {
    if (!details.includes(id)) setDetails([...details, id]);
  });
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
          <DataTable
            caption="Runner versions by pool"
            columns={columns}
            rows={rows}
            rowKey={(row) => row.pool.poolId}
            empty={
              view.pools.length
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
                  }
            }
          />
          {rows
            .filter(({ pool }) => details.includes(pool.poolId))
            .map((row) => (
              <ReleaseTechnicalDetails
                key={`${row.pool.poolId}:${row.pool.revision}`}
                row={row}
                drafts={drafts ?? localDrafts}
                onReduced={(reduced) => choose(row.pool, { reduced })}
                onClose={() => {
                  setDetails(details.filter((id) => id !== row.pool.poolId));
                  document
                    .getElementById(`release-menu-${row.pool.poolId}`)
                    ?.focus();
                }}
              />
            ))}
        </>
      )}
    </PageShell>
  );
}
/** Preserve pending writes across display refreshes within the same access lifetime. */
export function createReleases(container: HTMLElement) {
  const root = createRoot(container);
  let session: EditorSession | null = null;
  let accessGeneration = 0;
  let request = 0;
  let loadedAt = 0;
  let view: ReleasesView | null = null;
  const pending = new Set<string>();
  const unconfirmed = new Set<string>();
  const drafts: Drafts = new Map();
  let changeStatus = "";
  let loadFailed = false;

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
        messages={messages.join(" ")}
        uncertain={unconfirmed.size > 0}
        retry={() => void load(true)}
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
    )
      await load(true);
    if (accessGeneration !== generation) return;
    pending.delete(id);
    render();
  }

  async function load(force = false, progress = false): Promise<void> {
    const current = ++request;
    loadedAt = Date.now();
    const mode = progress ? "progress" : "discover";
    const queryKey = [
      "manager-releases",
      "table",
      accessGeneration,
      mode,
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
          fetchJson<ReleasesView>(`/v1/releases?${mode}=1`, signal),
      });
      if (current !== request) return;
      const editor = session;
      if (!editor) return;
      latest.pools = latest.pools.filter((pool) =>
        poolCapabilities(editor, pool.poolId).includes("view-policy"),
      );
      if (progress && view) {
        // Keep registry data only while the pool and its smoke prerequisites match.
        const previous = new Map(view.pools.map((pool) => [pool.poolId, pool]));
        for (const pool of latest.pools) {
          const old = previous.get(pool.poolId);
          if (
            !old ||
            pool.revision !== old.revision ||
            (!old.runners && pool.runners) ||
            latest.upgradeSmokeConfigured !== view.upgradeSmokeConfigured
          )
            return load(true);
          Object.assign(pool, {
            versions: old.versions,
            discoveryError: old.discoveryError,
            smokeError: old.smokeError,
            upgradeAvailable: old.upgradeAvailable,
          });
        }
      }
      if (latest.upgradeSmokeConfigured === false)
        for (const pool of latest.pools)
          if (pool.runners && pool.digest)
            pool.smokeError = "upgrade-smoke-not-configured";
      view = latest;
      loadFailed = false;
    } catch {
      if (current !== request) return;
      loadFailed = true;
    }
    render();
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
      void load();
    },
    hide() {
      accessGeneration++;
      request++;
      session = null;
      view = null;
      pending.clear();
      unconfirmed.clear();
      drafts.clear();
      changeStatus = "";
      loadFailed = false;
      container.hidden = true;
      queries.removeQueries({ queryKey: ["manager-releases", "table"] });
      root.render(null);
    },
    refresh: () => {
      if (!container.hidden) void load(true);
    },
    poll: () => {
      const editing =
        container.contains(document.activeElement) ||
        container.querySelector("input:checked") !== null;
      if (!container.hidden && !editing && Date.now() - loadedAt >= 60_000)
        void load(false, view !== null);
    },
  };
}
