import { randomBytes } from "node:crypto";
import {
  guard,
  GuardFailedError,
  type BatchRunner,
  type BatchStatement,
} from "../../../packages/control/store/batch.ts";
import {
  insertSessionArgs,
  insertSessionSql,
} from "../../../packages/control/store/contracts.ts";
import {
  capabilities,
  combineGrants,
  isPoolId,
  isRole,
  type Binding,
  type GitHubGrants,
  type PermissionSet,
} from "../auth/grants.ts";
import type { GitHubAuth, SessionRecord } from "../auth/github.ts";

interface Account {
  id: number;
  login: string;
}
interface User extends Account {
  direct: Binding[];
  suspended: boolean;
}
interface Team {
  name: string;
  members: number[];
  grants: Binding[];
}
interface Invite {
  id: string;
  target?: Account;
  hash?: string;
  expiresAt: number;
  grants: Binding[];
}
interface Policy {
  users: User[];
  teams: Team[];
  permissions: PermissionSet[];
  invites: Invite[];
}

class AccessError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

function valid(
  ok: unknown,
  message = "Check the access settings.",
): asserts ok {
  if (!ok) throw new AccessError(message);
}

function accountId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function bindings(input: unknown, policy: Policy): Binding[] {
  valid(Array.isArray(input));
  return input.map((item) => {
    valid(
      item &&
        typeof item.role === "string" &&
        (isRole(item.role) ||
          policy.permissions.some((p) => p.name === item.role)),
      "Select an existing role or permission set.",
    );
    valid(
      item.pool === "*" || (isPoolId(item.pool) && item.pool.length <= 128),
      "Enter a pool ID or *.",
    );
    return { role: item.role, pool: item.pool };
  });
}

function effective(policy: Policy, env: GitHubGrants, id: number) {
  const base = env.summarize(id);
  const user = policy.users.find((u) => u.id === id);
  if (user?.suspended && base?.role !== "admin") return null;
  const teamGrants = policy.teams
    .filter((t) => t.members.includes(id))
    .flatMap((t) => t.grants);
  return combineGrants(
    base,
    [...(user?.direct ?? []), ...teamGrants],
    policy.permissions,
  );
}

function administrators(policy: Policy, env: GitHubGrants) {
  const ids = new Set([
    ...policy.users.map((u) => u.id),
    ...env.entries().map(([id]) => id),
  ]);
  return [...ids].filter((id) => {
    if (env.allows(id, "manage-users", { kind: "installation" })) return true;
    const user = policy.users.find((u) => u.id === id);
    if (user?.suspended) return false;
    const admin = (b: Binding) => b.role === "admin" && b.pool === "*";
    return (
      user?.direct.some(admin) ||
      policy.teams.some((t) => t.members.includes(id) && t.grants.some(admin))
    );
  });
}

function audit(actor: number, action: string, detail: string): BatchStatement {
  return {
    sql: "INSERT INTO access_events (at, actor, action, detail) VALUES ({{now}}, $actor, $action, $detail)",
    args: { $actor: actor, $action: action, $detail: detail },
  };
}

function revisionGuard(revision: number) {
  return guard(
    "access-revision",
    "(SELECT revision FROM access_policy WHERE id = 1) = $revision",
    { $revision: revision },
  );
}

function save(policy: Policy): BatchStatement {
  return {
    sql: "UPDATE access_policy SET revision = revision + 1, document = $document WHERE id = 1",
    args: { $document: JSON.stringify(policy) },
  };
}

