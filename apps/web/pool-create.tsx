import { useRef, useState, type FormEvent } from "react";
import { DialogHeading, openDialog } from "./dialog-view.tsx";
import { send, type EditorSession } from "./settings.ts";
import { Button } from "./ui/button.tsx";

const heading = "pool-create-heading";

function CreatePool({ dialog, session, refresh, active, dismiss }: {
  dialog: HTMLDialogElement; session: EditorSession; refresh: () => void; active: () => boolean; dismiss: () => void;
}) {
  const [pending, setPending] = useState(false);
  const saving = useRef(false);
  const [status, setStatus] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving.current) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const value = (name: string) => String(fields.get(name) ?? "").trim();
    saving.current = true;
    setPending(true);
    dialog.setAttribute("closedby", "none");
    const prevent = (event: Event) => event.preventDefault();
    dialog.addEventListener("cancel", prevent);
    setStatus("Creating pool…");
    try {
      const response = await send("/v1/pools", session, "POST", {
        id: value("id"),
        clusterId: value("clusterId"),
        queueId: value("queueId"),
        queueKey: value("queueKey"),
        agentToken: value("agentToken"),
        namePattern: value("namePattern"),
        region: value("region"),
        registryId: value("registryId"),
        image: { namespace: value("namespace"), name: value("imageName"), tag: value("tag"), digest: value("digest") },
        adminCeiling: Number(value("adminCeiling")),
      });
      if (!active()) return;
      if (response.status === 201) {
        dismiss();
        refresh();
        return;
      }
      const problem = await response.json().catch(() => null) as { error?: string; field?: string } | null;
      if (!active()) return;
      if (problem?.error === "pool-exists") setStatus("That pool ID is already in use.");
      else if (problem?.error === "name-pattern-overlaps") setStatus("This runner name pattern overlaps another pool.");
      else if (problem?.error === "name-pattern-app-conflict") setStatus("This runner name pattern matches a Bunny app. Choose a different pattern.");
      else if (problem?.error === "app-inventory-unavailable") setStatus("Bunny app names could not be checked. Try again.");
      else if (response.status === 403) setStatus("An installation Admin is required to create a pool.");
      else if (problem?.field) setStatus(`Check the ${problem.field} field.`);
      else setStatus("The pool could not be created.");
    } catch {
      if (active()) setStatus("The manager did not answer. Refresh the fleet before trying again.");
    } finally {
      dialog.removeEventListener("cancel", prevent);
      if (active()) dialog.removeAttribute("closedby");
      saving.current = false;
      if (active()) setPending(false);
    }
  }

  return <>
    <DialogHeading id={heading} close={dismiss} disabled={pending} cancel>Create pool</DialogHeading>
    <form className="settings-form" onSubmit={(event) => void submit(event)}>
      <label className="field">Pool ID<input name="id" required autoComplete="off" maxLength={63} placeholder="ci-linux" />
        <span className="muted field-hint">Use lowercase letters, digits and hyphens.</span></label>
      <label className="field">Buildkite cluster UUID<input name="clusterId" required autoComplete="off" maxLength={36} /></label>
      <label className="field">Buildkite queue UUID<input name="queueId" required autoComplete="off" maxLength={36} /></label>
      <label className="field">Buildkite queue key<input name="queueKey" required autoComplete="off" maxLength={100} /></label>
      <label className="field">Queue-scoped agent token<input name="agentToken" required type="password" autoComplete="new-password" maxLength={512} /></label>
      <label className="field">Runner name pattern<input name="namePattern" required autoComplete="off" maxLength={64} placeholder="managed-linux-%02d" />
        <span className="muted field-hint">Include a slot such as %02d.</span></label>
      <label className="field">Bunny region code<input name="region" required autoComplete="off" maxLength={32} /></label>
      <label className="field">Bunny registry ID<input name="registryId" required autoComplete="off" maxLength={128} /></label>
      <label className="field">Image namespace<input name="namespace" required autoComplete="off" /></label>
      <label className="field">Image name<input name="imageName" required autoComplete="off" /></label>
      <label className="field">Image tag<input name="tag" required autoComplete="off" /></label>
      <label className="field">Image digest<input name="digest" required autoComplete="off" maxLength={71} pattern="sha256:[0-9a-f]{64}" />
        <span className="muted field-hint">Use the Linux AMD64 sha256 digest.</span></label>
      <label className="field">Pool runner ceiling<input name="adminCeiling" required type="number" min={1} max={1000} step={1} defaultValue={1} /></label>
      <Button type="submit" variant="default" disabled={pending}>Create pool</Button>
      <p className="notice" role="status">{status}</p>
    </form>
  </>;
}

export function openPoolCreation(dialog: HTMLDialogElement, session: EditorSession, refresh: () => void, onDismiss: () => void) {
  dialog.removeAttribute("closedby");
  return openDialog(dialog, heading, (active, dismiss) => <CreatePool dialog={dialog} session={session} refresh={refresh} active={active} dismiss={dismiss} />, onDismiss);
}
