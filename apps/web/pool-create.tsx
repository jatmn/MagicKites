import { useEffect, useRef, useState, type ChangeEvent, type ComponentProps, type FormEvent } from "react";
import { DialogHeading, openDialog, type OpenDialogOptions } from "./dialog-view.tsx";
import type { AgentTokenPreflight, BuildkiteClusterChoice, BuildkiteQueueChoice } from "../../packages/providers/buildkite.ts";
import type { BunnyImageRepository, BunnyRegionChoice, BunnyRegistryChoice } from "../../packages/providers/bunny.ts";
import { read } from "./queries.ts";
import { send, type EditorSession } from "./settings.ts";
import {
  agentTokenPreflightHint, PoolTokenWarnings, preflightWarningDetails, type PoolTokenWarningDetail,
} from "./pool-token-warnings.tsx";
import { Button } from "./ui/button.tsx";
import { minimumPodResourceCeiling, type PodResourceCeiling, type RunnerResourceLimits } from "../../packages/control/store/runner-resources.ts";
import { readResourceLimits, ResourceLimitFields, type LimitError } from "./runner-resource-fields.tsx";
import { policyFromFields, queueScalingHint } from "./settings-model.ts";

const heading = "pool-create-heading";
const fieldLabels = {
  id: "Pool ID", namePattern: "Runner name pattern", region: "Bunny region", adminCeiling: "Pool runner ceiling",
  clusterId: "Buildkite cluster UUID", queueId: "Buildkite queue UUID", queueKey: "Buildkite queue key", agentToken: "Queue-scoped agent token",
  registryId: "Bunny registry", repository: "Image repository", namespace: "Image namespace", imageName: "Image name",
  tag: "Image tag", digest: "Image digest", mode: "Scaling mode", fixedCount: "Runners (Fixed)",
  idleMin: "Minimum running while idle", busyTarget: "Target while jobs are running",
  poolIdleMinutes: "Scale down after the pool is idle (minutes)",
} as const;
type FieldName = keyof typeof fieldLabels;
type Choice = { value: string; label: string };
type ImageLookup = "repositories" | "tags" | "digest";
type ImagePin = { identity: string; digest: string; source: "bunny" | "manual" };

interface SetupOptions {
  clusters: BuildkiteClusterChoice[] | null;
  registries: BunnyRegistryChoice[] | null;
  regions: BunnyRegionChoice[] | null;
  releaseRegistryId: string | null;
  canGenerateAgentToken: boolean;
  podCeiling: PodResourceCeiling;
}

const emptyQueue = { clusterId: "", queueId: "", queueKey: "" };
const imagePartPattern = /^[a-z0-9]+(?:[./_-]{1,2}[a-z0-9]+)*$/;
const tagLookupLimit = 100;
const digestPattern = /^sha256:[0-9a-f]{64}$/;
const reviewStatus = "Review the pinned digest below before creating the pool.";
const unconfirmedPolicy = "The manager did not confirm the scaling policy. Open the pool's Settings and save one; no runners start without it.";
const scalingModes = [{ value: "fixed", label: "Fixed" }, { value: "activity", label: "Scale on job activity" },
  { value: "queue", label: "Queue · scale to zero" }];

async function setupRead<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await read(path, signal);
  if (!response.ok) throw new Error("setup-unavailable");
  return await response.json() as T;
}

function parseRepository(value: string): BunnyImageRepository | null {
  const match = /^([a-z0-9]+(?:[./_-]{1,2}[a-z0-9]+)*)\/([a-z0-9]+(?:[._-]{1,2}[a-z0-9]+)*)$/.exec(value);
  if (!match || !match[1] || !match[2] || match[1].length > 100 || match[2].length > 100) return null;
  const [, namespace, name] = match;
  if (namespace.split("/")[0]!.includes(".") && namespace.includes("/")) return null;
  return { namespace, name };
}

function queueDefaults(queueKey: string) {
  const slug = queueKey.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const id = slug.slice(0, 63).replace(/-+$/, "");
  const runner = slug.slice(0, 59).replace(/-+$/, "");
  // Leave space for the placeholder in the form and for a three-digit Bunny slot.
  return { id, namePattern: runner ? `${runner}-%02d` : "" };
}

