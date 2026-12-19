import type { RoutingBackendId } from "../../packages/control/store/contracts.ts";
import { Textarea } from "./ui/input.tsx";
import { FieldHelp } from "./ui/form-section.tsx";
import type { DataTableColumn } from "./ui/table.tsx";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useState, type FocusEvent } from "react";
import { fetchJson, fetchResponse, queries } from "./queries.ts";
import { send, type EditorSession } from "./settings.ts";
import {
  ActionButton,
  Alert,
  Checkbox,
  DataTable,
  Disclosure,
  FormField,
  StatusMessage,
  EmptyState,
  Label,
  TechnicalDetails,
  FormSection,
  Input,
  NativeSelect,
  StatusBadge,
} from "./ui/index.ts";
import { Button } from "./ui/button.tsx";

const path = "/v1/settings/github-app";
interface Directory {
  routes: Route[];
  configured: boolean;
  revision: number;
  installations: {
    id: number;
    login: string;
    type: "User" | "Organization";
    suspendedAt: number | null;
  }[];
  repositories: {
    id: number;
    installationId: number;
    fullName: string;
    enabled: number;
    private: number;
    forkPolicyOverride?: string | null;
  }[];
}

const choiceClasses =
  "m-0 grid min-w-0 gap-1.5 border-0 p-0 text-[length:var(--text-sm)] accent-[var(--accent)] [&>legend]:mb-1 [&>legend]:p-0 [&>legend]:text-[var(--muted)] [&>label:not([class])]:flex [&>label:not([class])]:items-baseline [&>label:not([class])]:gap-2";

function PolicyOptions({ inherit }: { inherit: string }) {
  return (
    <>
      <option value="">{inherit}</option>
      <option value="block-forks">Block forks</option>
      <option value="contributors-only">Contributors only</option>
      <option value="require-approval">Require approval</option>
      <option value="allow-all">Allow all</option>
    </>
  );
}

