import { FieldHelp } from "./ui/form-section.tsx";
import type { DataTableColumn } from "./ui/table.tsx";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { fetchJson, fetchResponse, queries } from "./queries.ts";
import { send, type EditorSession } from "./settings.ts";
import {
  Alert,
  Checkbox,
  DataTable,
  FormField,
  InfoTip,
  EmptyState,
  Label,
  TechnicalDetails,
} from "./ui/index.ts";
import { Button } from "./ui/button.tsx";
import { Card, CardTitle } from "./ui/card.tsx";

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

export function Repositories({
  data,
  busy,
  toggle,
}: {
  data: Pick<Directory, "installations" | "repositories">;
  busy: boolean;
  toggle(
    id: number,
    enabled: boolean,
    forkPolicyOverride?: string | null,
  ): void;
}) {
  const byInstallation = new Map<number, Directory["repositories"]>();
  for (const repo of data.repositories) {
    const rows = byInstallation.get(repo.installationId) ?? [];
    rows.push(repo);
    byInstallation.set(repo.installationId, rows);
  }
  if (!data.installations.length)
    return (
      <p>
        Install the App on a personal account or organization, then refresh.
      </p>
    );
  return (
    <>
      {data.installations.map((installation) => {
        const rows = byInstallation.get(installation.id) ?? [];
        const suspended = installation.suspendedAt !== null;
        return (
          <details key={installation.id}>
            <summary>
              {installation.login} ·{" "}
              {installation.type === "User" ? "Personal" : "Organization"} ·{" "}
              {suspended
                ? "Suspended"
                : rows.filter((row) => row.enabled).length +
                  " of " +
                  rows.length +
                  " enabled"}
            </summary>
            {!rows.length && <p>No repositories available.</p>}
            {rows.map((row) => (
              <div key={row.id} className="settings-actions">
                <label>
                  <input
                    type="checkbox"
                    checked={!!row.enabled}
                    disabled={busy || suspended}
                    onChange={(event) => toggle(row.id, event.target.checked)}
                  />{" "}
                  {row.fullName} · {row.private ? "Private" : "Public"}
                </label>
                {!suspended && (
                  <label>
                    Fork policy
                    <select
                      value={row.forkPolicyOverride ?? ""}
                      disabled={busy}
                      onChange={(event) =>
                        toggle(
                          row.id,
                          !!row.enabled,
                          event.target.value || null,
                        )
                      }
                    >
                      <PolicyOptions inherit="Use pool policy" />
                    </select>
                  </label>
                )}
              </div>
            ))}
          </details>
        );
      })}
    </>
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

export function routeValues(values: FormData): RouteFields | null {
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
    honorBuildkitePriority: values.has("honorBuildkitePriority"),
    priorityAgingMinutes: values.get("age") ? Number(values.get("age")) : null,
    position: Number(values.get("position")),
    labelSets,
    repositories,
  };
}

function RoutingFields({
  route,
  repositories,
  busy,
}: {
  route: RouteFields;
  repositories: Directory["repositories"];
  busy?: boolean;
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
  return (
    <>
      <FormField
        className="field"
        label="Label sets"
        htmlFor={`${prefix}-sets`}
        help="Enter comma-separated workflow labels, one set per line, matching exactly except for case, order, priority and per-job FIFO labels."
      >
        <textarea
          className="github-label-sets"
          required
          id={`${prefix}-sets`}
          aria-describedby={`${prefix}-sets-help`}
          name="sets"
          rows={3}
          defaultValue={route.labelSets.map((set) => set.join(", ")).join("\n")}
        />
      </FormField>
      <FormField
        className="field"
        label="Fork policy"
        htmlFor={`${prefix}-forkPolicy`}
        help="Repository overrides take precedence, and jobs from forks or non-contributors may require approval in Jobs."
      >
        <select
          id={`${prefix}-forkPolicy`}
          aria-describedby={`${prefix}-forkPolicy-help`}
          name="forkPolicy"
          defaultValue={route.forkPolicy ?? ""}
        >
          <PolicyOptions inherit="Repository defaults" />
        </select>
      </FormField>
      <FormField
        className="field"
        label="Pool order"
        htmlFor={`${prefix}-position`}
        help="For equally specific sets, lower numbers come first, with ties sorted by pool ID."
      >
        <input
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
      <div className="field-check">
        <label>
          <input
            aria-describedby={`${prefix}-fifo-help`}
            name="strictFifo"
            type="checkbox"
            defaultChecked={route.strictFifo}
          />{" "}
          Strict FIFO
        </label>
        <FieldHelp
          label="Strict FIFO"
          id={`${prefix}-fifo-help`}
          text="Best-effort pools hold jobs with a magickites-job-* label, while strict pools require a unique one on every job."
        />
      </div>
      <fieldset className="choice">
        <legend>Queue priority</legend>
        <label>
          <input
            name="priorityEnabled"
            aria-describedby={`${prefix}-priority-help`}
            type="checkbox"
            defaultChecked={route.priorityEnabled}
          />{" "}
          Enable priority
        </label>
        <FieldHelp
          label="Enable priority"
          id={`${prefix}-priority-help`}
          text="Enable magickites-priority-high, magickites-priority-low and manual reordering in Jobs, or leave off for first in, first out."
        />
        <label>
          <input
            name="honorBuildkitePriority"
            type="checkbox"
            defaultChecked={route.honorBuildkitePriority}
          />{" "}
          Honor Buildkite job priority
        </label>
        <label className="field">
          Raise priority one level after (minutes)
          <input
            name="age"
            type="number"
            min="1"
            step="1"
            defaultValue={route.priorityAgingMinutes ?? ""}
            placeholder="Off"
          />
        </label>
      </fieldset>
      <fieldset className="choice">
        <legend>Allowed repositories</legend>
        <Alert tone="attention">
          Queued pull_request jobs can block matching runners in the same
          repository. Use separate labels or cancel held workflows in GitHub.
        </Alert>
        <label>
          <input
            type="checkbox"
            name="allRepositories"
            checked={all}
            onChange={(event) => setAll(event.target.checked)}
          />
          All enabled repositories, including future ones
        </label>
        {!all &&
          [...names].map(([id, name]) => (
            <label key={id}>
              <input
                type="checkbox"
                name="allowedRepository"
                value={id}
                checked={selection.includes(id)}
                onChange={(event) =>
                  setSelection(
                    event.target.checked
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
      {busy !== undefined && (
        <Button type="submit" disabled={busy || (!all && !selection.length)}>
          Save pool routing
        </Button>
      )}
    </>
  );
}

export function RouteEditor({
  route,
  repositories,
  busy,
  save,
}: {
  route: Route;
  repositories: Directory["repositories"];
  busy: boolean;
  save(route: Route): void;
}) {
  return (
    <form
      className="settings-form"
      onSubmit={(event) => {
        event.preventDefault();
        const fields = routeValues(new FormData(event.currentTarget));
        if (fields) save({ ...route, ...fields });
      }}
    >
      <RoutingFields route={route} repositories={repositories} busy={busy} />
    </form>
  );
}

export function NewPoolRoute() {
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
      <input
        type="hidden"
        name="githubRevision"
        value={directory.data.revision}
      />
      <RoutingFields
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
        <Button
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          Refresh jobs
        </Button>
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
  onlyPool?: string;
}) {
  const [data, setData] = useState<Directory>();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [poolId, setPoolId] = useState("");
  const [routeReload, setRouteReload] = useState(0);
  const route =
    data?.routes.find((row) => row.poolId === (onlyPool ?? poolId)) ??
    (onlyPool ? undefined : data?.routes[0]);

  async function update(change?: object, signal?: AbortSignal) {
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
      if (change) setMessage("GitHub App settings updated.");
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

  const editor = route && data && (
    <RouteEditor
      key={JSON.stringify([route.poolId, data.revision, routeReload])}
      route={route}
      repositories={data.repositories}
      busy={busy}
      save={(value) => void update({ action: "routing", ...value })}
    />
  );
  const controls = (
    <div className="settings-actions">
      {!onlyPool && data?.configured && (
        <Button
          disabled={busy}
          onClick={() => void update({ action: "refresh" })}
        >
          Refresh from GitHub
        </Button>
      )}
      <Button disabled={busy} onClick={() => void update()}>
        Reload settings
      </Button>
      {onlyPool ? (
        (busy || message) && (
          <Alert>{busy ? "Loading GitHub App settings…" : message}</Alert>
        )
      ) : (
        <p role="status">{busy ? "Loading GitHub App settings…" : message}</p>
      )}
    </div>
  );
  if (onlyPool)
    return (
      <div data-busy={busy || undefined}>
        <Alert tone="attention">
          Allow all can expose self-hosted runners to untrusted code.{" "}
          <InfoTip text="Change the routing backend in Runner setup." />
        </Alert>
        {data && !route && (
          <Alert tone="critical">This pool no longer has a GitHub route.</Alert>
        )}
        {editor}
        {controls}
      </div>
    );
  return (
    <Card>
      <CardTitle>GitHub App</CardTitle>
      <p>
        Choose which repositories MagicKites can use. New repositories start
        disabled. By default, private repositories require contributors and
        public repositories block forks. Allow all can expose self-hosted
        runners to untrusted code.
      </p>
      {data && (
        <details key={String(data.configured)} open={!data.configured}>
          <summary>
            {data.configured
              ? "Replace App credentials"
              : "Connect a GitHub App"}
          </summary>
          <p>
            Use <code>{location.origin}/github/events</code> as the App’s JSON
            webhook URL.
          </p>
          {data.configured && (
            <p>
              Replacing credentials disables every repository until you enable
              it again.
            </p>
          )}
          <form
            autoComplete="off"
            className="settings-actions"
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
              const saved = await update({
                action: "configure",
                appId: values.get("appId"),
                privateKey,
                webhookSecret: values.get("webhookSecret"),
              });
              if (saved) form.reset();
            }}
          >
            <label className="field">
              App ID
              <input
                name="appId"
                inputMode="numeric"
                pattern="[1-9][0-9]*"
                required
              />
            </label>
            <label className="field">
              Private key (.pem)
              <input name="privateKey" type="file" required />
            </label>
            <label className="field">
              Webhook secret
              <input
                name="webhookSecret"
                type="password"
                autoComplete="new-password"
                required
              />
            </label>
            <Button type="submit" variant="default" disabled={busy}>
              Save App
            </Button>
          </form>
        </details>
      )}
      {data?.configured && (
        <Repositories
          data={data}
          busy={busy}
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
      {data && (data.configured || route) && (
        <>
          <details>
            <summary>Pool routing</summary>
            {route ? (
              <>
                <label className="field">
                  GitHub or shared pool
                  <select
                    value={route.poolId}
                    disabled={busy}
                    onChange={(event) => setPoolId(event.target.value)}
                  >
                    {data.routes.map((row) => (
                      <option key={row.poolId} value={row.poolId}>
                        {row.poolId} · order {row.position}
                      </option>
                    ))}
                  </select>
                </label>
                {editor}
              </>
            ) : (
              <p>Create a GitHub or shared pool to configure routing.</p>
            )}
          </details>
        </>
      )}
      {controls}
    </Card>
  );
}
