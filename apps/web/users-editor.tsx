import { useId, useRef, useState, type FormEvent } from "react";
import {
  isPoolId,
  type Binding,
  type PermissionSet,
} from "../manager/auth/grants.ts";
import {
  Button,
  Checkbox,
  FormField,
  FormSection,
  Input,
  Label,
  NativeSelect,
  Panel,
  TechnicalDetails,
} from "./ui/index.ts";
import { formGridClasses } from "./ui/form-section.tsx";
import type { Directory } from "./users.tsx";

type Pool = { id: string; name: string };
export type Editor =
  | { action: "add" | "invite" }
  | { action: "approve"; request: Directory["requests"][number] }
  | { action: "update"; user: Directory["users"][number] }
  | { action: "team"; team?: Directory["teams"][number] }
  | { action: "permission"; permission?: PermissionSet };

const saves = {
  add: "Add user",
  invite: "Create invite",
  approve: "Approve",
  update: "Save direct grants",
  team: "Save team",
  permission: "Save permission set",
};
const builtIns = {
  "read-only": "Read only",
  manager: "Manager",
  admin: "Admin",
};
export function roleName(role: string) {
  return Object.hasOwn(builtIns, role)
    ? builtIns[role as keyof typeof builtIns]
    : role + " (permission set)";
}
export function capabilityName(code: string) {
  return (code.charAt(0).toUpperCase() + code.slice(1))
    .replaceAll("-", " ")
    .replace("github", "GitHub");
}
export function poolName(id: string, pools: Pool[]) {
  return id === "*"
    ? "Installation and all pools"
    : pools.find((p) => p.id === id)?.name || id;
}

export function accessLabel(grants: Binding[], pools: Pool[]) {
  return (
    grants
      .map((g) => roleName(g.role) + " · " + poolName(g.pool, pools))
      .join(", ") || "No grants"
  );
}
const scopeHelp =
  "Choose Installation and all pools for actions such as managing users.";
const firstGrant = [{ role: "read-only", pool: "" }];
const valueClasses = "text-[length:var(--text-sm)] text-[var(--ink)]";

function GrantRow({
  grant,
  permissions,
  pools,
  remove,
}: {
  grant: Binding;
  permissions: PermissionSet[];
  pools: Pool[];
  remove: () => void;
}) {
  // Fleet can arrive after the editor. Only an explicit choice enters manual mode.
  const [scope, setScope] = useState(grant.pool);
  const manual = scope === ":";
  const missing =
    scope !== "" &&
    scope !== "*" &&
    !manual &&
    !pools.some((p) => p.id === scope);
  const id = useId();
  return (
    <Panel>
      <div className="grid min-w-0 items-end gap-3 sm:grid-cols-[1fr_1fr_auto]">
        <FormField label="Role or permission set" htmlFor={id + "-role"}>
          <div className="grid min-w-0 grid-cols-1">
            <NativeSelect
              id={id + "-role"}
              name="role"
              defaultValue={grant.role}
            >
              {[
                ...Object.keys(builtIns),
                ...permissions.map((p) => p.name),
              ].map((role) => (
                <option key={role} value={role}>
                  {roleName(role)}
                </option>
              ))}
            </NativeSelect>
          </div>
        </FormField>
        <div className="grid min-w-0 gap-2">
          <FormField label="Pools" htmlFor={id + "-scope"} help={scopeHelp}>
            <div className="grid min-w-0 grid-cols-1">
              <NativeSelect
                id={id + "-scope"}
                aria-describedby={id + "-scope-help"}
                required
                name={manual ? undefined : "pool"}
                value={scope}
                onChange={(e) => setScope(e.target.value)}
              >
                <option value="">Choose scope</option>
                <option value="*">Installation and all pools</option>
                {pools.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name || p.id}
                  </option>
                ))}
                {missing && <option value={scope}>{scope}</option>}
                <option value=":">Enter pool ID</option>
              </NativeSelect>
            </div>
          </FormField>
          {manual && (
            <FormField label="Pool ID" htmlFor={id + "-pool"}>
              <Input
                id={id + "-pool"}
                name="pool"
                required
                maxLength={128}
                defaultValue={grant.pool === "*" ? "" : grant.pool}
              />
            </FormField>
          )}
        </div>
        <Button variant="destructive" onClick={remove}>
          Remove grant
        </Button>
      </div>
    </Panel>
  );
}

function Grants({
  label,
  initial,
  permissions,
  pools,
}: {
  label: string;
  initial: Binding[];
  permissions: PermissionSet[];
  pools: Pool[];
}) {
  const [rows, setRows] = useState(() =>
    initial.map((grant, key) => ({ grant, key })),
  );
  const next = useRef(rows.length);
  return (
    <FormField label={label}>
      {rows.map((row) => (
        <GrantRow
          key={row.key}
          grant={row.grant}
          permissions={permissions}
          pools={pools}
          remove={() => setRows(rows.filter((other) => other !== row))}
        />
      ))}
      <div>
        <Button
          onClick={() =>
            setRows([
              ...rows,
              { grant: { role: "read-only", pool: "" }, key: next.current++ },
            ])
          }
        >
          Add grant
        </Button>
      </div>
    </FormField>
  );
}

