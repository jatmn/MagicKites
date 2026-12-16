import { createPrivateKey, sign } from "node:crypto";
import { ProviderError, readProviderJson, readProviderResponse, sendProviderWrite, type ProviderFetch } from "./http.ts";

export interface AppConfig { appId: string; privateKey: string; webhookSecret: string }
export interface Installation {
  id: number;
  login: string;
  type: "User" | "Organization";
  suspendedAt: number | null;
}
export interface Repository { id: number; fullName: string; private: boolean; installationId: number }
export type AppPurpose = "jobs" | "repo-jit" | "org-jit";

function check(ok: unknown): asserts ok {
  if (!ok) throw new ProviderError("invalid-response");
}

function positive(id: unknown): id is number {
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0;
}

function jwt(config: AppConfig, now: number) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const seconds = Math.floor(now / 1000);
  const payload = encode({ alg: "RS256", typ: "JWT" }) + "." +
    encode({ iss: config.appId, iat: seconds - 60, exp: seconds + 540 });
  const key = createPrivateKey(config.privateKey);
  check(key.asymmetricKeyType === "rsa");
  return payload + "." + sign("RSA-SHA256", Buffer.from(payload), key).toString("base64url");
}

const api = "https://api.github.com";
function headers(token: string) {
  return { "User-Agent": "MagicKites", Authorization: "Bearer " + token, "X-GitHub-Api-Version": "2026-03-10" };
}

export function githubAppProvider(fetch: ProviderFetch, now: () => number) {
  async function token(config: AppConfig, installation: number, permissions: Record<string, string>,
    signal: AbortSignal, repositoryId?: number) {
    const { data } = await sendProviderWrite({
      fetch, signal, url: new URL(api + "/app/installations/" + installation + "/access_tokens"),
      method: "POST", headers: headers(jwt(config, now())),
      body: { permissions, ...(repositoryId === undefined ? {} : { repository_ids: [repositoryId] }) },
    });
    const result = data as { token: string; expires_at: string };
    const expiresAt = Date.parse(result?.expires_at);
    check(typeof result?.token === "string" && result.token && expiresAt > now() + 60_000);
    return { token: result.token, expiresAt };
  }

  async function pages(path: string, bearer: string, signal: AbortSignal, visit: (row: unknown) => void) {
    // Only advance the page on the original GitHub resource. Never forward credentials to a Link URL.
    for (let page = 1; ; page++) {
      const result = await readProviderResponse({
        fetch, signal, url: new URL(api + path + "?per_page=100&page=" + page), headers: headers(bearer), retry: false,
      });
      const rows = path === "/app/installations" ? result.data : (result.data as { repositories: unknown[] })?.repositories;
      check(Array.isArray(rows));
      for (const row of rows) visit(row);
      if (!result.headers.get("Link")?.includes('rel="next"')) return;
    }
  }

  async function inventory(config: AppConfig, signal: AbortSignal, single?: number) {
    const installations: Installation[] = [];
    const repositories: Repository[] = [];
    function add(row: unknown) {
      const item = row as { id: number; account: { type: string; login: string }; suspended_at: string | null };
      if (single === undefined && item?.account?.type === "Enterprise") return;
      check(single === undefined || item?.id === single);
      check(positive(item?.id) && (item.account?.type === "User" || item.account?.type === "Organization")
        && typeof item.account.login === "string" && item.account.login.length > 0);
      const suspendedAt = item.suspended_at == null ? null : Date.parse(item.suspended_at);
      check(suspendedAt === null || Number.isFinite(suspendedAt));
      installations.push({ id: item.id, login: item.account.login, type: item.account.type, suspendedAt });
    }
    const bearer = jwt(config, now());
    if (single === undefined) await pages("/app/installations", bearer, signal, add);
    else add(await readProviderJson({
      fetch, signal, url: new URL(api + "/app/installations/" + single), headers: headers(bearer), retry: false,
    }));
    // Discovery needs the installation's selected repository list. This transient token
    // can read metadata only and never enters the job or runner token cache.
    let index = 0;
    async function collect() {
      while (index < installations.length) {
        const installation = installations[index++]!;
        if (installation.suspendedAt !== null) continue;
        const metadata = await token(config, installation.id, { metadata: "read" }, signal);
        await pages("/installation/repositories", metadata.token, signal, row => {
          const repo = row as { id: number; full_name: string; private: boolean };
          check(positive(repo?.id) && typeof repo.full_name === "string" && typeof repo.private === "boolean");
          repositories.push({ id: repo.id, installationId: installation.id, fullName: repo.full_name, private: repo.private });
        });
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, installations.length) }, collect));
    return { installations, repositories };
  }

  function repositoryToken(config: AppConfig, installation: number, repository: number, purpose: AppPurpose) {
    const permissions: Record<AppPurpose, Record<string, string>> = {
      jobs: { actions: "read" }, "repo-jit": { administration: "write" },
      "org-jit": { organization_self_hosted_runners: "write" },
    };
    return token(config, installation, permissions[purpose], AbortSignal.timeout(5000), repository);
  }
  /** A workflow_job delivery omits the run's trigger and actors. Never use the sender as the run actor. */
  async function jobRun(bearer: string, repository: string, job: number, run: number,
    attempt: number | null, createdAt: number | null) {
    check(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repository));
    const signal = AbortSignal.timeout(8000);
    const get = (path: string) => readProviderJson({
      fetch, signal, url: new URL(api + "/repos/" + repository + "/actions/" + path), headers: headers(bearer), retry: false,
    });
    if (attempt === null || createdAt === null) {
      const row = await get("jobs/" + job) as { id: number; run_id: number; run_attempt: number; created_at: string };
      check(row?.id === job && row.run_id === run);
      attempt ??= row.run_attempt;
      createdAt ??= Date.parse(row.created_at);
      check(positive(attempt) && Number.isFinite(createdAt));
    }
    const data = await get("runs/" + run + "/attempts/" + attempt) as {
      id: number; run_attempt: number; event: string; actor?: { login: string }; triggering_actor?: { login: string };
    };
    check(data?.id === run && data.run_attempt === attempt && typeof data.event === "string" && data.event);
    const login = (user?: { login: string }) => typeof user?.login === "string" ? user.login : null;
    return { attempt, createdAt, event: data.event, actor: login(data.actor), triggeringActor: login(data.triggering_actor) };
  }

  return { inventory, repositoryToken, jobRun };
}
