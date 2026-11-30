import { useEffect, useRef, useState, type ComponentProps, type FormEvent } from "react";
import { DialogHeading, openDialog } from "./dialog-view.tsx";
import type { BuildkiteClusterChoice, BuildkiteQueueChoice } from "../../packages/providers/buildkite.ts";
import type { BunnyRegionChoice, BunnyRegistryChoice } from "../../packages/providers/bunny.ts";
import { read } from "./queries.ts";
import { send, type EditorSession } from "./settings.ts";
import { Button } from "./ui/button.tsx";

const heading = "pool-create-heading";
const fieldLabels = {
  id: "Pool ID", namePattern: "Runner name pattern", region: "Bunny region code", adminCeiling: "Pool runner ceiling",
  clusterId: "Buildkite cluster UUID", queueId: "Buildkite queue UUID", queueKey: "Buildkite queue key", agentToken: "Queue-scoped agent token",
  registryId: "Bunny registry", imageReference: "Image reference", namespace: "Image namespace", imageName: "Image name", tag: "Image tag", digest: "Image digest",
} as const;
type FieldName = keyof typeof fieldLabels;

interface SetupOptions {
  clusters: BuildkiteClusterChoice[] | null;
  registries: BunnyRegistryChoice[] | null;
  regions: BunnyRegionChoice[] | null;
  releaseRegistryId: string | null;
  canGenerateAgentToken: boolean;
}

const emptyQueue = { clusterId: "", queueId: "", queueKey: "" };
const digestPattern = /^sha256:[0-9a-f]{64}$/;

async function setupRead<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await read(path, signal);
  if (!response.ok) throw new Error("setup-unavailable");
  return await response.json() as T;
}

function parseImageReference(value: string) {
  const match = /^([a-z0-9]+(?:[./_-]{1,2}[a-z0-9]+)*)\/([a-z0-9]+(?:[._-]{1,2}[a-z0-9]+)*):([a-zA-Z0-9]+(?:[._-]{1,2}[a-zA-Z0-9]+)*)$/.exec(value);
  if (!match) return null;
  const [, namespace, name, tag] = match as RegExpExecArray & [string, string, string, string];
  if (namespace.split("/")[0]!.includes(".") && namespace.includes("/")) return null;
  return { namespace, name, tag };
}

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

// Only these status and error pairs establish that the manager did not mint.
const generationRefusals = new Map<string, number>([
  ["invalid-body", 400], ["invalid-field", 400], ["authentication-required", 401], ["forbidden", 403],
  ["agent-token-generation-disabled", 403], ["pool-exists", 409], ["pool-creation-in-progress", 409],
  ["name-pattern-overlaps", 409], ["name-pattern-app-conflict", 409], ["queue-key-mismatch", 409],
  ["json-required", 415], ["agent-token-creation-refused", 422],
  ["app-inventory-unavailable", 503], ["queue-verification-unavailable", 503],
]);

