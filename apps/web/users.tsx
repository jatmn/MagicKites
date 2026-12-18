import { useId, useLayoutEffect, useRef, useState, useEffect } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import {
  dashboardHref,
  usersPages,
  type UsersPage,
} from "./dashboard-navigation.ts";
import { fetchResponse, queries } from "./queries.ts";
import { inviteUrl } from "./invite.ts";
import { send, type EditorSession } from "./settings.ts";
import {
  AccessEditor,
  accessLabel,
  roleName,
  poolName,
  capabilityName,
  type Editor,
} from "./users-editor.tsx";
import {
  ActionButton,
  Alert,
  Button,
  DataTable,
  type DataTableColumn,
  EmptyState,
  FormField,
  InfoTip,
  Input,
  PageHeader,
  PageShell,
  SideMenu,
  StatusBadge,
  DetailsSheet,
  UnavailableState,
} from "./ui/index.ts";
import type {
  Capability,
  Binding,
  GrantSummary,
  PermissionSet,
} from "../manager/auth/grants.ts";
import { dateTime } from "./format.ts";
export interface Directory {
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
  capabilities: Capability[];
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

type Pool = { id: string; name: string };
const newEntry: Partial<Record<UsersPage, { label: string; editor: Editor }>> =
  {
    list: { label: "Add user", editor: { action: "add" } },
    teams: { label: "New team", editor: { action: "team" } },
    permissions: {
      label: "New permission set",
      editor: { action: "permission" },
    },
    invites: { label: "Create invite", editor: { action: "invite" } },
  };

const pageHelp: Partial<Record<UsersPage, string>> = {
  requests:
    "A request is logged when a GitHub user without access signs in and sees the No access screen.",
  invites:
    "Create invite makes a single-use link to copy and share. MagicKites doesn't send email.",
};

const actions: Record<string, string> = {
  add: "Added user",
  update: "Updated grants",
  remove: "Removed user",
  approve: "Approved request",
  ignore: "Ignored request",
  suspend: "Suspended user",
  resume: "Resumed user",
  team: "Saved team",
  "delete-team": "Deleted team",
  permission: "Saved permission set",
  "delete-permission": "Deleted permission set",
  invite: "Created invite",
  "revoke-invite": "Revoked invite",
};

function userGrants(
  user: Directory["users"][number],
  teams: Directory["teams"],
) {
  const base = user.bootstrap;
  return [
    ...user.direct,
    ...teams
      .filter((team) => team.members.includes(user.id))
      .flatMap((team) => team.grants),
    ...(base
      ? (base.pools === "*" ? ["*"] : base.pools).map((pool) => ({
          role: base.role,
          pool,
        }))
      : []),
  ];
}

interface TableProps {
  page: UsersPage;
  data: Directory;
  pools: Pool[];
  edit: (editor: Editor) => void;
  change: (action: string, fields: object) => void;
}

function AccessTable(props: TableProps) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (props.page !== "invites") return;
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [props.page]);
  return accessTable(props, now);
}