function CreateField({ name, hint, error, choices, value, onChange, ...input }: Omit<ComponentProps<"input">, "name" | "onChange"> & {
  name: FieldName; hint?: string; error?: string; choices?: readonly Choice[];
  onChange?: (event: ChangeEvent<HTMLInputElement | HTMLSelectElement>) => void;
}) {
  const id = `create-pool-${name}`;
  const description = [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(" ");
  const control = {
    id, name, value, onChange,
    "aria-describedby": description || undefined,
    "aria-invalid": error ? true : undefined,
  };
  return <div className="field">
    <label htmlFor={id}>{fieldLabels[name]}</label>
    {choices ? <select {...control} required>
      <option value="">Choose {fieldLabels[name].toLowerCase()}</option>
      {choices.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
    </select> : <input {...control} required autoComplete="off" {...input} />}
    {hint && <p className="muted field-hint" id={`${id}-hint`}>{hint}</p>}
    {error && <p className="field-error" id={`${id}-error`}>{error}</p>}
  </div>;
}

function ImageChoices({ label, name, choices, onSelect }: {
  label: string; name: string; choices: readonly string[]; onSelect: (value: string) => void;
}) {
  if (!choices.length) return null;
  return <label className="field">{label}
    <select name={name} value="" onChange={(event) => onSelect(event.target.value)}>
      <option value="" disabled>Choose {label.toLowerCase()}</option>
      {choices.map((value) => <option key={value} value={value}>{value}</option>)}
    </select>
  </label>;
}

// Only these status and error pairs establish that the manager did not mint.
const generationRefusals = new Map<string, number>([
  ["invalid-body", 400], ["invalid-field", 400], ["authentication-required", 401], ["forbidden", 403],
  ["agent-token-generation-disabled", 403], ["pool-exists", 409], ["pool-creation-in-progress", 409],
  ["name-pattern-overlaps", 409], ["name-pattern-app-conflict", 409], ["queue-key-mismatch", 409],
  ["json-required", 415], ["queue-in-use", 422], ["agent-token-creation-refused", 422],
  ["app-inventory-unavailable", 503], ["queue-verification-unavailable", 503],
]);

function CreatePool({ dialog, session, refresh, active, dismiss }: {
  dialog: HTMLDialogElement; session: EditorSession; refresh: (createdId?: string) => void; active: () => boolean; dismiss: () => void;
}) {
  const [pending, setPending] = useState(false);
  const saving = useRef(false);
  const [status, setStatus] = useState("");
  const [savedWarnings, setSavedWarnings] = useState<PoolTokenWarningDetail[]>([]);
  // Keyed by input name: the create fields and the runner limit inputs.
  const [errors, setErrors] = useState<Partial<Record<string, string>>>({});
  const [focusField, setFocusField] = useState<string>();
  const formRef = useRef<HTMLFormElement>(null);
  const digestReview = useRef<HTMLDivElement>(null);
  const [choices, setChoices] = useState<SetupOptions | null>();
  const podCeiling = choices?.podCeiling ?? minimumPodResourceCeiling;
  const [queues, setQueues] = useState<BuildkiteQueueChoice[] | null>();
  const [queue, setQueue] = useState(emptyQueue);
  const [manualQueue, setManualQueue] = useState(false);
  const [poolId, setPoolId] = useState<string>();
  const [namePattern, setNamePattern] = useState<string>();
  const [region, setRegion] = useState("");
  const [manualRegion, setManualRegion] = useState(false);
  const [registryId, setRegistryId] = useState("");
  const [manualRegistry, setManualRegistry] = useState(false);
  const [repository, setRepository] = useState("");
  const [manualImage, setManualImage] = useState(false);
  const [manualImageParts, setManualImageParts] = useState({ namespace: "", name: "" });
  const [tag, setTag] = useState("");
  const [repositoryChoices, setRepositoryChoices] = useState<BunnyImageRepository[]>([]);
  const [tagChoices, setTagChoices] = useState<string[]>([]);
  const imageRequest = useRef<AbortController | null>(null);
  const [generateToken, setGenerateToken] = useState(false);
  const [generationUnconfirmed, setGenerationUnconfirmed] = useState(false);
  const [digestOpen, setDigestOpen] = useState(false);
  const [pin, setPin] = useState<ImagePin>();
  const [initialPolicy, setInitialPolicy] = useState(true);
  const [scalingMode, setScalingMode] = useState("queue");
  const [adminCeiling, setAdminCeiling] = useState("2");
  const maxRunners = /^\d+$/.test(adminCeiling.trim()) && Number(adminCeiling) >= 1 ? Number(adminCeiling) : null;
  const manualRepository = { namespace: manualImageParts.namespace.trim(), name: manualImageParts.name.trim() };
  const badManualField = !imagePartPattern.test(manualRepository.namespace) ? "namespace"
    : !imagePartPattern.test(manualRepository.name) ? "imageName" : null;
  const pickerRepository = repositoryChoices.find(({ namespace, name }) => `${namespace}/${name}` === repository.trim()) ??
    parseRepository(repository.trim());
  const splitRepository = badManualField ? null : manualRepository;
  const imageRepository = manualImage ? splitRepository : pickerRepository;
  const imageIdentity = JSON.stringify([registryId.trim(), imageRepository?.namespace, imageRepository?.name, tag.trim()]);
  const currentPin = pin?.identity === imageIdentity ? pin : undefined;
  const pinnedDigest = currentPin?.digest.trim() ?? "";
  const defaults = queueDefaults(queue.queueKey);
  const regions = choices?.regions?.map(({ id, name, hasCapacity }) => ({
    value: id, label: `${name} (${id})${hasCapacity ? "" : " — capacity unavailable"}`,
  })) ?? [];
  const registries = [
    ...(choices?.registries?.map(({ id, name }) => ({ value: id, label: name })) ?? []),
    { value: "github", label: "Public GitHub Container Registry" },
    { value: "dockerhub", label: "Public Docker Hub" },
  ];
  const configuredRegistry = choices?.releaseRegistryId;
  if (configuredRegistry && !registries.some(({ value }) => value === configuredRegistry)) {
    registries.unshift({ value: configuredRegistry, label: `Configured registry (${configuredRegistry})` });
  }
  const discoverRegion = !manualRegion && regions.length > 0 && (!region || regions.some(({ value }) => value === region));
  const discoverRegistry = !manualRegistry && (!registryId || registries.some(({ value }) => value === registryId));
  useEffect(() => () => imageRequest.current?.abort(), []);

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
      if (options.canGenerateAgentToken) setGenerateToken(true);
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
    const target = focusField === "digest-review" ? digestReview.current : formRef.current?.elements.namedItem(focusField);
    if (target instanceof HTMLElement && dialog.open) target.focus();
    setFocusField(undefined);
  }, [dialog, focusField, pending]);

  function showFieldError(name: string, error: string) {
    if (!Object.hasOwn(fieldLabels, name)) return;
    const input = formRef.current?.elements.namedItem(name);
    setErrors({ [name]: error });
    setStatus(document.activeElement === input ? error : "Review the highlighted field.");
    setFocusField(name);
  }

  function clearPin() {
    setPin(undefined);
    if (status === reviewStatus) setStatus("");
  }

  function changeRepository(value: string) {
    setRepository(value);
    setTagChoices([]);
    clearPin();
  }

  function changeManualImageParts(parts: BunnyImageRepository) {
    setManualImageParts(parts);
    setTagChoices([]);
    clearPin();
  }

  function changeImageEntryMode(separate: boolean) {
    const prefill = separate && !manualImageParts.namespace && !manualImageParts.name ? pickerRepository : null;
    if (prefill) setManualImageParts(prefill);
    setManualImage(separate);
    const next = separate ? prefill ?? splitRepository : pickerRepository;
    if (next?.namespace !== imageRepository?.namespace || next?.name !== imageRepository?.name) {
      setTagChoices([]);
      clearPin();
    }
  }

  function showRepositoryError() {
    if (manualImage && badManualField) {
      showFieldError(badManualField, `Enter a valid ${fieldLabels[badManualField].toLowerCase()}.`);
    } else {
      showFieldError("repository", "Enter the repository as namespace/name, or enter the image parts separately.");
    }
  }

  async function lookup(kind: ImageLookup) {
    if (saving.current) return;
    if (!registryId.trim()) {
      showFieldError("registryId", "Choose a registry before looking up an image.");
      return;
    }
    if (kind !== "repositories" && !imageRepository) {
      showRepositoryError();
      return;
    }
    if (kind === "repositories" && !repository.trim() && (registryId === "github" || registryId === "dockerhub")) {
      showFieldError("repository", "Enter a repository prefix to search this public registry.");
      return;
    }
    if (kind === "digest" && !tag.trim()) {
      showFieldError("tag", "Choose a tag before resolving its digest.");
      return;
    }
    if (kind === "digest" && tag.trim().length > tagLookupLimit) {
      setDigestOpen(true);
      setFocusField("digest");
      setStatus(`Bunny can look up tags up to ${tagLookupLimit} characters. Enter the Linux AMD64 digest for this tag.`);
      return;
    }

    const controller = new AbortController();
    imageRequest.current = controller;
    saving.current = true;
    setPending(true);
    setStatus(`Looking up image ${kind}…`);
    const params = new URLSearchParams({ registryId: registryId.trim() });
    if (kind === "repositories") params.set("prefix", repository.trim());
    if (imageRepository && kind !== "repositories") {
      params.set("namespace", imageRepository.namespace);
      params.set("name", imageRepository.name);
    }
    if (kind === "digest") {
      params.set("tag", tag.trim());
      if (pin?.source === "bunny") setPin(undefined);
    }
    const path = `/v1/setup/image-${kind}?${params}`;

    try {
      if (kind === "repositories") {
        const { repositories } = await setupRead<{ repositories: BunnyImageRepository[] }>(path, controller.signal);
        if (!active()) return;
        setRepositoryChoices(repositories);
        setFocusField(repositories.length ? "matchingRepository" : "repository");
        setStatus(repositories.length ? "Choose a repository or enter its name." : "No matching repositories. Enter the repository name.");
      } else if (kind === "tags") {
        const { tags } = await setupRead<{ tags: string[] }>(path, controller.signal);
        if (!active()) return;
        setTagChoices(tags);
        setFocusField(tags.length ? "availableTag" : "tag");
        setStatus(tags.length ? "Choose a listed tag or enter another tag." : "No tags returned. Enter the tag.");
      } else {
        const preview = await setupRead<{ digest: string; platform: string }>(path, controller.signal);
        if (!digestPattern.test(preview.digest) || preview.platform !== "linux/amd64") throw new Error("image-digest-unavailable");
        if (!active()) return;
        setPin({ identity: imageIdentity, digest: preview.digest, source: "bunny" });
        setFocusField("digest-review");
        setStatus(reviewStatus);
      }
    } catch {
      if (!active()) return;
      if (kind === "digest") {
        setDigestOpen(true);
        setFocusField("digest");
        setStatus("Bunny could not resolve a Linux AMD64 digest. Check the registry and tag or enter the digest yourself.");
      } else {
        setFocusField(kind === "repositories" ? "repository" : "tag");
        setStatus(`Bunny could not list image ${kind}. Enter the value manually.`);
      }
    } finally {
      imageRequest.current = null;
      saving.current = false;
      if (active()) setPending(false);
    }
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
    if (!imageRepository) {
      showRepositoryError();
      return;
    }
    if (!digestPattern.test(pinnedDigest)) {
      setStatus("Resolve and review a Linux AMD64 digest or enter one manually before creating the pool.");
      return;
    }
    let limits: RunnerResourceLimits;
    try {
      limits = readResourceLimits(fields, "poolLimit", podCeiling);
    } catch (error) {
      const { message, field } = error as LimitError;
      if (field) setErrors({ [field]: message });
      setStatus(message);
      return;
    }
    let scalingPolicy: Record<string, unknown> | undefined;
    if (initialPolicy) {
      const policy = policyFromFields({
        mode: scalingMode, fixedCount: value("fixedCount"), idleMin: value("idleMin"), busyTarget: value("busyTarget"),
        poolIdleMinutes: value("poolIdleMinutes"), shutdownQuietMinutes: "10", runnerRefreshMinutes: "",
      });
      if ("error" in policy) {
        showFieldError(policy.field, policy.error);
        return;
      }
      scalingPolicy = policy.value;
    }
    const mint = generateToken && !generationUnconfirmed;
    saving.current = true;
    setPending(true);
    dialog.setAttribute("closedby", "none");
    const prevent = (event: Event) => event.preventDefault();
    dialog.addEventListener("cancel", prevent);
    try {
      setStatus("Creating pool…");
      const response = await send("/v1/pools", session, "POST", {
        id: value("id"),
        ...queue,
        ...(mint ? { generateAgentToken: true } : { agentToken: value("agentToken") }),
        namePattern: value("namePattern"),
        region: value("region"),
        registryId: value("registryId"),
        image: { ...imageRepository, tag: tag.trim(), digest: pinnedDigest },
        adminCeiling: Number(value("adminCeiling")),
        ...(Object.keys(limits).length ? { runnerResources: { limits, overrides: [] } } : {}),
        ...(scalingPolicy ? { scalingPolicy } : {}),
      });
      if (!active()) return;
      if (response.status === 201) {
        const result = await response.json().catch(() => null) as {
          agentTokenPreflight?: AgentTokenPreflight; scalingPolicy?: unknown;
        } | null;
        if (!active()) return;
        const warnings: PoolTokenWarningDetail[] = [
          ...preflightWarningDetails(result?.agentTokenPreflight),
          // A manager that didn't save the policy says so, or doesn't know the field.
          ...scalingPolicy && result?.scalingPolicy !== "saved"
            ? [{ code: "scaling-policy-unconfirmed", message: unconfirmedPolicy }]
            : [],
        ];
        if (warnings.length) setSavedWarnings(warnings);
        else dismiss();
        refresh(warnings.length ? undefined : (value("id") || undefined));
        return;
      }
      const problem = await response.json().catch(() => null) as { error?: string; field?: string; message?: string } | null;
      if (!active()) return;
      if (mint && generationRefusals.get(problem?.error ?? "") !== response.status) {
        showUnconfirmedGeneration();
        return;
      }
      const scalingField = problem?.field?.startsWith("scalingPolicy.") ? problem.field.slice("scalingPolicy.".length) : undefined;
      if (scalingField && Object.hasOwn(fieldLabels, scalingField)) {
        showFieldError(scalingField, problem?.message ?? `Enter a valid ${fieldLabels[scalingField as FieldName].toLowerCase()}.`);
        return;
      }
      if (problem?.message) {
        setStatus(problem.message);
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
      const invalidField = problem?.field === "namespace" ? (manualImage ? "namespace" : "repository")
        : problem?.field === "name" ? (manualImage ? "imageName" : "repository") : problem?.field;
      if (problem?.error === "pool-creation-in-progress") {
        setStatus("Another pool save still holds this ID or name pattern. Check Pools and, if the pool is absent, check the cluster's Agent Tokens before trying again.");
      }
      else if (problem?.error === "pool-exists") showFieldError("id", "That pool ID is already in use.");
      else if (problem?.error === "name-pattern-overlaps") showFieldError("namePattern", "Choose a pattern that does not overlap another pool.");
      else if (problem?.error === "name-pattern-app-conflict") showFieldError("namePattern", "Choose a pattern that does not match an existing Bunny app.");
      else if (problem?.error === "app-inventory-unavailable") setStatus("Bunny app names could not be checked. Try again.");
      else if (response.status === 403) setStatus("An installation Admin is required to create a pool.");
      else if (invalidField?.startsWith("runnerResources.")) {
        setStatus("Check the runner limits against the current Bunny per-pod ceiling.");
      }
      else if (invalidField && Object.hasOwn(fieldLabels, invalidField)) {
        showFieldError(invalidField, `Enter a valid ${fieldLabels[invalidField as FieldName]}.`);
      }
      else setStatus("The pool could not be created.");
    } catch {
      if (active() && mint) showUnconfirmedGeneration();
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

  if (savedWarnings.length) return <>
    <DialogHeading id={heading} close={dismiss}>Pool created</DialogHeading>
    <PoolTokenWarnings warningDetails={savedWarnings} />
  </>;

  return <>
    <DialogHeading id={heading} close={dismiss} disabled={pending} cancel>Create pool</DialogHeading>
    <form className="settings-form" ref={formRef} onSubmit={(event) => void submit(event)} onInvalid={({ target }) => {
      if (target instanceof HTMLInputElement || target instanceof HTMLSelectElement) {
        const { name, validationMessage } = target;
        if (name === "digest") setDigestOpen(true);
        setErrors((previous) => ({ ...previous, [name]: validationMessage }));
      }
    }} onInput={({ target }) => {
      if (!(target instanceof HTMLInputElement || target instanceof HTMLSelectElement) || !errors[target.name as FieldName]) return;
      setErrors((previous) => ({ ...previous, [target.name]: target.validationMessage || undefined }));
    }}>
      <fieldset className="form-group" disabled={pending}>
        <legend>1. Buildkite queue &amp; token</legend>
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
        {choices?.clusters?.length ? <label className="field-check">
          <input type="checkbox" checked={manualQueue} onChange={(event) => {
            setManualQueue(event.target.checked);
            if (!event.target.checked) setQueue({ ...emptyQueue, clusterId: choices.clusters?.length === 1 ? choices.clusters[0]!.id : "" });
          }} /> Enter queue details manually
        </label> : <p className="muted">{choices === undefined ? "Looking up Buildkite clusters…" : "Cluster discovery needs Buildkite read_clusters access."}</p>}
        {choices?.canGenerateAgentToken && <label className="field-check">
          <input type="checkbox" checked={generateToken} disabled={generationUnconfirmed}
            onChange={(event) => setGenerateToken(event.target.checked)} /> Generate a token for this queue when creating the pool
        </label>}
        <div hidden={generateToken}>
          {field("agentToken", { type: "password", autoComplete: "new-password", maxLength: 512,
            required: !generateToken, disabled: generateToken,
            hint: "Restrict the token to the selected queue in Buildkite. " + agentTokenPreflightHint })}
        </div>
      </fieldset>
      <fieldset className="form-group" disabled={pending}>
        <legend>2. Runner image</legend>
        <div className="form-grid">
          {field("registryId", { maxLength: 128, value: registryId, onChange: (event) => {
            setRegistryId(event.target.value);
            setRepositoryChoices([]);
            setTagChoices([]);
            clearPin();
          }, choices: discoverRegistry ? registries : undefined,
          hint: discoverRegistry ? undefined : "Enter a Bunny registry ID, github, or dockerhub." })}
          <label className="field-check">
            <input type="checkbox" checked={!discoverRegistry} onChange={(event) => {
              setManualRegistry(event.target.checked);
              if (!event.target.checked && !registries.some(({ value }) => value === registryId)) {
                setRegistryId("");
                setRepositoryChoices([]);
                setTagChoices([]);
                clearPin();
              }
            }} /> Enter registry ID manually
          </label>
          <label className="field-check">
            <input type="checkbox" checked={manualImage} onChange={(event) => changeImageEntryMode(event.target.checked)} />
            Enter the image parts separately
          </label>
          {manualImage ? <>
            {field("namespace", { maxLength: 128, value: manualImageParts.namespace, onChange: (event) =>
              changeManualImageParts({ ...manualImageParts, namespace: event.target.value }) })}
            {field("imageName", { maxLength: 128, value: manualImageParts.name, onChange: (event) =>
              changeManualImageParts({ ...manualImageParts, name: event.target.value }) })}
          </> : field("repository", { maxLength: 201, value: repository, placeholder: "owner/runner",
            onChange: (event) => changeRepository(event.target.value),
            hint: "Enter namespace/name, or find a repository in the selected registry." })}
          {field("tag", { maxLength: 128, value: tag, onChange: (event) => {
            setTag(event.target.value);
            clearPin();
          } })}
          {!manualImage && <ImageChoices label="Matching repository" name="matchingRepository"
            choices={repositoryChoices.map(({ namespace, name }) => `${namespace}/${name}`)} onSelect={changeRepository} />}
          <ImageChoices label="Available tag" name="availableTag" choices={tagChoices} onSelect={(value) => { setTag(value); clearPin(); }} />
        </div>
        <div className="settings-actions">
          {!manualImage && <Button type="button" onClick={() => void lookup("repositories")}>Find repositories</Button>}
          <Button type="button" onClick={() => void lookup("tags")}>Load tags</Button>
          <Button type="button" onClick={() => void lookup("digest")}>Resolve Linux AMD64 digest</Button>
        </div>
        <details className="advanced-settings" open={digestOpen} onToggle={(event) => setDigestOpen(event.currentTarget.open)}>
          <summary>Image digest override</summary>
          {field("digest", { maxLength: 71, pattern: "sha256:[0-9a-f]{64}", required: false,
            value: currentPin?.source === "manual" ? currentPin.digest : "",
            onChange: (event) => setPin({ identity: imageIdentity, digest: event.target.value, source: "manual" }),
            hint: "Enter a Linux AMD64 manifest digest from your registry." })}
        </details>
        {digestPattern.test(pinnedDigest) && <div className="notice digest-review" ref={digestReview} tabIndex={-1}>
          <strong>{currentPin?.source === "manual" ? "Manually supplied digest" : "Resolved Linux AMD64 digest"}</strong>
          <p><code>{pinnedDigest}</code></p>
          <p>Create pool saves this digest for {imageRepository?.namespace}/{imageRepository?.name}:{tag} in {registries.find(({ value }) => value === registryId)?.label ?? registryId}.</p>
        </div>}
      </fieldset>
      <fieldset className="form-group" disabled={pending}>
        <legend>3. Pool identity, region &amp; capacity</legend>
        <div className="form-grid">
          {field("id", { maxLength: 63, value: poolId ?? defaults.id, onChange: (event) => setPoolId(event.target.value),
            hint: "Auto-filled from the queue above. Use lowercase letters, digits and hyphens." })}
          {field("namePattern", { maxLength: 64, value: namePattern ?? defaults.namePattern, onChange: (event) => setNamePattern(event.target.value),
            hint: "Auto-filled from the queue above. Include a slot such as %02d." })}
          {field("region", { maxLength: 32, value: region, onChange: (event) => setRegion(event.target.value),
            choices: discoverRegion ? regions : undefined, hint: discoverRegion ? undefined : "Enter a Magic Containers region code." })}
          {regions.length > 0 && <label className="field-check">
            <input type="checkbox" checked={!discoverRegion} onChange={(event) => {
              setManualRegion(event.target.checked);
              if (!event.target.checked && !regions.some(({ value }) => value === region)) setRegion("");
            }} /> Enter region code manually
          </label>}
          {field("adminCeiling", { type: "number", min: 1, max: 1000, step: 1, value: adminCeiling,
            onChange: (event) => setAdminCeiling(event.target.value), hint: "Maximum runners the pool can start." })}
        </div>
      </fieldset>
      <fieldset className="form-group" disabled={pending}>
        <legend>4. Scaling policy (cost control)</legend>
        <label className="field-check">
          <input type="checkbox" checked={initialPolicy} onChange={(event) => setInitialPolicy(event.target.checked)} />
          Save a scaling policy with the pool (recommended: Queue scale-to-zero)
        </label>
        {initialPolicy ? <>
          <p className="muted">{scalingMode === "queue" ? queueScalingHint : "Runner counts must fit the pool ceiling. New pools are on. Starting runners requires provider writes."}</p>
          <div className="form-grid">
            {field("mode", { value: scalingMode, onChange: (event) => setScalingMode(event.target.value), choices: scalingModes })}
            {scalingMode === "fixed"
              ? field("fixedCount", { type: "number", min: 1, step: 1, defaultValue: 1 })
              : <>
                {scalingMode === "activity" && field("idleMin", { type: "number", min: 1, step: 1, defaultValue: 1 })}
                {field("busyTarget", { type: "number", min: 1, step: 1, defaultValue: 1 })}
                <CreateField key={scalingMode} name="poolIdleMinutes" error={errors.poolIdleMinutes}
                  type="number" min={1} step={1} defaultValue={scalingMode === "queue" ? 2 : 60} />
              </>}
          </div>
        </> : <p className="muted">No runners start until a scaling policy is saved in the pool’s settings.</p>}
      </fieldset>
      <fieldset className="form-group" disabled={pending}>
        <legend>5. Runner resource limits</legend>
        <p className="muted">Leave either limit blank to use the Bunny ceiling for that resource. Setting tight limits prevents runaway CPU/RAM bills.</p>
        <div className="form-grid"><ResourceLimitFields ceiling={podCeiling} prefix="poolLimit" errors={errors} maxRunners={maxRunners} /></div>
      </fieldset>
      <div className="form-footer dialog-footer">
        <Button type="submit" variant="default" disabled={pending}>Create pool</Button>
        <p className="notice" role="status" data-tone={pending ? "loading" : "error"}>{status}</p>
      </div>
    </form>
  </>;
}

export function openPoolCreation(
  dialog: HTMLDialogElement,
  session: EditorSession,
  refresh: (createdId?: string) => void,
  onDismiss: () => void,
  options?: OpenDialogOptions,
) {
  dialog.removeAttribute("closedby");
  return openDialog(dialog, heading, (active, dismiss) => <CreatePool dialog={dialog} session={session} refresh={refresh} active={active} dismiss={dismiss} />, onDismiss, options);
}
