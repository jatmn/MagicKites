import type { FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { NumberField, wholeNumber } from "./pool-settings.tsx";
import { fetchJson, queries } from "./queries.ts";
import { failure, send, type EditorSession } from "./settings.ts";
import { Button } from "./ui/button.tsx";
import { CardTitle } from "./ui/card.tsx";

interface Policy {
  revision: number;
  applicationQuota: number | null;
  fleetCeiling: number | null;
  actorId: string | null;
}

const path = "/v1/policies/fleet";

export function createFleetCapacity(container: HTMLElement) {
  const root = createRoot(container);
  let session: EditorSession | null = null;
  let policy: Policy | null = null;
  let request = 0;
  let lifetime = 0;
  let formKey = 0;
  let saving = false;
  let reloading = false;
  let obsolete = false;
  let dirty = false;
  let retry = false;
  let retryMessage = "";
  let status = "";

  const editing = () => dirty || container.querySelector("form:focus-within") !== null;

  function render() {
    const current = policy;
    root.render(<>
      <CardTitle>Fleet capacity</CardTitle>
      {current && <form key={formKey} className="settings-form" inert={saving || obsolete}
        onInput={() => { dirty = true; }} onSubmit={(event) => void save(event, current.revision)}>
        <div className="form-grid">
          <NumberField label="Bunny application quota" name="quota" defaultValue={current.applicationQuota ?? ""}
            hint="From the Bunny dashboard. Counts every app in the account." />
          <NumberField label="Fleet ceiling" name="ceiling" defaultValue={current.fleetCeiling ?? ""}
            hint="The most runners all pools together can run." />
        </div>
        <Button type="submit" variant="default">Save fleet capacity</Button>
      </form>}
      {/* Outside the form, which is inert while saving, so the result stays announced. */}
      <p className="notice fleet-capacity-status" role="status"
        data-tone={saving ? "loading" : status === "Saved." ? undefined : "error"}>{status}</p>
      {retry && <Button disabled={reloading} onClick={() => void retryLoad()}>Retry</Button>}
    </>);
    container.hidden = false;
  }

  async function load(message = "", preserveDraft = false, force = false): Promise<boolean> {
    const current = ++request;
    const queryKey = ["manager-capacity"] as const;
    if (force) {
      await queries.cancelQueries({ queryKey, exact: true });
      if (current !== request) return true;
      queries.removeQueries({ queryKey, exact: true });
    }
    const next = await queries.fetchQuery({
      queryKey,
      staleTime: force ? 0 : 30_000,
      queryFn: ({ signal }) => fetchJson<Policy>(path, signal),
    }).catch(() => null);
    if (current !== request) return true;
    if (!next || !Number.isSafeInteger(next.revision) ||
        (next.applicationQuota !== null && !Number.isSafeInteger(next.applicationQuota)) ||
        (next.fleetCeiling !== null && !Number.isSafeInteger(next.fleetCeiling))) {
      retry = true;
      retryMessage = message;
      status = message ? `${message} Fleet capacity could not be loaded.` : "Fleet capacity could not be loaded.";
      render();
      return false;
    }
    if (preserveDraft && policy && !obsolete && editing()) {
      if (retry) {
        retry = false;
        status = message;
        render();
      }
      return true;
    }
    policy = next;
    formKey++;
    retry = false;
    obsolete = false;
    dirty = false;
    status = message || (next.actorId === "bunny-quota-error"
      ? "Bunny refused a runner at its application limit. Enter the quota to admit runners again." : "");
    render();
    return true;
  }

  async function retryLoad() {
    const generation = lifetime;
    if (reloading || saving) return;
    reloading = true;
    render();
    try {
      await load(retryMessage, !obsolete, true);
    } finally {
      if (lifetime === generation) {
        reloading = false;
        render();
      }
    }
  }

  async function save(event: FormEvent<HTMLFormElement>, revision: number) {
    event.preventDefault();
    if (!session || saving || obsolete) return;
    const generation = lifetime;
    const fields = new FormData(event.currentTarget);
    const quota = wholeNumber(String(fields.get("quota") ?? ""));
    const ceiling = wholeNumber(String(fields.get("ceiling") ?? ""));
    if (quota === null || ceiling === null) {
      status = "Enter both the quota and the fleet ceiling as whole numbers.";
      render();
      return;
    }
    request++;
    saving = true;
    status = "Saving…";
    render();
    try {
      const response = await send(path, session, "PUT", {
        applicationQuota: quota, fleetCeiling: ceiling, revision,
      }).catch(() => null);
      if (lifetime !== generation) return;
      if (response?.ok || response?.status === 409) {
        obsolete = true;
        dirty = false;
        await load(response.ok ? "Saved." : "Fleet capacity changed before this save.", false, true);
      } else {
        const message = response ? await failure(response) : "The manager didn't answer.";
        if (lifetime === generation) status = message;
      }
    } finally {
      if (lifetime === generation) {
        saving = false;
        render();
      }
    }
  }

  function hide() {
    request++;
    lifetime++;
    policy = null;
    session = null;
    saving = false;
    reloading = false;
    obsolete = false;
    dirty = false;
    retry = false;
    retryMessage = "";
    status = "";
    container.hidden = true;
    queries.removeQueries({ queryKey: ["manager-capacity"] });
    root.render(null);
  }

  return {
    hide,
    async update(next: EditorSession) {
      if (!next.capabilities.installation.includes("set-application-quota")) {
        hide();
        return true;
      }
      session = next;
      return saving || reloading || !!policy && !obsolete && editing() ? true : await load("", true);
    },
  };
}