type RepositoryToggle = (
  id: number,
  enabled: boolean,
  forkPolicyOverride?: string | null,
) => void;
function revealRepositoryControl(event: FocusEvent<HTMLElement>) {
  if (event.currentTarget.matches(":focus-visible")) {
    event.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
}

function repositoryColumns(
  toggle: RepositoryToggle,
  busy: boolean,
  suspended: boolean,
): DataTableColumn<Directory["repositories"][number]>[] {
  return [
    {
      id: "repo",
      header: "Repository",
      cell: (row) => row.fullName,
    },
    {
      id: "visibility",
      header: "Visibility",
      cell: (row) => (row.private ? "Private" : "Public"),
    },
    {
      id: "enabled",
      header: "Enabled",
      cell: (row) => (
        <Checkbox
          aria-label={"Enable " + row.fullName}
          onFocus={revealRepositoryControl}
          checked={!!row.enabled}
          disabled={busy || suspended}
          onCheckedChange={(checked) => toggle(row.id, checked === true)}
        />
      ),
    },
    {
      id: "policy",
      header: "Fork policy",
      cell: (row) =>
        suspended ? (
          <StatusBadge tone="attention">Suspended</StatusBadge>
        ) : (
          <NativeSelect
            aria-label={"Fork policy for " + row.fullName}
            onFocus={revealRepositoryControl}
            value={row.forkPolicyOverride ?? ""}
            disabled={busy}
            onChange={(event) =>
              toggle(row.id, !!row.enabled, event.target.value || null)
            }
          >
            <PolicyOptions inherit="Use pool policy" />
          </NativeSelect>
        ),
    },
  ];
}

type Installation = Directory["installations"][number];

/** GitHub's page for choosing which repositories an App installation can access. */
export function installationAccessUrl(
  installation: Pick<Installation, "id" | "login" | "type">,
) {
  const id = encodeURIComponent(String(installation.id));
  return installation.type === "Organization"
    ? "https://github.com/organizations/" +
        encodeURIComponent(installation.login) +
        "/settings/installations/" +
        id
    : "https://github.com/settings/installations/" + id;
}

export function Repositories({
  data,
  busy,
  toggle,
}: {
  data: Pick<Directory, "installations" | "repositories">;
  busy: boolean;
  toggle: RepositoryToggle;
}) {
  const byInstallation = new Map<number, Directory["repositories"]>();
  for (const repo of data.repositories) {
    const rows = byInstallation.get(repo.installationId) ?? [];
    rows.push(repo);
    byInstallation.set(repo.installationId, rows);
  }
  if (!data.installations.length)
    return (
      <EmptyState message="Install the App on an account or organization, then refresh." />
    );
  return (
    <>
      {data.installations.map((installation) => {
        const rows = byInstallation.get(installation.id) ?? [];
        const suspended = installation.suspendedAt !== null;
        const title =
          installation.login +
          " · " +
          (installation.type === "User" ? "Personal" : "Organization") +
          " · " +
          (suspended
            ? "Suspended"
            : rows.filter((row) => row.enabled).length +
              " of " +
              rows.length +
              " enabled");
        return (
          <Disclosure key={installation.id} label={title} keepMounted>
            <div>
              <ActionButton
                icon="external"
                variant="outline"
                href={installationAccessUrl(installation)}
                external
                aria-label={
                  "Manage repository access for " +
                  installation.login +
                  " on GitHub"
                }
              >
                Manage repository access on GitHub
              </ActionButton>
            </div>
            <DataTable
              rows={rows}
              rowKey={(row) => String(row.id)}
              caption={installation.login + " repositories"}
              empty={{
                message:
                  "No repositories. Check installation access, then refresh.",
              }}
              columns={repositoryColumns(toggle, busy, suspended)}
            />
          </Disclosure>
        );
      })}
    </>
  );
}

/** Repository access per installation, with GitHub's access page and a full sync. */
export function RepositoriesSection({
  data,
  busy,
  sync,
  toggle,
}: {
  data: Pick<Directory, "installations" | "repositories">;
  busy: boolean;
  sync: () => void;
  toggle: RepositoryToggle;
}) {
  return (
    <FormSection
      title="Repositories"
      help="New repositories start disabled, with private repositories requiring contributors and public repositories blocking forks by default."
      headerAction={
        <ActionButton
          icon="refresh"
          variant="outline"
          disabled={busy}
          tooltip="Read the repositories each installation grants and remove the rest."
          onClick={sync}
        >
          Sync repositories
        </ActionButton>
      }
    >
      <Alert tone="attention">
        Allow all can expose self-hosted runners to untrusted code.
      </Alert>
      <Repositories data={data} busy={busy} toggle={toggle} />
    </FormSection>
  );
}

interface Route {
  poolId: string;
  poolRevision: number;
  strictFifo?: boolean;
  forkPolicy?: string | null;
  priorityEnabled?: boolean;
  honorBuildkitePriority?: boolean;
  priorityAgingMinutes?: number | null;
  position: number;
  labelSets: string[][];
  repositories: number[];
}

type RouteFields = Omit<Route, "poolId" | "poolRevision">;

export function routeValues(
  values: FormData,
  routingBackend: RoutingBackendId,
): RouteFields | null {
  const repositories = values.has("allRepositories")
    ? []
    : values.getAll("allowedRepository").map(Number);
  if (!values.has("allRepositories") && !repositories.length) return null;
  const labelSets = String(values.get("sets"))
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => line.split(",").map((label) => label.trim()));
  return {
    forkPolicy: String(values.get("forkPolicy")) || null,
    strictFifo: values.has("strictFifo"),
    priorityEnabled: values.has("priorityEnabled"),
    ...(routingBackend !== "github" && {
      honorBuildkitePriority: values.has("honorBuildkitePriority"),
    }),
    priorityAgingMinutes: values.get("age") ? Number(values.get("age")) : null,
    position: Number(values.get("position")),
    labelSets,
    repositories,
  };
}