export function AccessEditor({
  editor,
  data,
  pools,
  cancel,
  save,
  reject,
}: {
  editor: Editor;
  data: Directory;
  pools: Pool[];
  cancel: () => void;
  save: (fields: object) => void;
  reject: (reason: string) => void;
}) {
  const { action } = editor;
  const user = editor.action === "update" ? editor.user : undefined;
  const request = editor.action === "approve" ? editor.request : undefined;
  const team = editor.action === "team" ? editor.team : undefined;
  const permission =
    editor.action === "permission" ? editor.permission : undefined;
  const existing = team ?? permission;
  const name = user ? (user.login ?? "Awaiting sign-in") : request?.login;
  const inherited = user
    ? data.teams.filter((t) => t.members.includes(user.id))
    : [];
  const title = user
    ? "Edit " + name
    : request
      ? "Approve " + name
      : action === "team"
        ? team
          ? "Edit team"
          : "New team"
        : action === "permission"
          ? permission
            ? "Edit permission set"
            : "New permission set"
          : saves[action];

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = new FormData(event.currentTarget);
    const entry = input.get("name");
    if (
      entry &&
      !existing &&
      (action === "team" ? data.teams : data.permissions).some(
        (item) => item.name === entry,
      )
    ) {
      reject("That name exists. Edit it or choose another name.");
      return;
    }
    const scopes = input.getAll("pool");
    if (
      Array.from(
        event.currentTarget.querySelectorAll<HTMLInputElement>(
          'input[name="pool"]',
        ),
      ).some((el) => !isPoolId(el.value))
    ) {
      reject("Enter a valid pool ID or choose a scope.");
      return;
    }
    const grants = input
      .getAll("role")
      .map((role, i) => ({ role, pool: scopes[i] }));
    switch (action) {
      case "permission":
        save({ name: entry, capabilities: input.getAll("capabilities") });
        break;
      case "team":
        save({
          name: entry,
          members: input.getAll("members").map(Number),
          grants,
        });
        break;
      case "invite":
        save({
          login: input.get("login"),
          hours: Number(input.get("hours")),
          grants,
        });
        break;
      case "add":
        save({ login: input.get("login"), grants });
        break;
      default:
        save({ id: user?.id ?? request?.id, grants });
    }
  }
  return (
    <form className="min-w-0 wrap-anywhere" onSubmit={submit}>
      <FormSection
        title={title}
        footer={
          <>
            <Button onClick={cancel}>Cancel</Button>
            <Button type="submit" variant="default">
              {saves[action]}
            </Button>
          </>
        }
      >
        {(action === "add" || action === "invite") && (
          <FormField
            label="GitHub login"
            htmlFor="access-login"
            help={
              action === "invite"
                ? "Leave blank to create a single-use link."
                : undefined
            }
          >
            <Input
              name="login"
              id="access-login"
              required={action === "add"}
              aria-describedby={
                action === "invite" ? "access-login-help" : undefined
              }
            />
          </FormField>
        )}
        {action === "invite" && (
          <FormField label="Expires in hours" htmlFor="access-hours">
            <Input
              name="hours"
              id="access-hours"
              type="number"
              required
              min={1}
              max={720}
              defaultValue={24}
            />
          </FormField>
        )}
        {user && (user.bootstrap || inherited.length > 0) && (
          <div className={formGridClasses}>
            {user.bootstrap && (
              <FormField label="Environment access">
                <span className={valueClasses}>
                  {roleName(user.bootstrap.role) +
                    " · " +
                    (user.bootstrap.pools === "*"
                      ? poolName("*", pools)
                      : user.bootstrap.pools
                          .map((p) => poolName(p, pools))
                          .join(", "))}
                </span>
              </FormField>
            )}
            {inherited.map((t) => (
              <FormField key={t.name} label={"Team · " + t.name}>
                <span className={valueClasses}>
                  {accessLabel(t.grants, pools)}
                </span>
              </FormField>
            ))}
          </div>
        )}
        {(action === "team" || action === "permission") && (
          <FormField
            help={
              action === "permission"
                ? "Include View status for the dashboard and View policy for settings."
                : undefined
            }
            label={action === "team" ? "Team name" : "Name"}
            htmlFor="access-name"
          >
            <Input
              name="name"
              aria-describedby={
                action === "permission" ? "access-name-help" : undefined
              }
              id="access-name"
              required
              maxLength={64}
              readOnly={!!existing}
              defaultValue={existing?.name}
            />
          </FormField>
        )}
        {action === "team" && (
          <FormField label="Members">
            <div className="flex flex-wrap gap-3">
              {data.users.map((u) => (
                <div className="grid max-w-full min-w-0 grid-cols-1" key={u.id}>
                  <Label>
                    <Checkbox
                      name="members"
                      value={String(u.id)}
                      defaultChecked={team?.members.includes(u.id) ?? false}
                    />
                    {u.login ?? "Awaiting sign-in"}
                  </Label>
                  {!u.login && (
                    <TechnicalDetails
                      items={[{ label: "GitHub ID", value: u.id }]}
                    />
                  )}
                </div>
              ))}
            </div>
          </FormField>
        )}
        {action === "permission" ? (
          <FormField
            label="Grants"
            help="Installation actions like managing users require a grant for the whole installation."
          >
            <div className="grid gap-3 sm:grid-cols-2">
              {data.capabilities.map((c) => (
                <Label key={c}>
                  <Checkbox
                    name="capabilities"
                    value={c}
                    defaultChecked={
                      permission?.capabilities.includes(c) ?? false
                    }
                  />
                  {capabilityName(c)}
                </Label>
              ))}
            </div>
          </FormField>
        ) : (
          <Grants
            label={action === "team" ? "Team grants" : "Direct grants"}
            initial={user?.direct ?? team?.grants ?? firstGrant}
            permissions={data.permissions}
            pools={pools}
          />
        )}
        {(user || request) && (
          <TechnicalDetails
            items={[{ label: "GitHub ID", value: user?.id ?? request?.id }]}
          />
        )}
      </FormSection>
    </form>
  );
}