export function createAccess(
  store: BatchRunner,
  env: GitHubGrants,
  now: () => number,
  github = globalThis.fetch as (
    url: string,
    init: RequestInit,
  ) => Promise<Response>,
) {
  let cached: { revision: number; policy: Policy } | undefined;

  async function load() {
    // A guard selects the primary even on Bunny. Never reauthorize an operation from a lagging replica.
    const [, rows] = await store.runBatch([
      guard(
        "access-policy",
        "EXISTS (SELECT 1 FROM access_policy WHERE id = 1)",
      ),
      { sql: "SELECT revision, document FROM access_policy WHERE id = 1" },
    ]);
    const row = rows![0]!;
    cached = {
      revision: Number(row.revision),
      policy: JSON.parse(String(row.document)) as Policy,
    };
    return cached;
  }

  async function resolve(id: number, revision?: number) {
    // Session reads get the revision from the primary alongside the revocation flag.
    if (revision === 0) return env.summarize(id);
    const current =
      cached && revision === cached.revision ? cached : await load();
    return effective(current.policy, env, id);
  }

  async function signIn(
    record: SessionRecord,
    inviteHash: string | undefined,
    signal: AbortSignal,
    retry = true,
  ) {
    const { githubUserId: id, login } = record;
    const { policy: original, revision } = await load();
    const policy = structuredClone(original);
    const user = policy.users.find((u) => u.id === id);
    const time = now();
    const accepted = user?.suspended
      ? []
      : policy.invites.filter(
          (i) =>
            i.expiresAt > time &&
            (i.target?.id === id || (inviteHash && i.hash === inviteHash)) &&
            combineGrants(null, i.grants, policy.permissions),
        );
    const statements: BatchStatement[] = [revisionGuard(revision)];
    if (accepted.length) {
      const grants = accepted.flatMap((i) => i.grants);
      if (user) user.direct.push(...grants);
      else policy.users.push({ id, login, suspended: false, direct: grants });
      policy.invites = policy.invites.filter((i) => !accepted.includes(i));
      statements.push(
        guard("invite-expiry", "{{now}} < $expiry", {
          $expiry: Math.min(...accepted.map((i) => i.expiresAt)),
        }),
        save(policy),
        ...accepted.map((i) => audit(id, "Accepted invite", i.id)),
      );
    }
    const grant = effective(policy, env, id);
    statements.push(
      {
        sql: `INSERT INTO access_identities (account_id, login, last_sign_in, requested_at)
        VALUES ($id, $login, CASE WHEN $allowed THEN {{now}} END, CASE WHEN $request THEN {{now}} END)
        ON CONFLICT(account_id) DO UPDATE SET login = excluded.login,
        last_sign_in = coalesce(excluded.last_sign_in, access_identities.last_sign_in), requested_at = excluded.requested_at`,
        args: {
          $id: id,
          $login: login,
          $allowed: grant ? 1 : 0,
          $request: !grant && !user?.suspended ? 1 : 0,
        },
      },
      audit(id, grant ? "Signed in" : "Denied sign-in", login),
    );
    if (!grant && !user?.suspended) {
      // Limit first-time requests independently of profiles for existing users.
      statements.push({
        sql: `DELETE FROM access_identities WHERE account_id IN (
          SELECT account_id FROM access_identities
          WHERE last_sign_in IS NULL AND requested_at IS NOT NULL
          ORDER BY requested_at DESC, account_id DESC LIMIT -1 OFFSET 1000
        )`,
      });
    }
    if (grant) {
      // Use the same insert and validation as SessionStore.create, in the invite transaction.
      const args = insertSessionArgs(record);
      let index = 0;
      statements.push(
        { sql: "DELETE FROM web_sessions WHERE expires_at <= {{now}}" },
        {
          sql: insertSessionSql.replaceAll("?", () => `$p${index++}`),
          args: Object.fromEntries(args.map((v, i) => [`$p${i}`, v])),
        },
      );
    }
    signal.throwIfAborted();
    try {
      await store.runBatch(statements);
    } catch (error) {
      // Re-evaluate once if another callback consumed the link or an admin changed access.
      if (!(error instanceof GuardFailedError) || !retry) throw error;
      return signIn(record, inviteHash, signal, false);
    }
    return grant;
  }

  async function lookup(login: unknown): Promise<Account> {
    valid(
      typeof login === "string" && /^[a-zA-Z0-9-]{1,39}$/.test(login),
      "Enter a GitHub login.",
    );
    const result = await github("https://api.github.com/users/" + login, {
      method: "GET",
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "MagicKites",
      },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (result.status === 404)
      throw new AccessError("GitHub account not found.", 404);
    if (!result.ok) throw new AccessError("GitHub lookup unavailable.", 502);
    const user = await result.json();
    valid(
      accountId(user?.id) &&
        typeof user.login === "string" &&
        user.login.toLowerCase() === login.toLowerCase() &&
        user.type === "User",
      "Choose a GitHub user account.",
    );
    return { id: user.id, login: user.login };
  }

  async function view(policy: Policy, revision: number, before: number) {
    const [, identities, events] = await store.runBatch([
      revisionGuard(revision),
      {
        sql: "SELECT account_id AS id, login, last_sign_in AS lastSignIn, requested_at AS requestedAt FROM access_identities",
      },
      {
        sql: "SELECT * FROM access_events WHERE id < $before ORDER BY id DESC LIMIT 100",
        args: { $before: before },
      },
    ]);
    const profiles = new Map(identities!.map((row) => [Number(row.id), row]));
    const admins = administrators(policy, env);
    const ids = new Set([
      ...policy.users.map((u) => u.id),
      ...env.entries().map(([id]) => id),
    ]);
    const users = [...ids].map((id) => {
      const user = policy.users.find((u) => u.id === id);
      const profile = profiles.get(id);
      const bootstrap = env.summarize(id);
      return {
        id,
        login: profile?.login ?? user?.login ?? null,
        lastSignIn: profile?.lastSignIn ?? null,
        direct: user?.direct ?? [],
        bootstrap,
        suspended: Boolean(user?.suspended && bootstrap?.role !== "admin"),
        active: Boolean(effective(policy, env, id)),
        lastAdmin: admins.length === 1 && admins[0] === id,
      };
    });
    return Response.json({
      revision,
      users,
      teams: policy.teams,
      permissions: policy.permissions,
      capabilities,
      invites: policy.invites.map(({ hash, ...invite }) => invite),
      requests: identities!.filter(
        (row) => row.requestedAt && !effective(policy, env, Number(row.id)),
      ),
      events,
    });
  }

  async function edit(
    body: Record<string, unknown>,
    actor: number,
    original: Policy,
    revision: number,
  ) {
    if (body.revision !== revision)
      throw new AccessError("Access changed. Refresh and try again.", 409);
    const policy = structuredClone(original);
    const { action, name, id } = body;
    const statements: BatchStatement[] = [revisionGuard(revision)];
    let detail: string;
    let link: string | undefined;
    const known = (id: number) =>
      env.roleFor(id) || policy.users.some((u) => u.id === id);
    switch (action) {
      case "add":
      case "approve":
      case "update":
      case "suspend":
      case "resume":
      case "remove":
      case "ignore": {
        let account: Account;
        if (action === "add") account = await lookup(body.login);
        else {
          valid(accountId(id));
          const [, rows] = await store.runBatch([
            revisionGuard(revision),
            {
              sql: "SELECT login, requested_at FROM access_identities WHERE account_id = $id",
              args: { $id: id },
            },
          ]);
          const row = rows![0];
          if (action === "approve" || action === "ignore")
            valid(row?.requested_at, "This request is no longer open.");
          else valid(known(id), "Unknown account.");
          account = {
            id,
            login: String(
              row?.login ?? policy.users.find((u) => u.id === id)?.login ?? "",
            ),
          };
        }
        const uid = account.id;
        const user = policy.users.find((u) => u.id === uid);
        if (action === "add") valid(!known(uid), "Edit this account in Users.");
        statements.push({
          sql:
            action === "remove" || (action === "ignore" && !known(uid))
              ? "DELETE FROM access_identities WHERE account_id = $id"
              : "UPDATE access_identities SET requested_at = NULL WHERE account_id = $id",
          args: { $id: uid },
        });
        if (action === "remove" || action === "suspend") {
          valid(
            env.roleFor(uid) !== "admin",
            "Environment Admins are protected.",
          );
          if (action === "remove") {
            valid(!env.roleFor(uid), "Remove the environment grant first.");
            policy.users = policy.users.filter((u) => u.id !== uid);
            for (const team of policy.teams)
              team.members = team.members.filter((member) => member !== uid);
            policy.invites = policy.invites.filter((i) => i.target?.id !== uid);
          } else if (user) user.suspended = true;
          else policy.users.push({ ...account, direct: [], suspended: true });
        } else if (action === "resume") {
          valid(user?.suspended);
          user.suspended = false;
        } else if (action !== "ignore") {
          const direct = bindings(body.grants, policy);
          if (action === "approve")
            valid(
              combineGrants(null, direct, policy.permissions),
              "Choose a grant that applies to this scope.",
            );
          if (user) user.direct = direct;
          else policy.users.push({ ...account, direct, suspended: false });
        }
        detail = JSON.stringify({
          id: uid,
          direct: policy.users.find((u) => u.id === uid)?.direct,
        });
        break;
      }
      case "team":
      case "permission":
      case "delete-team":
      case "delete-permission": {
        valid(
          typeof name === "string" &&
            /^[a-zA-Z0-9][a-zA-Z0-9 _-]{0,63}$/.test(name) &&
            !isRole(name),
          "Enter a distinct name.",
        );
        if (action === "team" || action === "delete-team") {
          policy.teams = policy.teams.filter((t) => t.name !== name);
          if (action === "team") {
            valid(
              Array.isArray(body.members) &&
                body.members.every((v) => accountId(v) && known(v)),
              "Select existing users.",
            );
            policy.teams.push({
              name,
              members: [...new Set<number>(body.members)],
              grants: bindings(body.grants, policy),
            });
          }
          detail = JSON.stringify(
            policy.teams.find((t) => t.name === name) ?? name,
          );
        } else {
          policy.permissions = policy.permissions.filter(
            (p) => p.name !== name,
          );
          if (action === "permission") {
            valid(
              Array.isArray(body.capabilities) &&
                body.capabilities.length &&
                body.capabilities.every((c) => capabilities.includes(c)),
            );
            policy.permissions.push({
              name,
              capabilities: [...new Set(body.capabilities)],
            });
          } else {
            const all = [
              ...policy.users.flatMap((u) => u.direct),
              ...policy.teams.flatMap((t) => t.grants),
              ...policy.invites.flatMap((i) => i.grants),
            ];
            valid(
              !all.some((b) => b.role === name),
              "This permission set is still in use.",
            );
          }
          detail = JSON.stringify(
            policy.permissions.find((p) => p.name === name) ?? name,
          );
        }
        break;
      }
      case "invite": {
        valid(
          typeof body.hours === "number" &&
            Number.isInteger(body.hours) &&
            body.hours >= 1 &&
            body.hours <= 720,
        );
        const grants = bindings(body.grants, policy);
        valid(
          combineGrants(null, grants, policy.permissions),
          "Choose a grant that applies to this scope.",
        );
        const invite: Invite = {
          id: crypto.randomUUID(),
          expiresAt: now() + body.hours * 3600000,
          grants,
        };
        if (body.login) invite.target = await lookup(body.login);
        else {
          link = randomBytes(32).toString("base64url");
          invite.hash = new Bun.CryptoHasher("sha256")
            .update(link)
            .digest("base64url");
        }
        policy.invites.push(invite);
        detail = JSON.stringify({
          id: invite.id,
          target: invite.target?.id,
          expiresAt: invite.expiresAt,
          grants,
        });
        break;
      }
      case "revoke-invite":
        valid(
          typeof id === "string" && policy.invites.some((i) => i.id === id),
        );
        policy.invites = policy.invites.filter((i) => i.id !== id);
        detail = id;
        break;
      default:
        throw new AccessError("Unknown access change.");
    }
    if (
      administrators(original, env).length &&
      !administrators(policy, env).length
    ) {
      throw new AccessError("Keep at least one installation Admin.", 409);
    }
    const revoked = [
      ...new Set([
        ...original.users.map((u) => u.id),
        ...env.entries().map(([uid]) => uid),
      ]),
    ].filter(
      (uid) => effective(original, env, uid) && !effective(policy, env, uid),
    );
    if (revoked.length)
      statements.push({
        sql: "UPDATE web_sessions SET revoked_at = {{now}} WHERE revoked_at IS NULL AND github_user_id IN (SELECT value FROM json_each($ids))",
        args: { $ids: JSON.stringify(revoked) },
      });
    statements.push(save(policy), audit(actor, action, detail));
    await store.runBatch(statements);
    return Response.json({ saved: true, link });
  }

  async function handle(request: Request, auth: GitHubAuth): Promise<Response> {
    try {
      const user = await auth.readPrincipal(request);
      if (!user)
        return Response.json(
          { error: "authentication-required" },
          { status: 401 },
        );
      if (!env.allows(user, "manage-users", { kind: "installation" })) {
        if (request.method === "POST") {
          await store.runBatch([
            audit(
              user.githubUserId,
              "Denied access management",
              request.method,
            ),
          ]);
        }
        throw new AccessError("Forbidden.", 403);
      }
      const { policy, revision } = await load();
      if (
        !effective(
          policy,
          env,
          user.githubUserId,
        )?.capabilities.installation.includes("manage-users")
      ) {
        throw new AccessError("Forbidden.", 403);
      }
      if (request.method === "GET") {
        const before = Number(
          new URL(request.url).searchParams.get("before") ??
            Number.MAX_SAFE_INTEGER,
        );
        valid(accountId(before));
        return await view(policy, revision, before);
      }
      if (request.method !== "POST")
        throw new AccessError("Method not allowed.", 405);
      valid(
        request.headers.get("Content-Type")?.startsWith("application/json"),
      );
      const body = await request.json().catch(() => null);
      valid(body && typeof body === "object" && !Array.isArray(body));
      return await edit(body, user.githubUserId, policy, revision);
    } catch (error) {
      if (error instanceof AccessError)
        return Response.json(
          { message: error.message },
          { status: error.status },
        );
      if (error instanceof GuardFailedError)
        return Response.json(
          { message: "Access changed. Refresh and try again." },
          { status: 409 },
        );
      return Response.json(
        { message: "Access settings unavailable." },
        { status: 503 },
      );
    }
  }
  async function adminGuard(id: number) {
    const { policy, revision } = await load();
    return administrators(policy, env).includes(id)
      ? revisionGuard(revision)
      : null;
  }
  async function approvalGuard(id: number, poolId: string) {
    const { policy, revision } = await load();
    const grant = effective(policy, env, id);
    const scope = { kind: "pool", poolId } as const;
    if (!grant) return null;
    const subject = { githubUserId: id, grant };
    return env.allows(subject, "view-status", scope) &&
      env.allows(subject, "approve-github-job", scope)
      ? revisionGuard(revision)
      : null;
  }
  return { signIn, resolve, handle, adminGuard, approvalGuard };
}
