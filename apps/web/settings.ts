import {
  humanizeCode,
  serverErrorReasons,
  serverFieldLabels,
} from "./dashboard-labels.ts";
import { releaseFailure } from "./releases-model.ts";
import { toast } from "./ui/toast-store.ts";

export type PoolScopes = Partial<Record<string, "*" | readonly string[]>>;

interface PoolAccess {
  pools?: "*" | readonly string[];
  scopes?: PoolScopes;
}

export function poolCapabilities(
  session: PoolAccess & { capabilities: { pool: readonly string[] } },
  id: string,
) {
  // Built-in roles share a single pool list. Mixed grants specify it per action.
  if (!session.scopes) {
    const { pools } = session;
    return pools === undefined || pools === "*" || pools.includes(id)
      ? session.capabilities.pool
      : [];
  }
  return session.capabilities.pool.filter((action) => {
    const scope = session.scopes?.[action];
    return scope === "*" || scope?.includes(id);
  });
}

/** Which optional pool pages, Settings and Runner setup, the user may open. */
export function poolPageAccess(
  session: PoolAccess & { capabilities: { pool: readonly string[] } },
  id: string,
) {
  const caps = poolCapabilities(session, id);
  return {
    settings: caps.includes("view-policy"),
    configure:
      caps.includes("set-pool-region") ||
      caps.includes("set-runner-resources") ||
      caps.includes("set-runner-name-pattern"),
  };
}

export function isInstallationAdmin(
  session: PoolAccess & { role?: string; githubUserId?: number },
): session is typeof session & { githubUserId: number } {
  return (
    session.role === "admin" &&
    session.pools === "*" &&
    !session.scopes &&
    session.githubUserId !== undefined
  );
}

export interface EditorSession extends PoolAccess {
  role?: string;
  githubUserId?: number;
  csrfToken: string;
  capabilities: { pool: string[]; installation: string[] };
}

// A write may finish after sign-out or a change of grants.
let notificationGeneration = 0;
export function resetActionNotifications() {
  notificationGeneration++;
  toast.clear();
}

export async function send(
  path: string,
  session: EditorSession,
  method: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  const generation = notificationGeneration;
  const pool = /^\/v1\/pools\/([a-z0-9-]+)\/release$/.exec(path)?.[1];
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
    headers:
      body === undefined
        ? { "X-CSRF-Token": session.csrfToken, ...headers }
        : {
            "Content-Type": "application/json",
            "X-CSRF-Token": session.csrfToken,
            ...headers,
          },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(9_000),
  }).catch((error: unknown) => {
    if (generation === notificationGeneration)
      toast.error(
        pool
          ? `Version change not confirmed for pool ${pool}`
          : "Action not confirmed",
        "Check the current settings before trying again.",
      );
    throw error;
  });
  if (response.ok || (path === "/auth/logout" && response.status === 401))
    return response;
  // Leave the response readable for the form's own field and retry handling.
  const refusal = (await response
    .clone()
    .json()
    .catch(() => null)) as Record<string, unknown> | null;
  if (
    generation !== notificationGeneration ||
    (path === "/v1/jobs/reorder" &&
      response.status === 409 &&
      refusal?.requiresFallback === true)
  )
    return response;
  const data: FailureBody = {};
  if (typeof refusal?.error === "string") data.error = refusal.error;
  if (typeof refusal?.message === "string") data.message = refusal.message;
  if (typeof refusal?.field === "string") data.field = refusal.field;
  if (pool && (response.status === 409 || response.status === 503)) {
    const detail =
      typeof refusal?.detail === "string" ? refusal.detail : data.message;
    const message = releaseFailure(data.error, detail);
    if (response.status === 409 && data.error === "unchanged")
      toast.info(`Version unchanged for pool ${pool}`, message);
    else toast.error(`Version change failed for pool ${pool}`, message);
  } else {
    toast.error(
      pool ? `Version change failed for pool ${pool}` : "Action failed",
      response.status === 409
        ? data.message || "This action conflicts with the current state."
        : formatFailure(response.status, data),
    );
  }
  return response;
}

export interface FailureBody {
  error?: string;
  field?: string;
  message?: string;
}

function resolveFieldLabel(
  field: string | undefined,
  labels: Readonly<Record<string, string>>,
): string | undefined {
  if (!field) return undefined;
  if (Object.hasOwn(labels, field)) return labels[field];
  const leaf = field.includes(".")
    ? field.slice(field.lastIndexOf(".") + 1)
    : field;
  if (Object.hasOwn(labels, leaf)) return labels[leaf];
  if (Object.hasOwn(serverFieldLabels, field)) return serverFieldLabels[field];
  if (Object.hasOwn(serverFieldLabels, leaf)) return serverFieldLabels[leaf];
  return undefined;
}

/** Format a failed write from its HTTP status and already-parsed JSON body. */
export function formatFailure(
  status: number,
  data: FailureBody | null | undefined,
  labels: Readonly<Record<string, string>> = {},
): string {
  if (status === 409)
    return "Someone else changed these settings. They have been reloaded.";
  if (status === 403) return "Your role doesn't allow this change.";
  const body = data ?? {};
  const label = resolveFieldLabel(body.field, labels);
  if (body.message) return label ? `${label}: ${body.message}` : body.message;
  if (body.field) {
    if (label) return `Check ${label}.`;
    const humanizedField = humanizeCode(body.field);
    return humanizedField
      ? `Check ${humanizedField}.`
      : "Check the highlighted field.";
  }
  if (body.error && Object.hasOwn(serverErrorReasons, body.error)) {
    return `The change couldn't be saved. ${serverErrorReasons[body.error]}`;
  }
  if (body.error) {
    const humanizedError = humanizeCode(body.error);
    if (humanizedError)
      return `The change couldn't be saved: ${humanizedError}.`;
  }
  return "The change couldn't be saved.";
}

/** A short message for a failed write, naming the field when the server did, by its label when one is given. */
export async function failure(
  response: Response,
  labels: Readonly<Record<string, string>> = {},
): Promise<string> {
  const data = (await response.json().catch(() => ({}))) as FailureBody;
  return formatFailure(response.status, data, labels);
}

/** The first control a form's constraint check refused, so one status can name it. Later ones in the same check give null. */
export function firstInvalid(
  target: EventTarget,
  form: HTMLFormElement,
): HTMLInputElement | HTMLSelectElement | null {
  if (!(
    target instanceof HTMLInputElement || target instanceof HTMLSelectElement
  ))
    return null;
  return form.querySelector("input:invalid, select:invalid") === target
    ? target
    : null;
}