function CreatePool({ dialog, session, refresh, active, dismiss }: {
  dialog: HTMLDialogElement; session: EditorSession; refresh: () => void; active: () => boolean; dismiss: () => void;
}) {
  const [pending, setPending] = useState(false);
  const saving = useRef(false);
  const [status, setStatus] = useState("");
  const [errors, setErrors] = useState<Partial<Record<FieldName, string>>>({});
  const [focusField, setFocusField] = useState<string>();
  const formRef = useRef<HTMLFormElement>(null);
  const [choices, setChoices] = useState<SetupOptions | null>();
  const [queues, setQueues] = useState<BuildkiteQueueChoice[] | null>();
  const [queue, setQueue] = useState(emptyQueue);
  const [manualQueue, setManualQueue] = useState(false);
  const [manualImage, setManualImage] = useState(false);
  const [region, setRegion] = useState("");
  const [registryId, setRegistryId] = useState("");
  const [generateToken, setGenerateToken] = useState(false);
  const [generationUnconfirmed, setGenerationUnconfirmed] = useState(false);
  const [digestOpen, setDigestOpen] = useState(false);
  const [digest, setDigest] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    void setupRead<SetupOptions>("/v1/setup/pool-options", controller.signal).then((options) => {
      if (!active()) return;
      setChoices(options);
      if (options.clusters?.length === 1) {
        const clusterId = options.clusters[0]!.id;
        setQueue((previous) => previous.clusterId ? previous : { ...previous, clusterId });
      }
      const available = options.regions?.filter(({ hasCapacity }) => hasCapacity);
      if (available?.length === 1) setRegion((previous) => previous || available[0]!.id);
      const defaultRegistry = options.releaseRegistryId ?? (options.registries?.length === 1 ? options.registries[0]!.id : "");
      if (defaultRegistry) setRegistryId((previous) => previous || defaultRegistry);
    }, () => { if (active()) setChoices(null); });
    return () => controller.abort();
  }, [active]);

  const discoverQueue = !!choices?.clusters?.length && !manualQueue;
  useEffect(() => {
    setQueues(undefined);
    if (!discoverQueue || !queue.clusterId) return;
    const clusterId = queue.clusterId;
    const controller = new AbortController();
    void setupRead<{ queues: BuildkiteQueueChoice[] }>(`/v1/setup/queues?clusterId=${encodeURIComponent(clusterId)}`, controller.signal)
      .then(({ queues: next }) => {
        if (controller.signal.aborted || !active()) return;
        setQueues(next);
        if (next.length === 1) {
          const { id, key } = next[0]!;
          setQueue((previous) => previous.clusterId === clusterId && !previous.queueId
            ? { clusterId, queueId: id, queueKey: key } : previous);
        }
      }, () => { if (!controller.signal.aborted && active()) setQueues(null); });
    return () => controller.abort();
  }, [active, discoverQueue, queue.clusterId]);

  const field = (name: FieldName, input: Omit<ComponentProps<typeof CreateField>, "name" | "error"> = {}) =>
    <CreateField name={name} error={errors[name]} {...input} />;

  useEffect(() => {
    if (pending || !focusField) return;
    const input = formRef.current?.elements.namedItem(focusField);
    if (input instanceof HTMLElement && dialog.open) input.focus();
    setFocusField(undefined);
  }, [dialog, focusField, pending]);

  function showFieldError(name: string, error: string) {
    if (!Object.hasOwn(fieldLabels, name)) return;
    const input = formRef.current?.elements.namedItem(name);
    setErrors({ [name]: error });
    setStatus(document.activeElement === input ? error : "Review the highlighted field.");
    setFocusField(name);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving.current) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const value = (name: string) => String(fields.get(name) ?? "").trim();
    if (!queue.clusterId || !queue.queueId || !queue.queueKey) {
      setStatus("Choose a Buildkite queue or enter its details manually.");
      return;
    }
    const image = manualImage ? { namespace: value("namespace"), name: value("imageName"), tag: value("tag") }
      : parseImageReference(value("imageReference"));
    if (!image) {
      showFieldError("imageReference", "Enter the image as namespace/name:tag within the selected registry.");
      return;
    }
    const mint = generateToken && !generationUnconfirmed;
    saving.current = true;
    setPending(true);
    dialog.setAttribute("closedby", "none");
    const prevent = (event: Event) => event.preventDefault();
    dialog.addEventListener("cancel", prevent);
    let submitting = false;
    try {
      let pinnedDigest = value("digest");
      if (!pinnedDigest) {
        setStatus("Looking up the image digest…");
        try {
          const params = new URLSearchParams({ registryId: value("registryId"), ...image });
          const resolved = await setupRead<{ digest: string }>(`/v1/setup/image-digest?${params}`);
          if (!digestPattern.test(resolved.digest)) throw new Error("image-digest-unavailable");
          if (!active()) return;
          pinnedDigest = resolved.digest;
        } catch {
          if (active()) {
            setDigestOpen(true);
            setFocusField("digest");
            setStatus("Bunny could not resolve this image. Check the registry and tag or enter its Linux AMD64 digest.");
          }
          return;
        }
      }
      setStatus("Creating pool…");
      submitting = true;
      const response = await send("/v1/pools", session, "POST", {
        id: value("id"),
        ...queue,
        ...(mint ? { generateAgentToken: true } : { agentToken: value("agentToken") }),
        namePattern: value("namePattern"),
        region: value("region"),
        registryId: value("registryId"),
        image: { ...image, digest: pinnedDigest },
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
      if (mint && generationRefusals.get(problem?.error ?? "") !== response.status) {
        showUnconfirmedGeneration();
        return;
      }
      if (problem?.error === "agent-token-creation-refused" || problem?.error === "agent-token-generation-disabled") {
        setGenerateToken(false);
        setStatus("Buildkite did not create the token. Check write_clusters and queue restrictions, or paste an existing token.");
        return;
      }
      if (problem?.error === "queue-key-mismatch" || problem?.error === "queue-verification-unavailable") {
        setStatus("The manager could not confirm this cluster, queue and key together. Check the queue selection before saving.");
        return;
      }
      const invalidField = !manualImage && ["namespace", "name", "tag"].includes(problem?.field ?? "") ? "imageReference"
        : problem?.field === "name" ? "imageName" : problem?.field;
      if (problem?.error === "pool-creation-in-progress") {
        setStatus("Another pool save still holds this ID or name pattern. Check Pools and, if the pool is absent, check the cluster's Agent Tokens before trying again.");
      }
      else if (problem?.error === "pool-exists") showFieldError("id", "That pool ID is already in use.");
      else if (problem?.error === "name-pattern-overlaps") showFieldError("namePattern", "Choose a pattern that does not overlap another pool.");
      else if (problem?.error === "name-pattern-app-conflict") showFieldError("namePattern", "Choose a pattern that does not match an existing Bunny app.");
      else if (problem?.error === "app-inventory-unavailable") setStatus("Bunny app names could not be checked. Try again.");
      else if (response.status === 403) setStatus("An installation Admin is required to create a pool.");
      else if (invalidField && Object.hasOwn(fieldLabels, invalidField)) {
        showFieldError(invalidField, `Enter a valid ${fieldLabels[invalidField as FieldName]}.`);
      }
      else setStatus("The pool could not be created.");
    } catch {
      if (active() && mint && submitting) showUnconfirmedGeneration();
      else if (active()) setStatus("The manager did not answer. Refresh the fleet before trying again.");
    } finally {
      dialog.removeEventListener("cancel", prevent);
      if (active()) dialog.removeAttribute("closedby");
      saving.current = false;
      if (active()) setPending(false);
    }
  }

  function showUnconfirmedGeneration() {
    setGenerateToken(false);
    setGenerationUnconfirmed(true);
    setStatus("The manager could not confirm creation. Check Pools and the cluster's Agent Tokens for this pool before trying again.");
  }

  return <>
    <DialogHeading id={heading} close={dismiss} disabled={pending} cancel>Create pool</DialogHeading>
    <form className="settings-form" ref={formRef} onSubmit={(event) => void submit(event)} onInvalid={({ target }) => {
      if (target instanceof HTMLInputElement) {
        const { name, validationMessage } = target;
        setErrors((previous) => ({ ...previous, [name]: validationMessage }));
      }
    }} onInput={({ target }) => {
      if (!(target instanceof HTMLInputElement) || !errors[target.name as FieldName]) return;
      setErrors((previous) => ({ ...previous, [target.name]: target.validationMessage || undefined }));
    }}>
      <fieldset className="form-group" disabled={pending}>
        <legend>Pool and capacity</legend>
        <div className="form-grid">
          {field("id", { maxLength: 63, placeholder: "ci-linux", hint: "Use lowercase letters, digits and hyphens." })}
          {field("namePattern", { maxLength: 64, placeholder: "managed-linux-%02d", hint: "Include a slot such as %02d." })}
          {field("region", { maxLength: 32, value: region, onChange: (event) => setRegion(event.target.value),
            list: "create-pool-regions", hint: choices?.regions?.length ? undefined : "Enter a Magic Containers region code." })}
          <datalist id="create-pool-regions">
            {choices?.regions?.map(({ id, name, hasCapacity }) => <option key={id} value={id}>{name}{hasCapacity ? "" : " (capacity unavailable)"}</option>)}
          </datalist>
          {field("adminCeiling", { type: "number", min: 1, max: 1000, step: 1, defaultValue: 1, hint: "Maximum runners the pool can start." })}
        </div>
      </fieldset>
      <fieldset className="form-group" disabled={pending}>
        <legend>Buildkite queue</legend>
        <div className="form-grid">
          {discoverQueue ? <>
            <label className="field">Cluster
              <select value={queue.clusterId} id="create-pool-clusterId" required onChange={(event) => {
                setQueues(undefined);
                setQueue({ ...emptyQueue, clusterId: event.target.value });
              }}>
                <option value="">Choose a cluster</option>
                {choices?.clusters?.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
              </select>
            </label>
            <label className="field">Queue
              <select value={queue.queueId} id="create-pool-queueId" required disabled={!queues?.length} onChange={(event) => {
                const selected = queues?.find(({ id }) => id === event.target.value);
                setQueue({ ...queue, queueId: selected?.id ?? "", queueKey: selected?.key ?? "" });
              }}>
                <option value="">Choose a self-hosted queue</option>
                {queues?.map(({ id, key }) => <option key={id} value={id}>{key}</option>)}
              </select>
            </label>
          </> : <>
            {field("clusterId", { maxLength: 36, value: queue.clusterId, onChange: (event) => {
              setManualQueue(true);
              setQueue({ ...queue, clusterId: event.target.value });
            } })}
            {field("queueId", { maxLength: 36, value: queue.queueId, onChange: (event) => {
              setManualQueue(true);
              setQueue({ ...queue, queueId: event.target.value });
            } })}
            {field("queueKey", { maxLength: 100, value: queue.queueKey, onChange: (event) => {
              setManualQueue(true);
              setQueue({ ...queue, queueKey: event.target.value });
            } })}
          </>}
        </div>
        {discoverQueue && queue.clusterId && (queues === null || queues?.length === 0) &&
          <p className="muted">No compatible queues could be loaded. Check Buildkite access or enter the queue details manually.</p>}
        {choices?.clusters?.length ? <label>
          <input type="checkbox" checked={manualQueue} onChange={(event) => {
            setManualQueue(event.target.checked);
            if (!event.target.checked) setQueue({ ...emptyQueue, clusterId: choices.clusters?.length === 1 ? choices.clusters[0]!.id : "" });
          }} /> Enter queue details manually
        </label> : <p className="muted">{choices === undefined ? "Looking up Buildkite clusters…" : "Cluster discovery needs Buildkite read_clusters access."}</p>}
        {choices?.canGenerateAgentToken && <label>
          <input type="checkbox" checked={generateToken} disabled={generationUnconfirmed}
            onChange={(event) => setGenerateToken(event.target.checked)} /> Generate a token for this queue when creating the pool
        </label>}
        <div hidden={generateToken}>
          {field("agentToken", { type: "password", autoComplete: "new-password", maxLength: 512,
            required: !generateToken, disabled: generateToken, hint: "Paste a Buildkite agent token restricted to the selected queue." })}
        </div>
      </fieldset>
      <fieldset className="form-group" disabled={pending}>
        <legend>Runner image</legend>
        <div className="form-grid">
          {field("registryId", { maxLength: 128, value: registryId, onChange: (event) => setRegistryId(event.target.value),
            list: "create-pool-registries", hint: "Choose a registry or enter its Bunny registry ID." })}
          <datalist id="create-pool-registries">
            {choices?.registries?.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            <option value="github">Public GitHub Container Registry</option>
            <option value="dockerhub">Public Docker Hub</option>
          </datalist>
          <div hidden={manualImage}>
            {field("imageReference", { maxLength: 385, placeholder: "owner/runner:1.2.3", required: !manualImage, disabled: manualImage,
              hint: "Use namespace/name:tag from the selected registry. The image must support Linux AMD64." })}
          </div>
        </div>
        <label>
          <input type="checkbox" checked={manualImage} onChange={(event) => setManualImage(event.target.checked)} /> Enter the image parts separately
        </label>
        <div className="form-grid" hidden={!manualImage}>
          {field("namespace", { required: manualImage, disabled: !manualImage })}
          {field("imageName", { required: manualImage, disabled: !manualImage })}
          {field("tag", { required: manualImage, disabled: !manualImage })}
        </div>
        <details className="advanced-settings" open={digestOpen} onToggle={(event) => setDigestOpen(event.currentTarget.open)}>
          <summary>Image digest override</summary>
          {field("digest", { maxLength: 71, pattern: "sha256:[0-9a-f]{64}", required: false,
            value: digest, onChange: (event) => setDigest(event.target.value),
            hint: "Leave blank to resolve the tag through Bunny, or enter the Linux AMD64 sha256 digest." })}
        </details>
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
