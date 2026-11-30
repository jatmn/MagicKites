import { flushSync } from "react-dom";
import { useRef, useState, type ComponentProps, type FormEvent } from "react";
import { DialogHeading, openDialog } from "./dialog-view.tsx";
import { send, type EditorSession } from "./settings.ts";
import { Button } from "./ui/button.tsx";

const heading = "pool-create-heading";
const fieldLabels = {
  id: "Pool ID", namePattern: "Runner name pattern", region: "Bunny region code", adminCeiling: "Pool runner ceiling",
  clusterId: "Buildkite cluster UUID", queueId: "Buildkite queue UUID", queueKey: "Buildkite queue key", agentToken: "Queue-scoped agent token",
  registryId: "Bunny registry ID", namespace: "Image namespace", imageName: "Image name", tag: "Image tag", digest: "Image digest",
} as const;
type FieldName = keyof typeof fieldLabels;

function CreateField({ name, hint, error, ...input }: Omit<ComponentProps<"input">, "name"> & {
  name: FieldName; hint?: string; error?: string;
}) {
  const id = `create-pool-${name}`;
  const description = [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(" ");
  return <div className="field">
    <label htmlFor={id}>{fieldLabels[name]}</label>
    <input id={id} name={name} required autoComplete="off" aria-describedby={description || undefined}
      aria-invalid={error ? true : undefined} {...input} />
    {hint && <p className="muted field-hint" id={`${id}-hint`}>{hint}</p>}
    {error && <p className="field-error" id={`${id}-error`}>{error}</p>}
  </div>;
}

function CreatePool({ dialog, session, refresh, active, dismiss }: {
  dialog: HTMLDialogElement; session: EditorSession; refresh: () => void; active: () => boolean; dismiss: () => void;
}) {
  const [pending, setPending] = useState(false);
  const saving = useRef(false);
  const [status, setStatus] = useState("");
  const [errors, setErrors] = useState<Partial<Record<FieldName, string>>>({});
  const field = (name: FieldName, input: Omit<ComponentProps<typeof CreateField>, "name" | "error"> = {}) =>
    <CreateField name={name} error={errors[name]} {...input} />;

  function showFieldError(form: HTMLFormElement, name: string, error: string) {
    if (!Object.hasOwn(fieldLabels, name)) return;
    const input = form.elements.namedItem(name);
    // Commit the description before the native focus event is announced.
    flushSync(() => {
      setErrors({ [name]: error });
      setStatus(document.activeElement === input ? error : "Review the highlighted field.");
    });
    if (input instanceof HTMLInputElement) input.focus();
  }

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
      const invalidField = problem?.field === "name" ? "imageName" : problem?.field;
      if (problem?.error === "pool-exists") showFieldError(form, "id", "That pool ID is already in use.");
      else if (problem?.error === "name-pattern-overlaps") showFieldError(form, "namePattern", "Choose a pattern that does not overlap another pool.");
      else if (problem?.error === "name-pattern-app-conflict") showFieldError(form, "namePattern", "Choose a pattern that does not match an existing Bunny app.");
      else if (problem?.error === "app-inventory-unavailable") setStatus("Bunny app names could not be checked. Try again.");
      else if (response.status === 403) setStatus("An installation Admin is required to create a pool.");
      else if (invalidField && Object.hasOwn(fieldLabels, invalidField)) {
        showFieldError(form, invalidField, `Enter a valid ${fieldLabels[invalidField as FieldName]}.`);
      }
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
    <form className="settings-form" onSubmit={(event) => void submit(event)} onInvalid={({ target }) => {
      if (target instanceof HTMLInputElement) {
        const { name, validationMessage } = target;
        setErrors((previous) => ({ ...previous, [name]: validationMessage }));
      }
    }} onInput={({ target }) => {
      if (!(target instanceof HTMLInputElement) || !errors[target.name as FieldName]) return;
      setErrors((previous) => ({ ...previous, [target.name]: target.validationMessage || undefined }));
    }}>
      <fieldset className="form-group">
        <legend>Pool and capacity</legend>
        <div className="form-grid">
          {field("id", { maxLength: 63, placeholder: "ci-linux", hint: "Use lowercase letters, digits and hyphens." })}
          {field("namePattern", { maxLength: 64, placeholder: "managed-linux-%02d", hint: "Include a slot such as %02d." })}
          {field("region", { maxLength: 32 })}
          {field("adminCeiling", { type: "number", min: 1, max: 1000, step: 1, defaultValue: 1, hint: "Maximum runners the pool can start." })}
        </div>
      </fieldset>
      <fieldset className="form-group">
        <legend>Buildkite queue</legend>
        <div className="form-grid">
          {field("clusterId", { maxLength: 36 })}
          {field("queueId", { maxLength: 36 })}
          {field("queueKey", { maxLength: 100 })}
          {field("agentToken", { type: "password", autoComplete: "new-password", maxLength: 512 })}
        </div>
      </fieldset>
      <fieldset className="form-group">
        <legend>Runner image</legend>
        <div className="form-grid">
          {field("registryId", { maxLength: 128 })}
          {field("namespace")}
          {field("imageName")}
          {field("tag")}
          {field("digest", { maxLength: 71, pattern: "sha256:[0-9a-f]{64}", hint: "Use the Linux AMD64 sha256 digest." })}
        </div>
      </fieldset>
      <div className="form-footer">
        <Button type="submit" variant="default" disabled={pending}>Create pool</Button>
        <p className="notice" role="status" data-tone={pending ? "loading" : "error"}>{status}</p>
      </div>
    </form>
  </>;
}

export function openPoolCreation(dialog: HTMLDialogElement, session: EditorSession, refresh: () => void, onDismiss: () => void) {
  dialog.removeAttribute("closedby");
  return openDialog(dialog, heading, (active, dismiss) => <CreatePool dialog={dialog} session={session} refresh={refresh} active={active} dismiss={dismiss} />, onDismiss);
}
