export interface EditorSession {
  csrfToken: string;
  capabilities: { pool: string[]; installation: string[] };
}

export async function send(path: string, session: EditorSession, method: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(path, {
    method,
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
    headers: body === undefined
      ? { "X-CSRF-Token": session.csrfToken, ...headers }
      : { "Content-Type": "application/json", "X-CSRF-Token": session.csrfToken, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(9_000),
  });
}

export interface FailureBody {
  error?: string;
  field?: string;
  message?: string;
}

/** Format a failed write from its HTTP status and already-parsed JSON body. */
export function formatFailure(
  status: number,
  data: FailureBody | null | undefined,
  labels: Readonly<Record<string, string>> = {},
): string {
  if (status === 409) return "Someone else changed these settings. They have been reloaded.";
  if (status === 403) return "Your role doesn't allow this change.";
  const body = data ?? {};
  const label = body.field && Object.hasOwn(labels, body.field) ? labels[body.field] : undefined;
  if (body.message) return label ? `${label}: ${body.message}` : body.message;
  if (body.field) return `Check ${label ?? body.field}.`;
  return body.error ? `The change was refused (${body.error}).` : "The change couldn't be saved.";
}

/** A short message for a failed write, naming the field when the server did, by its label when one is given. */
export async function failure(response: Response, labels: Readonly<Record<string, string>> = {}): Promise<string> {
  const data = await response.json().catch(() => ({})) as FailureBody;
  return formatFailure(response.status, data, labels);
}

/** The first control a form's constraint check refused, so one status can name it. Later ones in the same check give null. */
export function firstInvalid(target: EventTarget, form: HTMLFormElement): HTMLInputElement | HTMLSelectElement | null {
  if (!(target instanceof HTMLInputElement || target instanceof HTMLSelectElement)) return null;
  return form.querySelector("input:invalid, select:invalid") === target ? target : null;
}
