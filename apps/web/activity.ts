import { el } from "./settings.ts";
import { describeActivity, type ActivityView, type AlertView } from "./activity-model.ts";

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

async function getJson<T>(path: string): Promise<T> {
  const response = await fetch(path, { credentials: "same-origin", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(9_000) });
  if (!response.ok) throw new Error("unavailable");
  return await response.json() as T;
}

/** A panel that reloads every minute while shown. */
function panel<T>(container: HTMLElement, title: string, fetchData: () => Promise<T>,
  render: (body: HTMLElement, data: T) => string | void) {
  const status = el("p", { class: "muted", role: "status" });
  const body = el("div");
  const heading = el("h2", {}, title);
  container.replaceChildren(heading, status, body);
  let timer: ReturnType<typeof setInterval> | undefined;
  let request = 0;
  const update = (data: T) => {
    const fresh = el("div");
    const label = render(fresh, data);
    heading.textContent = label || title;
    body.replaceChildren(...fresh.childNodes);
    status.textContent = "";
  };
  const load = async () => {
    const current = ++request;
    try {
      const data = await fetchData();
      // Only the newest response changes the panel: its heading and its list together.
      if (current === request) update(data);
    } catch {
      if (current === request) status.textContent = `${title} are unavailable right now.`;
    }
  };
  return {
    show() {
      container.hidden = false;
      void load();
      clearInterval(timer);
      timer = setInterval(() => { if (!document.hidden) void load(); }, 60_000);
    },
    hide() {
      clearInterval(timer);
      request++;
      container.hidden = true;
      body.replaceChildren();
      status.textContent = "";
      heading.textContent = title;
    },
    refresh: () => { if (!container.hidden) void load(); },
    unavailable(message: string) {
      if (container.hidden) return;
      request++;
      status.textContent = message;
    },
    receive(data: T) {
      if (container.hidden) return;
      request++;
      update(data);
    },
  };
}

/** Alerts for what the session can see: shown here only, never sent anywhere. */
export function createAlerts(container: HTMLElement) {
  return panel(container, "Alerts", () => getJson<{ alerts: AlertView[] }>("/v1/alerts"), (body, { alerts }) => {
    if (!alerts.length) {
      body.append(el("p", { class: "muted" }, "No alerts."));
      return;
    }
    const list = el("ul", { class: "alerts" });
    for (const alert of alerts) {
      const item = el("li", { class: `alert alert-${alert.severity}` });
      item.append(el("strong", {}, alert.severity === "critical" ? "Critical" : "Warning"), document.createTextNode(` ${alert.message}`));
      list.append(item);
    }
    body.append(list);
    // The open count, so it shows even with the list scrolled away.
    return `Alerts (${alerts.length} open)`;
  });
}

/** Recent operations with their progress and who started them, settings changes and budget events. */
export function createActivity(container: HTMLElement) {
  return panel(container, "Activity", () => getJson<{ activity: ActivityView[] }>("/v1/activity"), (body, { activity }) => {
    if (!activity.length) {
      body.append(el("p", { class: "muted" }, "Nothing has happened yet."));
      return;
    }
    const list = el("ul", { class: "activity" });
    for (const entry of activity) {
      const item = el("li");
      item.append(el("time", { datetime: new Date(entry.at).toISOString() }, dateTime.format(entry.at)), document.createTextNode(` ${describeActivity(entry)}`));
      list.append(item);
    }
    body.append(list);
  });
}

/** Up to 200 recent log lines for one runner's pod and container, read through the manager and never kept. */
export async function loadLogs(where: { runnerId: string; pod: string; container: string }, target: HTMLElement): Promise<void> {
  target.replaceChildren(el("p", { class: "muted" }, "Loading logs…"));
  try {
    const params = new URLSearchParams({ limit: "200", pod: where.pod, container: where.container });
    const { items } = await getJson<{ items: Array<{ timestamp: string; pod: string | null; container: string | null; message: string }> }>(
      `/v1/runners/${encodeURIComponent(where.runnerId)}/logs?${params}`);
    const pre = el("pre", { class: "logs" });
    pre.textContent = items.length
      ? items.map(({ timestamp, pod, container, message }) => `${timestamp} ${pod ?? ""} ${container ?? ""} ${message}`).join("\n")
      : "No log lines in the last 15 minutes.";
    target.replaceChildren(pre);
  } catch {
    target.replaceChildren(el("p", { class: "muted" }, "Logs are unavailable right now."));
  }
}
