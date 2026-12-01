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

/** A short message for a failed write, naming the field when the server did, by its label when one is given. */
export async function failure(response: Response, labels: Readonly<Record<string, string>> = {}): Promise<string> {
  const data = await response.json().catch(() => ({})) as { error?: string; field?: string; message?: string };
  if (response.status === 409) return "Someone else changed these settings. They have been reloaded.";
  if (response.status === 403) return "Your role doesn't allow this change.";
  const label = data.field && Object.hasOwn(labels, data.field) ? labels[data.field] : undefined;
  if (data.message) return label ? `${label}: ${data.message}` : data.message;
  if (data.field) return `Check ${label ?? data.field}.`;
  return data.error ? `The change was refused (${data.error}).` : "The change couldn't be saved.";
}

/** The first control a form's constraint check refused, so one status can name it. Later ones in the same check give null. */
export function firstInvalid(target: EventTarget, form: HTMLFormElement): HTMLInputElement | HTMLSelectElement | null {
  if (!(target instanceof HTMLInputElement || target instanceof HTMLSelectElement)) return null;
  return form.querySelector("input:invalid, select:invalid") === target ? target : null;
}