function accessTable(
  { page, data, pools, edit, change }: TableProps,
  now: number,
) {
  function danger(
    action: string,
    label: string,
    fields: object,
    question: string,
  ) {
    return (
      <Button
        size="sm"
        variant="destructive"
        onClick={() => {
          if (window.confirm(question)) change(action, fields);
        }}
      >
        {label}
      </Button>
    );
  }
  switch (page) {
    case "list": {
      const rows = data.users.map((user) => ({
        ...user,
        grants: userGrants(user, data.teams),
      }));
      const columns: DataTableColumn<(typeof rows)[number]>[] = [
        {
          id: "name",
          header: "Name",
          cell: (u) => u.login ?? "Awaiting sign-in",
        },
        {
          id: "role",
          header: "Role or permission set",
          cell: (u) =>
            [...new Set(u.grants.map((g) => roleName(g.role)))].join(", ") ||
            "No grants",
        },
        {
          id: "pools",
          header: "Pools",
          cell: (u) =>
            [...new Set(u.grants.map((g) => poolName(g.pool, pools)))].join(
              ", ",
            ) || "No pools",
        },
        {
          id: "status",
          header: "Status",
          cell: (u) => (
            <StatusBadge
              tone={
                u.suspended || u.lastAdmin
                  ? "attention"
                  : u.active
                    ? "good"
                    : "inactive"
              }
            >
              {u.suspended
                ? "Suspended"
                : u.lastAdmin
                  ? "Last admin"
                  : u.active
                    ? "Active"
                    : "No access"}
            </StatusBadge>
          ),
        },
        {
          id: "details",
          header: "Details",
          cell: (u) => (
            <DetailsSheet
              label="Details"
              triggerLabel={`Details for ${u.login ?? "user awaiting sign-in"}`}
              title={u.login ?? "Awaiting sign-in"}
              items={[
                { label: "GitHub ID", value: u.id },
                {
                  label: "Access by pool",
                  value: accessLabel(u.grants, pools),
                },
                {
                  label: "Last sign-in",
                  value: u.lastSignIn ? dateTime.format(u.lastSignIn) : "Never",
                },
              ]}
            />
          ),
        },
        {
          id: "actions",
          header: "Actions",
          cell: (u) => (
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                onClick={() => edit({ action: "update", user: u })}
              >
                Edit
              </Button>
              {!u.lastAdmin && u.bootstrap?.role !== "admin" && (
                <>
                  {u.suspended ? (
                    <Button
                      size="sm"
                      onClick={() => change("resume", { id: u.id })}
                    >
                      Resume
                    </Button>
                  ) : (
                    danger(
                      "suspend",
                      "Suspend",
                      { id: u.id },
                      "Suspend this user and end all their sessions?",
                    )
                  )}
                  {!u.bootstrap &&
                    danger(
                      "remove",
                      "Remove",
                      { id: u.id },
                      "Remove this user and end all their sessions?",
                    )}
                </>
              )}
            </div>
          ),
        },
      ];
      return (
        <DataTable
          caption="Users"
          rows={rows}
          rowKey={(u) => String(u.id)}
          empty={{ message: "No users yet. Add a user to grant access." }}
          columns={columns}
        />
      );
    }
    case "requests": {
      const columns: DataTableColumn<Directory["requests"][number]>[] = [
        { id: "name", header: "Name", cell: (r) => r.login },
        {
          id: "requested",
          header: "Requested",
          cell: (r) => dateTime.format(r.requestedAt),
        },
        {
          id: "status",
          header: "Status",
          cell: () => <StatusBadge tone="attention">Pending</StatusBadge>,
        },
        {
          id: "details",
          header: "Details",
          cell: (r) => (
            <DetailsSheet
              label="Details"
              triggerLabel={`Details for ${r.login}`}
              title={r.login}
              items={[{ label: "GitHub ID", value: r.id }]}
            />
          ),
        },
        {
          id: "actions",
          header: "Actions",
          cell: (r) => (
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                onClick={() => edit({ action: "approve", request: r })}
              >
                Approve
              </Button>
              {danger(
                "ignore",
                "Ignore",
                { id: r.id },
                "Ignore this access request?",
              )}
            </div>
          ),
        },
      ];
      return (
        <DataTable
          caption="Access requests"
          rows={data.requests}
          rowKey={(r) => String(r.id)}
          empty={{ message: "No pending access requests." }}
          columns={columns}
        />
      );
    }
    case "teams": {
      const columns: DataTableColumn<Directory["teams"][number]>[] = [
        { id: "team", header: "Team", cell: (t) => t.name },
        {
          id: "members",
          header: "Members",
          align: "right",
          cell: (t) => t.members.length,
        },
        {
          id: "access",
          header: "Access",
          cell: (t) => accessLabel(t.grants, pools),
        },
        {
          id: "actions",
          header: "Actions",
          cell: (t) => (
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                onClick={() => edit({ action: "team", team: t })}
              >
                Edit
              </Button>
              {danger(
                "delete-team",
                "Delete team",
                { name: t.name },
                "Delete team " + t.name + "?",
              )}
            </div>
          ),
        },
      ];
      return (
        <DataTable
          caption="Teams"
          rows={data.teams}
          rowKey={(t) => t.name}
          empty={{ message: "No teams yet. Create a team to share access." }}
          columns={columns}
        />
      );
    }
    case "permissions": {
      const columns: DataTableColumn<Directory["permissions"][number]>[] = [
        { id: "name", header: "Name", cell: (p) => p.name },
        {
          id: "grants",
          header: "Grants",
          cell: (p) => (
            <div className="flex flex-wrap gap-1">
              {p.capabilities.map((c) => (
                <StatusBadge dot={false} tone="active" key={c}>
                  {capabilityName(c)}
                </StatusBadge>
              ))}
            </div>
          ),
        },
        {
          id: "actions",
          header: "Actions",
          cell: (p) => (
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                onClick={() => edit({ action: "permission", permission: p })}
              >
                Edit
              </Button>
              {danger(
                "delete-permission",
                "Delete permission set",
                { name: p.name },
                "Delete permission set " + p.name + "?",
              )}
            </div>
          ),
        },
      ];
      return (
        <DataTable
          caption="Permission sets"
          rows={data.permissions}
          rowKey={(p) => p.name}
          empty={{
            message: "No permission sets yet. Create one to group grants.",
          }}
          columns={columns}
        />
      );
    }
    case "invites": {
      const columns: DataTableColumn<Directory["invites"][number]>[] = [
        {
          id: "invite",
          header: "Invite",
          cell: (i) => i.target?.login ?? "Single-use link",
        },
        {
          id: "access",
          header: "Access",
          cell: (i) => accessLabel(i.grants, pools),
        },
        {
          id: "expires",
          header: "Expires",
          cell: (i) => dateTime.format(i.expiresAt),
        },
        {
          id: "status",
          header: "Status",
          cell: (i) =>
            i.expiresAt <= now ? (
              <StatusBadge>Expired</StatusBadge>
            ) : (
              <StatusBadge tone="active">Pending</StatusBadge>
            ),
        },
        {
          id: "actions",
          header: "Actions",
          cell: (i) =>
            danger(
              "revoke-invite",
              "Revoke",
              { id: i.id },
              "Revoke this invite?",
            ),
        },
      ];
      return (
        <DataTable
          caption="Invites"
          rows={data.invites}
          rowKey={(i) => i.id}
          empty={{
            message: "No invites yet. Create an invite to share access.",
          }}
          columns={columns}
        />
      );
    }
    case "audit": {
      const logins = new Map(
        [...data.users, ...data.requests].map((u) => [u.id, u.login]),
      );
      const columns: DataTableColumn<Directory["events"][number]>[] = [
        { id: "time", header: "Time", cell: (e) => dateTime.format(e.at) },
        {
          id: "user",
          header: "User",
          cell: (e) => logins.get(e.actor) ?? "Former or unknown user",
        },
        {
          id: "action",
          header: "Action",
          cell: (e) =>
            Object.hasOwn(actions, e.action) ? actions[e.action] : e.action,
        },
        {
          id: "details",
          header: "Details",
          cell: (e) => (
            <DetailsSheet
              label="Details"
              triggerLabel={`Details for ${dateTime.format(e.at)} event`}
              title={logins.get(e.actor) ?? "Former or unknown user"}
              description={dateTime.format(e.at)}
              items={[
                { label: "GitHub ID", value: e.actor },
                { label: "Event", value: e.detail },
              ]}
            />
          ),
        },
      ];
      return (
        <DataTable
          caption="Audit log"
          rows={data.events}
          rowKey={(e) => String(e.id)}
          empty={{ message: "No access events recorded yet." }}
          columns={columns}
        />
      );
    }
  }
}

