import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import type {
  Binding,
  GrantSummary,
  PermissionSet,
} from "../manager/auth/grants.ts";
import { fetchResponse } from "./queries.ts";
import { inviteUrl } from "./invite.ts";
import { send, type EditorSession } from "./settings.ts";
import { ActionButton, IconButton } from "./ui/icon-button.tsx";

interface Directory {
  revision: number;
  users: {
    id: number;
    login: string | null;
    lastSignIn: number | null;
    direct: Binding[];
    bootstrap: GrantSummary | null;
    suspended: boolean;
    active: boolean;
    lastAdmin: boolean;
  }[];
  teams: { name: string; members: number[]; grants: Binding[] }[];
  permissions: PermissionSet[];
  capabilities: string[];
  requests: { id: number; login: string; requestedAt: number }[];
  invites: {
    id: string;
    target?: { login: string };
    expiresAt: number;
    grants: Binding[];
  }[];
  events: {
    id: number;
    actor: number;
    at: number;
    action: string;
    detail: string;
  }[];
}

const sections = [
  "Users",
  "Access requests",
  "Teams",
  "Permission sets",
  "Invites",
  "Audit log",
] as const;
const date = (at: number) => new Date(at).toLocaleString();
const describe = (grants: Binding[]) =>
  grants.map((g) => `${g.role} · ${g.pool}`).join(", ");

function Grants({
  initial,
  permissions,
}: {
  initial: Binding[];
  permissions: PermissionSet[];
}) {
  const [rows, setRows] = useState(initial);
  return (
    <>
      {rows.map(({ role, pool }, i) => (
        <div key={i} className="settings-actions">
          <label className="field">
            Role or permission set
            <select
              name="role"
              value={role}
              onChange={(e) =>
                setRows(
                  rows.map((r, j) =>
                    i === j ? { ...r, role: e.target.value } : r,
                  ),
                )
              }
            >
              {[
                "read-only",
                "manager",
                "admin",
                ...permissions.map((p) => p.name),
              ].map((name) => (
                <option key={name}>{name}</option>
              ))}
            </select>
          </label>
          <label className="field">
            Pool ID (* for installation)
            <input
              name="pool"
              required
              list="access-pools"
              value={pool}
              onChange={(e) =>
                setRows(
                  rows.map((r, j) =>
                    i === j ? { ...r, pool: e.target.value } : r,
                  ),
                )
              }
            />
          </label>
          <IconButton
            label="Remove grant"
            icon="delete"
            onClick={() => setRows(rows.filter((_, j) => i !== j))}
          />
        </div>
      ))}
      <ActionButton
        variant="outline"
        icon="plus"
        onClick={() => setRows([...rows, { role: "read-only", pool: "" }])}
      >
        Add grant
      </ActionButton>
    </>
  );
}