function RoutingFields({
  route,
  repositories,
  routingBackend,
  editor,
}: {
  route: RouteFields;
  repositories: Directory["repositories"];
  routingBackend: RoutingBackendId;
  editor?: { busy: boolean; reload(): void; status: string };
}) {
  const prefix = useId();
  const [all, setAll] = useState(!route.repositories.length);
  const [selection, setSelection] = useState(route.repositories);
  const names = new Map(
    repositories.map((repo) => [
      repo.id,
      repo.fullName + (repo.enabled ? "" : " (disabled)"),
    ]),
  );
  for (const id of route.repositories)
    if (!names.has(id)) names.set(id, "Unavailable repository #" + id);
  const fields = (
    <>
      <FormField
        label="Label sets"
        htmlFor={`${prefix}-sets`}
        help="Enter comma-separated workflow labels, one set per line, matching exactly except for case, order, priority and per-job FIFO labels."
      >
        <Textarea
          required
          id={`${prefix}-sets`}
          aria-describedby={`${prefix}-sets-help`}
          name="sets"
          rows={3}
          defaultValue={route.labelSets.map((set) => set.join(", ")).join("\n")}
        />
      </FormField>
      <FormField
        label="Fork policy"
        htmlFor={`${prefix}-forkPolicy`}
        help="Repository overrides take precedence, and jobs from forks or non-contributors may require approval in Jobs."
      >
        <NativeSelect
          id={`${prefix}-forkPolicy`}
          aria-describedby={`${prefix}-forkPolicy-help`}
          name="forkPolicy"
          defaultValue={route.forkPolicy ?? ""}
        >
          <PolicyOptions inherit="Repository defaults" />
        </NativeSelect>
      </FormField>
      <FormField
        label="Pool order"
        htmlFor={`${prefix}-position`}
        help="For equally specific sets, lower numbers come first, with ties sorted by pool ID."
      >
        <Input
          id={`${prefix}-position`}
          aria-describedby={`${prefix}-position-help`}
          name="position"
          type="number"
          min="0"
          step="1"
          required
          defaultValue={route.position}
        />
      </FormField>
      <div className="flex items-center gap-2">
        <Label>
          <Checkbox
            aria-describedby={`${prefix}-fifo-help`}
            name="strictFifo"
            defaultChecked={route.strictFifo}
          />
          Strict FIFO
        </Label>
        <FieldHelp
          label="Strict FIFO"
          id={`${prefix}-fifo-help`}
          text="Best-effort pools hold jobs with a magickites-job-* label, while strict pools require a unique one on every job."
        />
      </div>
      <fieldset className={choiceClasses}>
        <legend>Queue priority</legend>
        <div className="flex items-center gap-2">
          <Label>
            <Checkbox
              name="priorityEnabled"
              aria-describedby={`${prefix}-priority-help`}
              defaultChecked={route.priorityEnabled}
            />
            Enable priority
          </Label>
          <FieldHelp
            label="Enable priority"
            id={`${prefix}-priority-help`}
            text="Enable magickites-priority-high, magickites-priority-low and manual reordering in Jobs, or leave off for first in, first out."
          />
        </div>
        {routingBackend !== "github" && (
          <Label>
            <Checkbox
              name="honorBuildkitePriority"
              defaultChecked={route.honorBuildkitePriority}
            />
            Honor Buildkite job priority
          </Label>
        )}
        <FormField
          label="Raise priority one level after (minutes)"
          htmlFor={`${prefix}-age`}
        >
          <Input
            id={`${prefix}-age`}
            name="age"
            type="number"
            min="1"
            step="1"
            defaultValue={route.priorityAgingMinutes ?? ""}
            placeholder="Off"
          />
        </FormField>
      </fieldset>
      <fieldset className={choiceClasses}>
        <legend>Allowed repositories</legend>
        <Alert tone="attention">
          Queued pull_request jobs can block matching runners in this
          repository, so use separate labels or cancel held workflows in GitHub.
        </Alert>
        <label htmlFor={`${prefix}-all`}>
          <Checkbox
            id={`${prefix}-all`}
            name="allRepositories"
            checked={all}
            onCheckedChange={(checked) => setAll(checked === true)}
          />
          All enabled repositories, including future ones
        </label>
        {!all &&
          [...names].map(([id, name]) => (
            <label key={id}>
              <Checkbox
                name="allowedRepository"
                value={id}
                checked={selection.includes(id)}
                onCheckedChange={(checked) =>
                  setSelection(
                    checked === true
                      ? [...selection, id]
                      : selection.filter((value) => value !== id),
                  )
                }
              />{" "}
              {name}
            </label>
          ))}
        {!all && !selection.length && (
          <Alert tone="attention">Choose at least one repository.</Alert>
        )}
      </fieldset>
    </>
  );
  if (!editor) return fields;
  return (
    <FormSection
      title="Routing"
      help="Change the routing backend in Runner setup."
      footer={
        <>
          <Button
            type="submit"
            variant="default"
            disabled={editor.busy || (!all && !selection.length)}
          >
            Save pool routing
          </Button>
          <Button
            variant="outline"
            disabled={editor.busy}
            onClick={editor.reload}
          >
            Reload settings
          </Button>
          <StatusMessage>{editor.status}</StatusMessage>
        </>
      }
    >
      <Alert tone="attention">
        Allow all can expose self-hosted runners to untrusted code.
      </Alert>
      {fields}
    </FormSection>
  );
}

export function RouteEditor({
  route,
  repositories,
  routingBackend,
  save,
  ...editor
}: {
  route: Route;
  repositories: Directory["repositories"];
  routingBackend: RoutingBackendId;
  busy: boolean;
  status: string;
  reload(): void;
  save(route: Route): void;
}) {
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        const fields = routeValues(
          new FormData(event.currentTarget),
          routingBackend,
        );
        if (fields)
          save({
            poolId: route.poolId,
            poolRevision: route.poolRevision,
            ...fields,
          });
      }}
    >
      <RoutingFields
        route={route}
        repositories={repositories}
        routingBackend={routingBackend}
        editor={editor}
      />
    </form>
  );
}