class AccessDenied extends Error {}

async function fetchDirectory(
  before: number | undefined,
  signal: AbortSignal,
): Promise<Directory> {
  const response = await fetchResponse(
    "/v1/access" + (before ? "?before=" + before : ""),
    signal,
  );
  if (response.status === 401 || response.status === 403)
    throw new AccessDenied();
  if (!response.ok) throw new Error("Access request failed");
  return response.json();
}

export default function Users({
  page,
  session,
  pools,
  active,
}: {
  page: UsersPage;
  session: EditorSession;
  pools: Pool[];
  active: () => boolean;
}) {
  const [editor, setEditor] = useState<Editor>();
  const [notice, setNotice] = useState<{ error: boolean; text: string }>();
  const [link, setLink] = useState("");
  const [saving, setSaving] = useState(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const directory = useInfiniteQuery(
    {
      queryKey: ["access", useId()],
      initialPageParam: undefined as number | undefined,
      queryFn: ({ pageParam, signal }) => fetchDirectory(pageParam, signal),
      getNextPageParam: (last) =>
        last.events.length === 100 && (last.events.at(-1)?.id ?? 0) > 1
          ? last.events.at(-1)?.id
          : undefined,
      // New data comes from Refresh or an acknowledged edit. A reconnect or the
      // global Refresh must not give an open editor a newer revision than the
      // grants it loaded.
      enabled: !editor,
      refetchOnReconnect: false,
      gcTime: 0,
    },
    queries,
  );
  const pages = directory.data?.pages;
  const data = pages?.[0];
  const changed = pages?.some((part) => part.revision !== data?.revision);
  const busy = saving || directory.isFetching;
  const current = () => mounted.current && active();

  function reject(text: string) {
    setNotice({ error: true, text });
  }
  async function refresh() {
    const result = await directory.refetch();
    if (current() && result.error instanceof AccessDenied) setLink("");
  }
  async function change(action: string, fields: object) {
    if (!data || busy || !current()) return;
    setSaving(true);
    setNotice(undefined);
    setLink("");
    try {
      const response = await send("/v1/access", session, "POST", {
        revision: data.revision,
        action,
        ...fields,
      });
      const result = await response.json();
      if (!current()) return;
      if (!response.ok) {
        reject(
          result.message ?? "Couldn’t change access. Refresh and try again.",
        );
        if ([401, 403, 409].includes(response.status)) {
          setEditor(undefined);
          await refresh();
        }
        return;
      }
      if (result.link) setLink(inviteUrl(location.origin, result.link));
      setEditor(undefined);
      setNotice({ error: false, text: "Access settings saved." });
      await refresh();
    } catch {
      if (current())
        reject("Couldn’t confirm the change. Refresh to check access.");
    } finally {
      if (current()) setSaving(false);
    }
  }
  function edit(next?: Editor) {
    setNotice(undefined);
    setLink("");
    setEditor(next);
  }
  const entry = newEntry[page];
  const count = directory.isError ? 0 : (data?.requests.length ?? 0);
  const available = data && !directory.isError && !changed;
  return (
    <PageShell
      header={
        <PageHeader
          as="h2"
          title={usersPages.find((item) => item.id === page)?.label}
          status={
            pageHelp[page] ? <InfoTip text={pageHelp[page]} /> : undefined
          }
          actions={
            !editor &&
            available &&
            entry && (
              <ActionButton
                icon="plus"
                disabled={busy}
                onClick={() => edit(entry.editor)}
              >
                {entry.label}
              </ActionButton>
            )
          }
        />
      }
      sideMenu={
        <SideMenu
          ariaLabel="Users"
          activeId={page}
          items={usersPages.map(({ id, label }) => ({
            id,
            label,
            href: dashboardHref({ section: "users", page: id }),
            badge:
              id === "requests" && count > 0 ? (
                <StatusBadge size="compact" dot={false} tone="attention">
                  {count}
                </StatusBadge>
              ) : undefined,
          }))}
        />
      }
    >
      {link && !(directory.error instanceof AccessDenied) && (
        <FormField
          label="Copy this single-use link now"
          htmlFor="access-invite"
        >
          <Input
            id="access-invite"
            readOnly
            value={link}
            onFocus={(e) => e.target.select()}
          />
        </FormField>
      )}
      {directory.isError || changed ? (
        <UnavailableState
          message={
            directory.error instanceof AccessDenied
              ? "Access denied. Check your permissions."
              : changed
                ? "Access changed while loading the audit log."
                : "Couldn’t load access settings. Check your connection."
          }
          action={
            <Button disabled={busy} onClick={() => void refresh()}>
              Retry
            </Button>
          }
        />
      ) : !data ? (
        <EmptyState message="Loading access settings…" />
      ) : (
        <>
          {notice && (
            <Alert tone={notice.error ? "critical" : "good"}>
              {notice.text}
            </Alert>
          )}
          <fieldset
            disabled={busy}
            className="m-0 grid min-w-0 gap-4 border-0 p-0"
          >
            {editor ? (
              <AccessEditor
                editor={editor}
                data={data}
                pools={pools}
                cancel={() => edit()}
                reject={reject}
                save={(fields) => void change(editor.action, fields)}
              />
            ) : (
              <AccessTable
                page={page}
                data={
                  page === "audit"
                    ? {
                        ...data,
                        events: (pages ?? []).flatMap((p) => p.events),
                      }
                    : data
                }
                pools={pools}
                edit={edit}
                change={change}
              />
            )}
            {page === "audit" && directory.hasNextPage && (
              <div>
                <Button onClick={() => void directory.fetchNextPage()}>
                  Older events
                </Button>
              </div>
            )}
          </fieldset>
        </>
      )}
    </PageShell>
  );
}