export default function Users({
  session,
  pools,
}: {
  session: EditorSession;
  pools: { id: string; name: string }[];
}) {
  const [section, select] = useState<(typeof sections)[number]>("Users");
  const [data, setData] = useState<Directory>();
  const [message, setMessage] = useState("");
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);

  async function refresh(before?: number, signal?: AbortSignal) {
    setBusy(true);
    try {
      const response = await fetchResponse(
        "/v1/access" + (before ? "?before=" + before : ""),
        signal,
      );
      if (!response.ok) throw new Error();
      const next: Directory = await response.json();
      if (before && data && data.revision === next.revision)
        next.events = [...data.events, ...next.events];
      setData(next);
    } catch {
      if (!signal?.aborted) {
        setData(undefined);
        setMessage(
          "Can’t load access settings. Check your permissions and refresh.",
        );
      }
    } finally {
      if (!signal?.aborted) setBusy(false);
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    void refresh(undefined, controller.signal);
    return () => controller.abort();
  }, []);

  async function change(action: string, fields: object) {
    if (!data || busy) return;
    setBusy(true);
    setLink("");
    try {
      const response = await send("/v1/access", session, "POST", {
        revision: data.revision,
        action,
        ...fields,
      });
      const result = await response.json();
      if (!response.ok) {
        setMessage(
          result.message ?? "Couldn’t change access. Refresh and try again.",
        );
        if ([401, 403, 409].includes(response.status)) await refresh();
        return;
      }
      if (result.link) setLink(inviteUrl(location.origin, result.link));
      setMessage("Access settings saved.");
      await refresh();
    } catch {
      setMessage(
        "Couldn’t confirm the change. Refresh to check the current settings.",
      );
    } finally {
      setBusy(false);
    }
  }

  function form(
    action: string,
    label: string,
    fields: ReactNode,
    initial?: Binding[],
    id?: number,
  ) {
    function submit(e: FormEvent<HTMLFormElement>) {
      e.preventDefault();
      const input = new FormData(e.currentTarget);
      const name =
        e.currentTarget.querySelector<HTMLInputElement>('input[name="name"]');
      if (
        name &&
        !name.readOnly &&
        (action === "team" ? data!.teams : data!.permissions).some(
          (item) => item.name === name.value,
        )
      ) {
        setMessage(
          "That name already exists. Edit the existing entry or choose a new name.",
        );
        return;
      }
      const scopes = input.getAll("pool");
      void change(action, {
        id,
        name: input.get("name"),
        login: input.get("login"),
        hours: Number(input.get("hours")),
        members: input.getAll("members").map(Number),
        capabilities: input.getAll("capabilities"),
        grants: input
          .getAll("role")
          .map((role, i) => ({ role, pool: scopes[i] })),
      });
    }
    return (
      <form className="settings-form" onSubmit={submit}>
        {fields}
        {initial && (
          <Grants initial={initial} permissions={data!.permissions} />
        )}
        <ActionButton icon="save" type="submit">
          {label}
        </ActionButton>
      </form>
    );
  }

  function remove(action: string, label: string, fields: object) {
    return (
      <IconButton
        label={label}
        icon="delete"
        tone="danger"
        onClick={() => {
          if (window.confirm(label + "?")) void change(action, fields);
        }}
      />
    );
  }

  const firstGrant = [{ role: "read-only", pool: "" }];
  return (
    <section className="panel access-settings" aria-label="Manage access">
      <div className="panel-section-heading">
        <label className="field">
          Manage access
          <select
            value={section}
            onChange={(e) => {
              select(e.target.value as typeof section);
              setMessage("");
              setLink("");
            }}
          >
            {sections.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </label>
        <IconButton
          label="Refresh access settings"
          icon="refresh"
          disabled={busy}
          onClick={() => {
            setMessage("");
            void refresh();
          }}
        />
      </div>
      <p role="status">{busy ? "Updating…" : message}</p>
      {link && (
        <label className="field">
          Copy this single-use link now
          <input readOnly value={link} onFocus={(e) => e.target.select()} />
        </label>
      )}
      <datalist id="access-pools">
        <option value="*">Installation and all pools</option>
        {pools.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </datalist>
      {data && (
        <fieldset
          key={data.revision}
          disabled={busy}
          className="min-w-0 border-0 p-0"
        >
          <legend className="sr-only">{section}</legend>
          {section === "Users" && (
            <>
              <details className="panel-section">
                <summary>Add user</summary>
                {form(
                  "add",
                  "Add user",
                  <label className="field">
                    GitHub login
                    <input name="login" required />
                  </label>,
                  firstGrant,
                )}
              </details>
              {data.users.map((u) => (
                <details className="panel-section" key={u.id}>
                  <summary>
                    <img
                      alt=""
                      loading="lazy"
                      width="28"
                      height="28"
                      className="rounded-full align-middle"
                      src={`https://avatars.githubusercontent.com/u/${u.id}?s=56`}
                    />{" "}
                    {u.login ?? "Awaiting sign-in"} · #{u.id} ·{" "}
                    {u.suspended
                      ? "Suspended"
                      : u.active
                        ? "Active"
                        : "No access"}
                    {u.lastAdmin && " · Last installation Admin"}
                  </summary>
                  <p className="muted">
                    Last sign-in {u.lastSignIn ? date(u.lastSignIn) : "never"}
                  </p>
                  {u.bootstrap && (
                    <p>
                      Environment · {u.bootstrap.role} ·{" "}
                      {u.bootstrap.pools === "*"
                        ? "*"
                        : u.bootstrap.pools.join(", ")}
                    </p>
                  )}
                  {data.teams
                    .filter((t) => t.members.includes(u.id))
                    .map((t) => (
                      <p key={t.name}>
                        Team {t.name} · {describe(t.grants)}
                      </p>
                    ))}
                  {form(
                    "update",
                    "Save direct grants",
                    <strong>Direct access</strong>,
                    u.direct,
                    u.id,
                  )}
                  {!u.lastAdmin && u.bootstrap?.role !== "admin" && (
                    <div className="settings-actions">
                      <ActionButton
                        variant="outline"
                        icon={u.suspended ? "resume" : "pause"}
                        onClick={() => {
                          if (
                            u.suspended ||
                            window.confirm(
                              "Suspend this user and end all their sessions?",
                            )
                          )
                            void change(u.suspended ? "resume" : "suspend", {
                              id: u.id,
                            });
                        }}
                      >
                        {u.suspended ? "Resume" : "Suspend"}
                      </ActionButton>
                      {!u.bootstrap &&
                        remove(
                          "remove",
                          "Remove this user and end all their sessions",
                          { id: u.id },
                        )}
                    </div>
                  )}
                </details>
              ))}
            </>
          )}
          {section === "Access requests" &&
            (data.requests.length ? (
              data.requests.map((r) => (
                <section key={r.id} className="panel-section">
                  <h3>
                    {r.login} · #{r.id} · {date(r.requestedAt)}
                  </h3>
                  {form("approve", "Approve request", null, firstGrant, r.id)}
                  <ActionButton
                    variant="outline"
                    icon="close"
                    onClick={() => void change("ignore", { id: r.id })}
                  >
                    Ignore
                  </ActionButton>
                </section>
              ))
            ) : (
              <p>No pending requests.</p>
            ))}
          {section === "Teams" &&
            [
              { name: "", members: [] as number[], grants: firstGrant },
              ...data.teams,
            ].map((t) => (
              <details className="panel-section" key={t.name}>
                <summary>
                  {t.name || "New team"}
                  {t.name && " · " + describe(t.grants)}
                </summary>
                {form(
                  "team",
                  "Save team",
                  <>
                    <label className="field">
                      Team name
                      <input
                        name="name"
                        defaultValue={t.name}
                        readOnly={!!t.name}
                        required
                      />
                    </label>
                    <strong>Members</strong>
                    <div className="directory-actions">
                      {data.users.map((u) => (
                        <label key={u.id}>
                          <input
                            name="members"
                            type="checkbox"
                            value={u.id}
                            defaultChecked={t.members.includes(u.id)}
                          />{" "}
                          {u.login} #{u.id}
                        </label>
                      ))}
                    </div>
                  </>,
                  t.grants,
                )}
                {t.name &&
                  remove("delete-team", "Delete team " + t.name, {
                    name: t.name,
                  })}
              </details>
            ))}
          {section === "Permission sets" &&
            [
              { name: "", capabilities: [] as string[] },
              ...data.permissions,
            ].map((p) => (
              <details className="panel-section" key={p.name}>
                <summary>{p.name || "New permission set"}</summary>
                {form(
                  "permission",
                  "Save permission set",
                  <>
                    <label className="field">
                      Name
                      <input
                        name="name"
                        required
                        defaultValue={p.name}
                        readOnly={!!p.name}
                      />
                    </label>
                    <p>
                      Installation actions such as managing users require a *
                      grant. Include view status for the dashboard and view
                      policy for settings.
                    </p>
                    <div className="directory-actions">
                      {data.capabilities.map((c) => (
                        <label key={c}>
                          <input
                            type="checkbox"
                            name="capabilities"
                            value={c}
                            defaultChecked={p.capabilities.includes(c)}
                          />{" "}
                          {c.replaceAll("-", " ")}
                        </label>
                      ))}
                    </div>
                  </>,
                )}
                {p.name &&
                  remove(
                    "delete-permission",
                    "Delete permission set " + p.name,
                    { name: p.name },
                  )}
              </details>
            ))}
          {section === "Invites" && (
            <>
              {form(
                "invite",
                "Create invite",
                <>
                  <label className="field">
                    GitHub login (leave blank for a single-use link)
                    <input name="login" />
                  </label>
                  <label className="field">
                    Expires in hours
                    <input
                      name="hours"
                      type="number"
                      min={1}
                      max={720}
                      defaultValue={24}
                      required
                    />
                  </label>
                </>,
                firstGrant,
              )}
              {data.invites.map((i) => (
                <p key={i.id}>
                  {i.target?.login ?? "Single-use link"} · {describe(i.grants)}{" "}
                  · {i.expiresAt <= Date.now() ? "Expired" : "Expires"}{" "}
                  {date(i.expiresAt)}{" "}
                  {remove("revoke-invite", "Revoke invite", { id: i.id })}
                </p>
              ))}
            </>
          )}
          {section === "Audit log" && (
            <>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>When</th>
                      <th>GitHub ID</th>
                      <th>Action</th>
                      <th>Details</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.events.map((e) => (
                      <tr key={e.id}>
                        <td>{date(e.at)}</td>
                        <td>{e.actor}</td>
                        <td>{e.action}</td>
                        <td>{e.detail}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {data.events.length >= 100 && data.events.at(-1)!.id > 1 && (
                <ActionButton
                  variant="outline"
                  icon="chevron-down"
                  onClick={() => void refresh(data.events.at(-1)!.id)}
                >
                  Older events
                </ActionButton>
              )}
            </>
          )}
        </fieldset>
      )}
    </section>
  );
}