export function NewPoolRoute({
  routingBackend,
}: {
  routingBackend: RoutingBackendId;
}) {
  const directory = useQuery(
    {
      queryKey: ["new-pool-routing"],
      queryFn: ({ signal }) => fetchJson<Directory>(path, signal),
      gcTime: 0,
    },
    queries,
  );
  if (directory.isError)
    return (
      <Alert tone="critical">
        Couldn’t load GitHub routing.
        <Button type="button" onClick={() => void directory.refetch()}>
          Retry
        </Button>
      </Alert>
    );
  if (!directory.data) return <Alert>Loading GitHub routing…</Alert>;
  return (
    <>
      <Input
        type="hidden"
        name="githubRevision"
        value={directory.data.revision}
      />
      <RoutingFields
        routingBackend={routingBackend}
        repositories={directory.data.repositories}
        route={{
          labelSets: [["self-hosted", "linux", "x64", "magickites"]],
          position: 100,
          repositories: [],
        }}
      />
    </>
  );
}

interface UnroutedPage {
  jobs: { id: number; runId: number; repository: string; labels: string[] }[];
  next: number | null;
}

const unroutedColumns: DataTableColumn<UnroutedPage["jobs"][number]>[] = [
  {
    id: "repository",
    header: "Repository",
    cell: (job) => job.repository,
  },
  {
    id: "job",
    header: "Job",
    cell: (job) => (
      <a
        target="_blank"
        rel="noopener noreferrer"
        href={`https://github.com/${job.repository}/actions/runs/${job.runId}/job/${job.id}`}
      >
        Open job #{job.id}
      </a>
    ),
  },
  {
    id: "labels",
    header: "Requested labels",
    cell: (job) => job.labels.join(", ") || "No labels",
  },
];

export function UnroutedList({ jobs }: Pick<UnroutedPage, "jobs">) {
  return (
    <DataTable
      caption="Unrouted GitHub jobs"
      rows={jobs}
      rowKey={(job) => String(job.id)}
      empty={{ message: "No unrouted jobs on this page." }}
      columns={unroutedColumns}
    />
  );
}

function UnroutedJobs({ viewer }: { viewer: number }) {
  const [before, setBefore] = useState<number | null>(null);
  const [includeHosted, setIncludeHosted] = useState(false);
  const url =
    path +
    "?unrouted=1" +
    (includeHosted ? "&includeHosted=1" : "") +
    (before === null ? "" : "&before=" + before);
  const query = useQuery(
    {
      queryKey: ["github-unrouted", viewer, url],
      queryFn: ({ signal }) => fetchJson<UnroutedPage>(url, signal),
      gcTime: 0,
      refetchInterval: 30_000,
    },
    queries,
  );
  return (
    <>
      <Label>
        <Checkbox
          checked={includeHosted}
          onCheckedChange={(checked) => {
            setIncludeHosted(checked === true);
            setBefore(null);
          }}
        />{" "}
        Include GitHub-hosted jobs
      </Label>
      {query.isError ? (
        <EmptyState
          tone="error"
          message="Couldn’t load unrouted jobs. Refresh to retry."
        />
      ) : query.data ? (
        <UnroutedList jobs={query.data.jobs} />
      ) : (
        <EmptyState message="Loading jobs…" />
      )}
      <div className="flex flex-wrap gap-2">
        {before !== null && (
          <Button onClick={() => setBefore(null)}>Newest jobs</Button>
        )}
        {query.data?.next && (
          <Button onClick={() => setBefore(query.data!.next)}>
            Older jobs
          </Button>
        )}
      </div>
    </>
  );
}

export function UnroutedSection({ viewer }: { viewer: number }) {
  return (
    <TechnicalDetails label="Unrouted GitHub jobs">
      <UnroutedJobs viewer={viewer} />
    </TechnicalDetails>
  );
}

export default function GitHubApp({
  session,
  onlyPool,
}: {
  session: EditorSession & { githubUserId: number };
  onlyPool?: { poolId: string; routingBackend: RoutingBackendId };
}) {
  const [data, setData] = useState<Directory>();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [routeReload, setRouteReload] = useState(0);
  const route = onlyPool
    ? data?.routes.find((row) => row.poolId === onlyPool.poolId)
    : undefined;

  async function update(
    change?: { action: string; [field: string]: unknown },
    signal?: AbortSignal,
  ) {
    setBusy(true);
    setMessage("");
    try {
      const response = change
        ? await send(path, session, "POST", {
            ...change,
            revision: data?.revision,
          })
        : await fetchResponse(path, signal);
      const result = await response.json();
      if (!response.ok) {
        if ([401, 403].includes(response.status)) setData(undefined);
        setMessage(result.message ?? "Couldn’t load GitHub App settings.");
        return false;
      }
      setData(result);
      // A pool revision can change without a new GitHub App revision.
      if (onlyPool && !change && !signal)
        setRouteReload((version) => version + 1);
      if (change)
        setMessage(
          change.action === "refresh"
            ? "Repositories synced with GitHub."
            : change.action === "routing"
              ? "Pool routing saved."
              : "GitHub App settings updated.",
        );
      return true;
    } catch {
      if (!signal?.aborted)
        setMessage(
          "Couldn’t confirm the settings. Reload to check the current selection.",
        );
      return false;
    } finally {
      if (!signal?.aborted) setBusy(false);
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    void update(undefined, controller.signal);
    return () => controller.abort();
  }, []);

  const reload = () => void update();
  const status = busy ? "Loading GitHub App settings…" : message;
  const controls = (
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="outline" disabled={busy} onClick={reload}>
        Reload settings
      </Button>
      <Alert>{status}</Alert>
    </div>
  );
  if (onlyPool)
    return (
      <div data-busy={busy || undefined}>
        {route && data ? (
          <RouteEditor
            key={JSON.stringify([route.poolId, data.revision, routeReload])}
            route={route}
            repositories={data.repositories}
            routingBackend={onlyPool.routingBackend}
            busy={busy}
            status={status}
            reload={reload}
            save={(value) => void update({ action: "routing", ...value })}
          />
        ) : (
          <FormSection title="Routing">
            {data && (
              <Alert tone="critical">
                This pool no longer has a GitHub route.
              </Alert>
            )}
            {controls}
          </FormSection>
        )}
      </div>
    );
  return (
    <div className="grid min-w-0 gap-4">
      <FormSection
        title="Connection"
        headerAction={
          data && (
            <StatusBadge tone={data.configured ? "good" : "inactive"}>
              {data.configured ? "Connected" : "Not connected"}
            </StatusBadge>
          )
        }
      >
        {controls}
        {data && (
          <Disclosure
            key={String(data.configured)}
            label={
              data.configured
                ? "Replace App credentials"
                : "Connect a GitHub App"
            }
            defaultOpen={!data.configured}
            keepMounted
          >
            <form
              autoComplete="off"
              className="grid gap-3"
              onSubmit={async (event) => {
                event.preventDefault();
                const form = event.currentTarget;
                const values = new FormData(form);
                const key = values.get("privateKey");
                if (!(key instanceof File) || !key.size || key.size > 16384) {
                  setMessage("Select a PEM private key up to 16 KiB.");
                  return;
                }
                let privateKey: string;
                try {
                  privateKey = await key.text();
                } catch {
                  setMessage("Couldn’t read the private key.");
                  return;
                }
                if (!form.isConnected) return;
                const saved = await update({
                  action: "configure",
                  appId: values.get("appId"),
                  privateKey,
                  webhookSecret: values.get("webhookSecret"),
                });
                if (saved) form.reset();
              }}
            >
              {data.configured && (
                <Alert tone="attention">
                  Replacing credentials disables every repository until you
                  enable it again.
                </Alert>
              )}
              <FormField label="JSON webhook URL" htmlFor="app-url">
                <Input
                  id="app-url"
                  readOnly
                  value={location.origin + "/github/events"}
                />
              </FormField>
              <FormField label="App ID" htmlFor="app-id">
                <Input
                  id="app-id"
                  name="appId"
                  inputMode="numeric"
                  pattern="[1-9][0-9]*"
                  required
                />
              </FormField>
              <FormField label="Private key (.pem)" htmlFor="app-private-key">
                <Input
                  id="app-private-key"
                  name="privateKey"
                  type="file"
                  required
                />
              </FormField>
              <FormField label="Webhook secret" htmlFor="app-secret">
                <Input
                  id="app-secret"
                  name="webhookSecret"
                  type="password"
                  autoComplete="new-password"
                  required
                />
              </FormField>
              <div>
                <Button type="submit" variant="default" disabled={busy}>
                  Save App
                </Button>
              </div>
            </form>
          </Disclosure>
        )}
      </FormSection>
      {data?.configured && (
        <RepositoriesSection
          data={data}
          busy={busy}
          sync={() => void update({ action: "refresh" })}
          toggle={(id, enabled, forkPolicyOverride) =>
            void update({
              action: "repository",
              id,
              enabled,
              forkPolicyOverride,
            })
          }
        />
      )}
    </div>
  );
}
