import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ComponentProps,
  type FocusEvent,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import {
  poolSettingsLabels,
  remoteBuilderLabels,
  resourceFieldLabels,
} from "./dashboard-labels.ts";
import {
  DialogHeading,
  openDialog,
  type OpenDialogOptions,
} from "./dialog-view.tsx";
import type {
  AgentTokenPreflight,
  BuildkiteClusterChoice,
  BuildkiteQueueChoice,
} from "../../packages/providers/buildkite.ts";
import type {
  BunnyImageRepository,
  BunnyRegionChoice,
  BunnyRegistryChoice,
} from "../../packages/providers/bunny.ts";
import { read } from "./queries.ts";
import { NewPoolRoute, routeValues } from "./github-app.tsx";
import { isInstallationAdmin, send, type EditorSession } from "./settings.ts";
import {
  agentTokenPreflightHint,
  PoolTokenWarnings,
  preflightWarningDetails,
  type PoolTokenWarningDetail,
} from "./pool-token-warnings.tsx";
import { Icon } from "./icons.tsx";
import { ActionButton, IconButton } from "./ui/icon-button.tsx";
import {
  bytesPerMiB,
  DEFAULT_RUNNER_IMAGE_VARIANT,
  defaultMaxReplicasPerAppPerRegion,
  defaultPodResourceCeiling,
  ephemeralStorageLimitGiB,
  minimumPodResourceCeiling,
  planRunnerPacking,
  podPackingLimitsFromCeiling,
  validatePodLayout,
  type PodResourceCeiling,
  type PoolExtraContainer,
  type PoolVolume,
  type RunnerImageVariantId,
  type RunnerResourceLimits,
} from "../../packages/control/store/runner-resources.ts";
import type { RoutingBackendId } from "../../packages/control/store/contracts.ts";
import { PoolRouting } from "./pool-routing.tsx";
import { PoolLayoutFields } from "./pool-layout-fields.tsx";
import {
  parseMaxRunnersPerPodText,
  RunnerPackingPreview,
} from "./runner-packing-preview.tsx";
import { RunnerImageVariantPicker } from "./runner-image-variant.tsx";
import {
  buildRemoteBuilderPayload,
  emptyRemoteBuilderDraft,
  RemoteBuilderFields,
  validateRemoteBuilderDraft,
  type RemoteBuilderDraft,
} from "./remote-builder-fields.tsx";
import {
  computeResourceEnvelope,
  defaultMemoryMiBForCpu,
  firstAvailablePreset,
  formatCores,
  formatMemoryMiB,
  parseCpuCores,
  runnerSizePresets,
} from "./runner-presets.ts";
import { policyFromFields, queueScalingHint } from "./settings-model.ts";
import { groupBunnyRegions } from "./bunny-regions.ts";
import {
  buildCreatePoolPayload,
  defaultRunnerSizeForCeiling,
  digestPattern,
  filterPickerChoices,
  imageDigestPath,
  imagePartPattern,
  imagePrefixPattern,
  imageRepositoriesPath,
  imageTagsPath,
  isPublicRegistry,
  parseRepository,
  presetForSize,
  queueDefaults,
  resolveCreateResourceLimits,
  summarizePoolCreate,
  tagLookupLimit,
  validatePoolCreateField,
  type RunnerSizeChoice,
} from "./pool-create-model.ts";

const heading = "pool-create-heading";
const fieldLabels = {
  id: "Pool ID",
  namePattern: "Runner name template",
  region: "Region",
  adminCeiling: "Maximum runners",
  clusterId: "Buildkite cluster",
  queueId: "Buildkite queue",
  queueKey: "Queue name",
  agentToken: "Buildkite agent token (one queue only)",
  registryId: "Image registry",
  repository: "Image repository",
  namespace: "Image owner",
  imageName: "Image name",
  tag: "Image version name (tag)",
  digest: "Exact image version (digest)",
  imageVariant: "Runner image variant",
  runnerSize: "Runner size",
  poolLimitCpu: resourceFieldLabels.cpuLimitCores,
  poolLimitMemory: resourceFieldLabels.memoryLimitMb,
  maxRunnersPerPod: "Max runners per group",
  mode: "Scaling mode",
  fixedCount: poolSettingsLabels.numberOfRunners,
  idleMin: poolSettingsLabels.keptReadyWhenIdle,
  busyTarget: poolSettingsLabels.runnersWhileBusy,
  poolIdleMinutes: poolSettingsLabels.waitBeforeScalingDown,
} as const;
type FieldName = keyof typeof fieldLabels;
type Choice = { value: string; label: string };
type LookupState = "idle" | "loading" | "ready" | "error";
type DigestLookupState = LookupState | "too-long";
type ImagePin = {
  identity: string;
  digest: string;
  source: "bunny" | "manual";
};

export interface SetupOptions {
  buildkiteConfigured?: boolean;
  clusters: BuildkiteClusterChoice[] | null;
  registries: BunnyRegistryChoice[] | null;
  regions: BunnyRegionChoice[] | null;
  releaseRegistryId: string | null;
  canGenerateAgentToken: boolean;
  podCeiling: PodResourceCeiling;
  maxReplicasPerAppPerRegion?: number;
}

const emptyQueue = { clusterId: "", queueId: "", queueKey: "" };
const unconfirmedPolicy =
  "MagicKites didn't confirm the scaling settings. Open the pool's Settings and save them; no runners start without them.";
const scalingModes = [
  { value: "fixed", label: poolSettingsLabels.modeFixed },
  { value: "activity", label: poolSettingsLabels.modeActivity },
  { value: "queue", label: poolSettingsLabels.modeQueue },
];

async function setupRead<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await read(path, signal);
  if (!response.ok) throw new Error("setup-unavailable");
  return (await response.json()) as T;
}

function CreateField({
  name,
  hint,
  error,
  choices,
  value,
  onChange,
  onBlur,
  ...input
}: Omit<ComponentProps<"input">, "name" | "onChange" | "onBlur"> & {
  name: FieldName;
  hint?: string | undefined;
  error?: string | undefined;
  choices?: readonly Choice[] | undefined;
  onChange?:
    | ((event: ChangeEvent<HTMLInputElement | HTMLSelectElement>) => void)
    | undefined;
  onBlur?:
    | ((event: FocusEvent<HTMLInputElement | HTMLSelectElement>) => void)
    | undefined;
}) {
  const id = `create-pool-${name}`;
  const description = [hint && `${id}-hint`, error && `${id}-error`]
    .filter(Boolean)
    .join(" ");
  const control = {
    id,
    name,
    value,
    onChange,
    onBlur,
    "aria-describedby": description || undefined,
    "aria-invalid": error ? true : undefined,
  };
  return (
    <div className="field">
      <label htmlFor={id}>{fieldLabels[name]}</label>
      {choices ? (
        <select {...control} required>
          <option value="">Choose {fieldLabels[name].toLowerCase()}</option>
          {choices.map(({ value, label }) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      ) : (
        <input {...control} required autoComplete="off" {...input} />
      )}
      {hint && (
        <p className="muted field-hint" id={`${id}-hint`}>
          {hint}
        </p>
      )}
      {error && (
        <p className="field-error" id={`${id}-error`}>
          {error}
        </p>
      )}
    </div>
  );
}

export function SearchablePicker({
  name,
  label,
  value,
  choices,
  loading = false,
  disabled = false,
  placeholder,
  loadingPlaceholder,
  emptyMessage,
  hint,
  error,
  onSelect,
  onQueryChange,
  onRetry,
  onBlurValidate,
}: {
  name: FieldName;
  label: string;
  value: string;
  choices: readonly string[];
  loading?: boolean;
  disabled?: boolean;
  placeholder: string;
  loadingPlaceholder: string;
  emptyMessage: string;
  hint?: string | undefined;
  error?: string | undefined;
  onSelect: (value: string) => void;
  onQueryChange?: ((query: string) => void) | undefined;
  onRetry?: (() => void) | undefined;
  onBlurValidate?: (() => void) | undefined;
}) {
  const id = `create-pool-${name}`;
  const listboxId = `${id}-listbox`;
  const containerRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const filtered = filterPickerChoices(choices, query);
  const description = [hint && `${id}-hint`, error && `${id}-error`]
    .filter(Boolean)
    .join(" ");

  function openMenu() {
    if (disabled) return;
    if (!open) {
      setQuery("");
      const selectedIdx = value ? choices.indexOf(value) : -1;
      setActiveIndex(selectedIdx >= 0 ? selectedIdx : 0);
      setOpen(true);
    }
  }

  function closeMenu() {
    setOpen(false);
    setQuery("");
  }

  function choose(option: string) {
    onSelect(option);
    closeMenu();
  }

  function handleBlur(event: FocusEvent<HTMLDivElement>) {
    if (
      typeof Node !== "undefined" &&
      event.relatedTarget instanceof Node &&
      containerRef.current?.contains(event.relatedTarget)
    )
      return;
    closeMenu();
    onBlurValidate?.();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!open) {
        openMenu();
      } else if (filtered.length > 0) {
        setActiveIndex((current) => (current + 1) % filtered.length);
      }
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        openMenu();
      } else if (filtered.length > 0) {
        setActiveIndex(
          (current) => (current - 1 + filtered.length) % filtered.length,
        );
      }
    } else if (event.key === "Enter" && open) {
      event.preventDefault();
      if (filtered.length > 0) {
        choose(filtered[Math.min(activeIndex, filtered.length - 1)]!);
      }
    } else if (event.key === "Escape" && open) {
      event.preventDefault();
      event.stopPropagation();
      closeMenu();
    }
  }

  const boundedIndex =
    filtered.length > 0 ? Math.min(activeIndex, filtered.length - 1) : -1;

  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div className="combobox" ref={containerRef} onBlur={handleBlur}>
        <input
          id={id}
          name={name}
          role="combobox"
          aria-expanded={open}
          aria-controls={open && !disabled ? listboxId : undefined}
          aria-autocomplete="list"
          aria-activedescendant={
            open && boundedIndex >= 0
              ? `${id}-option-${boundedIndex}`
              : undefined
          }
          aria-describedby={description || undefined}
          aria-invalid={error ? true : undefined}
          autoComplete="off"
          required
          disabled={disabled}
          placeholder={
            loading ? loadingPlaceholder : open && value ? value : placeholder
          }
          value={open ? query : value}
          onFocus={openMenu}
          onClick={openMenu}
          onChange={(event) => {
            const next = event.target.value;
            if (!open) setOpen(true);
            setQuery(next);
            setActiveIndex(0);
            onQueryChange?.(next);
          }}
          onKeyDown={handleKeyDown}
        />
        <button
          type="button"
          className="combobox-toggle"
          tabIndex={-1}
          disabled={disabled}
          aria-label={`Show ${label.toLowerCase()} options`}
          title={`Show ${label.toLowerCase()} options`}
          aria-expanded={open}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            if (open) closeMenu();
            else openMenu();
          }}
        >
          <Icon name={open ? "chevron-up" : "chevron-down"} size={14} />
        </button>
        {open && !disabled && (
          <ul
            className="combobox-list"
            id={listboxId}
            role="listbox"
            aria-label={label}
          >
            {loading && (
              <li className="combobox-status" role="presentation">
                {loadingPlaceholder}
              </li>
            )}
            {!loading && filtered.length === 0 && (
              <li className="combobox-status" role="presentation">
                {emptyMessage}
              </li>
            )}
            {!loading &&
              filtered.map((option, index) => (
                <li
                  key={option}
                  id={`${id}-option-${index}`}
                  role="option"
                  aria-selected={option === value}
                  data-active={index === boundedIndex ? "true" : undefined}
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => choose(option)}
                >
                  {option}
                </li>
              ))}
          </ul>
        )}
      </div>
      {(hint || onRetry) && (
        <p className="muted field-hint" id={hint ? `${id}-hint` : undefined}>
          {hint}
          {hint && onRetry ? " " : ""}
          {onRetry && (
            <IconButton
              icon="retry"
              size="row"
              tone="ghost"
              label={`Retry loading ${label.toLowerCase()}`}
              tooltip="Retry"
              onClick={onRetry}
            />
          )}
        </p>
      )}
      {error && (
        <p className="field-error" id={`${id}-error`}>
          {error}
        </p>
      )}
    </div>
  );
}

// Only these status and error pairs establish that the manager did not mint.
const generationRefusals = new Map<string, number>([
  ["invalid-body", 400],
  ["invalid-field", 400],
  ["invalid-remote-builder", 400],
  ["invalid-image-variant", 400],
  ["authentication-required", 401],
  ["forbidden", 403],
  ["agent-token-generation-disabled", 403],
  ["pool-exists", 409],
  ["pool-creation-in-progress", 409],
  ["name-pattern-overlaps", 409],
  ["name-pattern-app-conflict", 409],
  ["queue-key-mismatch", 409],
  ["revision-conflict", 409],
  ["json-required", 415],
  ["queue-in-use", 422],
  ["agent-token-creation-refused", 422],
  ["app-inventory-unavailable", 503],
  ["queue-verification-unavailable", 503],
]);

export function CreatePool({
  dialog,
  session,
  refresh,
  active,
  dismiss,
  initialChoices,
}: {
  dialog: HTMLDialogElement;
  session: EditorSession;
  refresh: (createdId?: string) => void;
  active: () => boolean;
  dismiss: () => void;
  /** Optional preloaded setup options for deterministic tests. */
  initialChoices?: SetupOptions | null;
}) {
  const [pending, setPending] = useState(false);
  const saving = useRef(false);
  const [status, setStatus] = useState("");
  const [savedWarnings, setSavedWarnings] = useState<PoolTokenWarningDetail[]>(
    [],
  );
  // Keyed by input name: the create fields and the runner limit inputs.
  const [errors, setErrors] = useState<Partial<Record<string, string>>>({});
  const [focusField, setFocusField] = useState<string>();
  const [dirty, setDirty] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const [choices, setChoices] = useState<SetupOptions | null | undefined>(
    initialChoices,
  );
  const initialPodCeiling =
    initialChoices === undefined
      ? defaultPodResourceCeiling
      : (initialChoices?.podCeiling ?? minimumPodResourceCeiling);
  const podCeiling =
    choices === undefined
      ? defaultPodResourceCeiling
      : (choices?.podCeiling ?? minimumPodResourceCeiling);
  const [selectedRoute, setRoutingBackend] =
    useState<RoutingBackendId>("buildkite");
  const routingBackend =
    choices?.buildkiteConfigured === false ? "github" : selectedRoute;
  const needsQueue = routingBackend !== "github";
  const editRouting =
    routingBackend !== "buildkite" && isInstallationAdmin(session);
  const [queues, setQueues] = useState<BuildkiteQueueChoice[] | null>();
  const [queue, setQueue] = useState(() => ({
    ...emptyQueue,
    clusterId:
      initialChoices?.clusters?.length === 1
        ? initialChoices.clusters[0]!.id
        : "",
  }));
  const [manualQueue, setManualQueue] = useState(false);
  const [agentToken, setAgentToken] = useState("");
  const [poolId, setPoolId] = useState<string>();
  const [namePattern, setNamePattern] = useState<string>();
  const [region, setRegion] = useState(() => {
    const available = initialChoices?.regions?.filter(
      ({ hasCapacity }) => hasCapacity,
    );
    return available?.length === 1 ? available[0]!.id : "";
  });
  const [manualRegion, setManualRegion] = useState(false);
  const [registryId, setRegistryId] = useState(
    () =>
      initialChoices?.releaseRegistryId ??
      (initialChoices?.registries?.length === 1
        ? initialChoices.registries[0]!.id
        : ""),
  );
  const [manualRegistry, setManualRegistry] = useState(false);
  const [repository, setRepository] = useState("");
  const [repoSearchQuery, setRepoSearchQuery] = useState("");
  const [manualImage, setManualImage] = useState(false);
  const [manualImageParts, setManualImageParts] = useState({
    namespace: "",
    name: "",
  });
  const [tag, setTag] = useState("");
  const [imageVariant, setImageVariant] = useState<RunnerImageVariantId>(
    DEFAULT_RUNNER_IMAGE_VARIANT,
  );
  const [repositoryChoices, setRepositoryChoices] = useState<
    BunnyImageRepository[]
  >([]);
  const [tagChoices, setTagChoices] = useState<string[]>([]);
  const [repoLookup, setRepoLookup] = useState<LookupState>("idle");
  const [tagLookup, setTagLookup] = useState<LookupState>("idle");
  const [digestLookup, setDigestLookup] = useState<DigestLookupState>("idle");
  const [repoRetry, setRepoRetry] = useState(0);
  const [tagRetry, setTagRetry] = useState(0);
  const [digestRetry, setDigestRetry] = useState(0);
  const [generateToken, setGenerateToken] = useState(
    Boolean(initialChoices?.canGenerateAgentToken),
  );
  const [generationUnconfirmed, setGenerationUnconfirmed] = useState(false);
  const [advancedImageOpen, setAdvancedImageOpen] = useState(false);
  const [pin, setPin] = useState<ImagePin>();
  const [runnerSize, setRunnerSize] = useState<RunnerSizeChoice>(() =>
    defaultRunnerSizeForCeiling(initialPodCeiling),
  );
  const runnerSizeTouched = useRef(false);
  const [customCpu, setCustomCpu] = useState(() =>
    defaultRunnerSizeForCeiling(initialPodCeiling) === "custom"
      ? String(initialPodCeiling.cpuMillis / 1_000)
      : "",
  );
  const [customMemory, setCustomMemory] = useState("");
  const [extraContainers, setExtraContainers] = useState<PoolExtraContainer[]>(
    [],
  );
  const [volumes, setVolumes] = useState<PoolVolume[]>([]);
  const [remoteBuilderDraft, setRemoteBuilderDraft] =
    useState<RemoteBuilderDraft>(() => emptyRemoteBuilderDraft());
  const [maxRunnersPerPodText, setMaxRunnersPerPodText] = useState("");
  const [adminCeiling, setAdminCeiling] = useState("2");
  const [initialPolicy, setInitialPolicy] = useState(true);
  const [preferredMode, setScalingMode] = useState<string>();
  const scalingMode = preferredMode ?? "queue";
  const [fixedCount, setFixedCount] = useState("1");
  const [idleMin, setIdleMin] = useState("1");
  const [busyTarget, setBusyTarget] = useState("1");
  const [poolIdleMinutes, setPoolIdleMinutes] = useState("2");

  const maxRunners =
    /^\d+$/.test(adminCeiling.trim()) &&
    Number(adminCeiling) >= 1 &&
    Number(adminCeiling) <= 1_000
      ? Number(adminCeiling)
      : null;
  const manualRepository = {
    namespace: manualImageParts.namespace.trim(),
    name: manualImageParts.name.trim(),
  };
  const badManualField = !imagePartPattern.test(manualRepository.namespace)
    ? "namespace"
    : !imagePartPattern.test(manualRepository.name)
      ? "imageName"
      : null;
  const pickerRepository =
    repositoryChoices.find(
      ({ namespace, name }) => `${namespace}/${name}` === repository.trim(),
    ) ?? parseRepository(repository.trim());
  const splitRepository = badManualField ? null : manualRepository;
  const imageRepository = manualImage ? splitRepository : pickerRepository;
  const imageNamespace = imageRepository?.namespace ?? "";
  const imageName = imageRepository?.name ?? "";
  const imageIdentity = JSON.stringify([
    registryId.trim(),
    imageNamespace,
    imageName,
    tag.trim(),
  ]);
  const currentPin = pin?.identity === imageIdentity ? pin : undefined;
  const pinnedDigest = currentPin?.digest.trim() ?? "";
  const hasManualPin =
    currentPin?.source === "manual" && digestPattern.test(pinnedDigest);
  const defaults = queueDefaults(needsQueue ? queue.queueKey : "");
  const effectivePoolId = poolId ?? defaults.id;
  const effectiveNamePattern = namePattern ?? defaults.namePattern;
  const regionGroups = groupBunnyRegions(choices?.regions);
  const flatRegions = regionGroups.flatMap((group) => group.options);
  const registries = [
    ...(choices?.registries?.map(({ id, name }) => ({
      value: id,
      label: name,
    })) ?? []),
    { value: "github", label: "GitHub Packages (GHCR)" },
    { value: "dockerhub", label: "Docker Hub" },
  ];
  const configuredRegistry = choices?.releaseRegistryId;
  if (
    configuredRegistry &&
    !registries.some(({ value }) => value === configuredRegistry)
  ) {
    registries.unshift({
      value: configuredRegistry,
      label: `Configured registry (${configuredRegistry})`,
    });
  }
  const discoverRegion =
    !manualRegion &&
    flatRegions.length > 0 &&
    (!region || flatRegions.some(({ value }) => value === region));
  const discoverRegistry =
    !manualRegistry &&
    (!registryId || registries.some(({ value }) => value === registryId));
  const publicRegistry = isPublicRegistry(registryId);
  const reservedCpuMillis = extraContainers.reduce(
    (sum, entry) =>
      sum +
      (Number.isFinite(entry.cpuMillis) && entry.cpuMillis > 0
        ? entry.cpuMillis
        : 0),
    0,
  );
  const reservedMemoryMiB = extraContainers.reduce(
    (sum, entry) =>
      sum +
      (Number.isFinite(entry.memoryMiB) && entry.memoryMiB > 0
        ? entry.memoryMiB
        : 0),
    0,
  );
  const presets = runnerSizePresets(podCeiling, {
    cpuMillis: reservedCpuMillis,
    memoryMiB: reservedMemoryMiB,
  });
  const defaultAvailablePreset =
    presets.find((preset) => preset.available) ?? null;
  const unavailablePresets = presets.filter((preset) => !preset.available);
  const activePreset =
    runnerSize === "custom"
      ? null
      : (presets.find((preset) => preset.id === runnerSize) ??
        presetForSize(runnerSize, podCeiling));
  const effectiveCpuText = activePreset
    ? String(activePreset.cpuMillis / 1_000)
    : customCpu;
  const effectiveMemoryText = activePreset
    ? String(activePreset.memoryMiB)
    : customMemory;
  const parsedCustomCpu =
    runnerSize === "custom" ? parseCpuCores(customCpu) : null;
  const customMemoryDefault =
    parsedCustomCpu !== null
      ? defaultMemoryMiBForCpu(parsedCustomCpu, podCeiling)
      : null;
  const envelope = computeResourceEnvelope(
    { cpuText: effectiveCpuText, memoryText: effectiveMemoryText },
    podCeiling,
    maxRunners,
  );
  const liveRunnerLimits: RunnerResourceLimits = {
    ...(envelope.effectiveCpuCores !== null
      ? { cpuMillis: Math.round(envelope.effectiveCpuCores * 1_000) }
      : {}),
    ...(envelope.effectiveMemoryMiB !== null
      ? { memoryMiB: envelope.effectiveMemoryMiB }
      : {}),
  };
  const registryLabel =
    registries.find(({ value }) => value === registryId)?.label ??
    registryId.trim();

  // Load initial setup options when the dialog opens.
  useEffect(() => {
    if (initialChoices !== undefined) return;
    const controller = new AbortController();
    void setupRead<SetupOptions>(
      "/v1/setup/pool-options",
      controller.signal,
    ).then(
      (options) => {
        if (controller.signal.aborted || !active()) return;
        setChoices(options);
        if (options.clusters?.length === 1) {
          const clusterId = options.clusters[0]!.id;
          setQueue((previous) =>
            previous.clusterId ? previous : { ...previous, clusterId },
          );
        }
        const available = options.regions?.filter(
          ({ hasCapacity }) => hasCapacity,
        );
        if (available?.length === 1)
          setRegion((previous) => previous || available[0]!.id);
        const defaultRegistry =
          options.releaseRegistryId ??
          (options.registries?.length === 1 ? options.registries[0]!.id : "");
        if (defaultRegistry)
          setRegistryId((previous) => previous || defaultRegistry);
        if (options.canGenerateAgentToken) setGenerateToken(true);
        if (!runnerSizeTouched.current) {
          const nextDefault = defaultRunnerSizeForCeiling(options.podCeiling);
          setRunnerSize(nextDefault);
          if (nextDefault === "custom") {
            setCustomCpu(String(options.podCeiling.cpuMillis / 1_000));
            setCustomMemory("");
          }
        }
      },
      () => {
        if (!controller.signal.aborted && active()) {
          setChoices(null);
          if (!runnerSizeTouched.current) {
            const nextDefault = defaultRunnerSizeForCeiling(
              minimumPodResourceCeiling,
            );
            setRunnerSize(nextDefault);
            if (nextDefault === "custom") {
              setCustomCpu(String(minimumPodResourceCeiling.cpuMillis / 1_000));
              setCustomMemory("");
            }
          }
        }
      },
    );
    return () => controller.abort();
  }, [active, initialChoices]);

  // Discover Buildkite queues for the selected cluster.
  const discoverQueue =
    needsQueue && !!choices?.clusters?.length && !manualQueue;
  useEffect(() => {
    setQueues(undefined);
    if (!discoverQueue || !queue.clusterId) return;
    const clusterId = queue.clusterId;
    const controller = new AbortController();
    void setupRead<{ queues: BuildkiteQueueChoice[] }>(
      `/v1/setup/queues?clusterId=${encodeURIComponent(clusterId)}`,
      controller.signal,
    ).then(
      ({ queues: next }) => {
        if (controller.signal.aborted || !active()) return;
        setQueues(next);
        if (next.length === 1) {
          const { id, key } = next[0]!;
          setQueue((previous) =>
            previous.clusterId === clusterId && !previous.queueId
              ? { clusterId, queueId: id, queueKey: key }
              : previous,
          );
        }
      },
      () => {
        if (!controller.signal.aborted && active()) setQueues(null);
      },
    );
    return () => controller.abort();
  }, [active, discoverQueue, queue.clusterId]);

  // Automatically populate image repositories when the form opens or the selected registry changes.
  useEffect(() => {
    const trimmedRegistry = registryId.trim();
    if (manualImage || !trimmedRegistry) {
      setRepositoryChoices([]);
      setRepoLookup("idle");
      return;
    }
    const prefix = publicRegistry ? repoSearchQuery.trim() : "";
    if (publicRegistry) {
      if (!prefix || prefix.length > 100 || !imagePrefixPattern.test(prefix)) {
        setRepositoryChoices([]);
        setRepoLookup("idle");
        return;
      }
    }
    const controller = new AbortController();
    const run = () => {
      setRepoLookup("loading");
      void setupRead<{ repositories: BunnyImageRepository[] }>(
        imageRepositoriesPath(trimmedRegistry, prefix),
        controller.signal,
      ).then(
        ({ repositories }) => {
          if (controller.signal.aborted || !active()) return;
          setRepositoryChoices(repositories);
          setRepoLookup("ready");
          if (!publicRegistry && repositories.length === 1) {
            const only = `${repositories[0]!.namespace}/${repositories[0]!.name}`;
            setRepository((previous) => previous || only);
          }
        },
        () => {
          if (controller.signal.aborted || !active()) return;
          setRepositoryChoices([]);
          setRepoLookup("error");
        },
      );
    };
    const timer = publicRegistry ? setTimeout(run, 250) : null;
    if (!timer) run();
    return () => {
      if (timer !== null) clearTimeout(timer);
      controller.abort();
    };
  }, [
    active,
    manualImage,
    publicRegistry,
    registryId,
    repoRetry,
    repoSearchQuery,
  ]);

  // Automatically populate image tags whenever the selected repository changes.
  useEffect(() => {
    const trimmedRegistry = registryId.trim();
    if (manualImage || !trimmedRegistry || !imageNamespace || !imageName) {
      setTagChoices([]);
      setTagLookup("idle");
      return;
    }
    const controller = new AbortController();
    setTagLookup("loading");
    void setupRead<{ tags: string[] }>(
      imageTagsPath(trimmedRegistry, {
        namespace: imageNamespace,
        name: imageName,
      }),
      controller.signal,
    ).then(
      ({ tags }) => {
        if (controller.signal.aborted || !active()) return;
        setTagChoices(tags);
        setTagLookup("ready");
        if (tags.length === 1) {
          setTag((previous) => previous || tags[0]!);
        }
      },
      () => {
        if (controller.signal.aborted || !active()) return;
        setTagChoices([]);
        setTagLookup("error");
      },
    );
    return () => controller.abort();
  }, [active, imageName, imageNamespace, manualImage, registryId, tagRetry]);

  // Automatically resolve the Linux AMD64 digest once registry, repository and tag are selected.
  useEffect(() => {
    const trimmedRegistry = registryId.trim();
    const trimmedTag = tag.trim();
    if (!trimmedRegistry || !imageNamespace || !imageName || !trimmedTag) {
      setDigestLookup("idle");
      return;
    }
    if (hasManualPin) {
      setDigestLookup("ready");
      return;
    }
    if (trimmedTag.length > tagLookupLimit) {
      setDigestLookup("too-long");
      setAdvancedImageOpen(true);
      return;
    }
    const controller = new AbortController();
    const run = () => {
      setDigestLookup("loading");
      void setupRead<{ digest: string; platform: string }>(
        imageDigestPath(
          trimmedRegistry,
          { namespace: imageNamespace, name: imageName },
          trimmedTag,
        ),
        controller.signal,
      ).then(
        (preview) => {
          if (controller.signal.aborted || !active()) return;
          if (
            !digestPattern.test(preview.digest) ||
            preview.platform !== "linux/amd64"
          ) {
            setDigestLookup("error");
            setAdvancedImageOpen(true);
            return;
          }
          setPin({
            identity: imageIdentity,
            digest: preview.digest,
            source: "bunny",
          });
          setDigestLookup("ready");
        },
        () => {
          if (controller.signal.aborted || !active()) return;
          setDigestLookup("error");
          setAdvancedImageOpen(true);
        },
      );
    };
    const timer = manualImage ? setTimeout(run, 300) : null;
    if (!timer) run();
    return () => {
      if (timer !== null) clearTimeout(timer);
      controller.abort();
    };
  }, [
    active,
    digestRetry,
    hasManualPin,
    imageIdentity,
    imageName,
    imageNamespace,
    manualImage,
    registryId,
    tag,
  ]);

  useEffect(() => {
    if (pending || !focusField) return;
    const target = formRef.current?.elements.namedItem(focusField);
    if (target instanceof HTMLElement && dialog.open) target.focus();
    setFocusField(undefined);
  }, [dialog, focusField, pending]);

  function setFieldError(name: string, error: string | undefined) {
    setErrors((previous) =>
      previous[name] === error ? previous : { ...previous, [name]: error },
    );
  }

  function validateField(name: string, value: string) {
    const error = validatePoolCreateField(name, value, {
      ceiling: podCeiling,
      maxRunners,
      idleMin: scalingMode === "activity" ? idleMin : undefined,
    });
    setFieldError(name, error);
    return error;
  }

  function showFieldError(name: string, error: string) {
    if (!Object.hasOwn(fieldLabels, name)) return;
    const input = formRef.current?.elements.namedItem(name);
    setErrors({ [name]: error });
    setStatus(
      document.activeElement === input
        ? error
        : "Review the highlighted field.",
    );
    setFocusField(name);
  }

  function changeRegistry(nextRegistry: string) {
    setDirty(true);
    setRegistryId(nextRegistry);
    setRepository("");
    setRepoSearchQuery("");
    setTag("");
    setRepositoryChoices([]);
    setTagChoices([]);
    setPin(undefined);
    setFieldError(
      "registryId",
      nextRegistry.trim() ? undefined : "Choose an image registry.",
    );
  }

  function changeRepository(value: string) {
    setDirty(true);
    setRepository(value);
    setTag("");
    setTagChoices([]);
    setPin(undefined);
    setFieldError("repository", undefined);
  }

  function changeTag(value: string) {
    setDirty(true);
    setTag(value);
    setPin(undefined);
    setFieldError("tag", undefined);
  }

  function changeManualImageParts(parts: BunnyImageRepository) {
    setDirty(true);
    setManualImageParts(parts);
    setPin(undefined);
  }

  function changeImageEntryMode(manual: boolean) {
    setDirty(true);
    const prefill =
      manual && !manualImageParts.namespace && !manualImageParts.name
        ? pickerRepository
        : null;
    if (prefill) setManualImageParts(prefill);
    setManualImage(manual);
    const next = manual ? (prefill ?? splitRepository) : pickerRepository;
    if (
      next?.namespace !== imageRepository?.namespace ||
      next?.name !== imageRepository?.name
    ) {
      setTagChoices([]);
      setPin(undefined);
    }
  }

  function changeRunnerSize(nextSize: RunnerSizeChoice) {
    setDirty(true);
    runnerSizeTouched.current = true;
    if (nextSize === "custom" && !customCpu && !customMemory) {
      const seed =
        (activePreset?.available ? activePreset : null) ??
        firstAvailablePreset(podCeiling);
      if (seed) {
        setCustomCpu(String(seed.cpuMillis / 1_000));
        setCustomMemory(String(seed.memoryMiB));
      } else {
        setCustomCpu(String(podCeiling.cpuMillis / 1_000));
        setCustomMemory("");
      }
    }
    setRunnerSize(nextSize);
    setFieldError("runnerSize", undefined);
    setFieldError("poolLimitCpu", undefined);
    setFieldError("poolLimitMemory", undefined);
  }

  function changeScalingMode(nextMode: string) {
    setDirty(true);
    setScalingMode(nextMode);
    if (nextMode === "queue" && poolIdleMinutes === "60")
      setPoolIdleMinutes("2");
    if (nextMode === "activity" && poolIdleMinutes === "2")
      setPoolIdleMinutes("60");
    setErrors((previous) => ({
      ...previous,
      fixedCount: undefined,
      idleMin: undefined,
      busyTarget: undefined,
      poolIdleMinutes: undefined,
    }));
  }

  function showRepositoryError() {
    if (manualImage && badManualField) {
      showFieldError(
        badManualField,
        `Enter a valid ${fieldLabels[badManualField].toLowerCase()}.`,
      );
    } else {
      showFieldError(
        "repository",
        "Choose a repository from the list or switch to manual image entry.",
      );
    }
  }

  const field = (
    name: FieldName,
    input: Omit<ComponentProps<typeof CreateField>, "name" | "error"> = {},
  ) => <CreateField name={name} error={errors[name]} {...input} />;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving.current) return;
    let githubRouting;
    if (editRouting) {
      const values = new FormData(event.currentTarget);
      const fields = routeValues(values);
      if (!values.has("githubRevision") || !fields) {
        setStatus(
          values.has("githubRevision")
            ? "Choose at least one repository."
            : "Load GitHub routing before creating this pool.",
        );
        return;
      }
      githubRouting = {
        ...fields,
        revision: Number(values.get("githubRevision")),
      };
    }
    const trimmedId = effectivePoolId.trim();
    const trimmedPattern = effectiveNamePattern.trim();
    const trimmedRegion = region.trim();
    const trimmedRegistry = registryId.trim();
    const trimmedTag = tag.trim();

    if (needsQueue && (!queue.clusterId || !queue.queueId || !queue.queueKey)) {
      setStatus("Choose a Buildkite queue or enter its details manually.");
      setFocusField(
        discoverQueue
          ? queue.clusterId
            ? "queueId"
            : "clusterId"
          : "clusterId",
      );
      return;
    }
    const mint = needsQueue && generateToken && !generationUnconfirmed;
    if (needsQueue && !mint && !agentToken.trim()) {
      showFieldError(
        "agentToken",
        "Enter a Buildkite agent token for this queue.",
      );
      return;
    }
    if (!trimmedRegistry) {
      showFieldError("registryId", "Choose an image registry.");
      return;
    }
    if (!imageRepository) {
      showRepositoryError();
      return;
    }
    if (!trimmedTag) {
      showFieldError("tag", "Choose or enter an image version name.");
      return;
    }
    if (!digestPattern.test(pinnedDigest)) {
      setAdvancedImageOpen(true);
      setStatus(
        digestLookup === "loading"
          ? "Wait for the exact Linux AMD64 image version to finish looking up before creating the pool."
          : "Look up the exact Linux AMD64 image version or enter one under Manual registry & image ID options before creating the pool.",
      );
      return;
    }
    const regionError = validateField("region", trimmedRegion);
    if (regionError) {
      showFieldError("region", regionError);
      return;
    }
    const ceilingError = validateField("adminCeiling", adminCeiling);
    if (ceilingError || maxRunners === null) {
      showFieldError(
        "adminCeiling",
        ceilingError ?? "Enter a whole number between 1 and 1000.",
      );
      return;
    }
    const idError = validateField("id", trimmedId);
    if (idError) {
      showFieldError("id", idError);
      return;
    }
    const patternError = validateField("namePattern", trimmedPattern);
    if (patternError) {
      showFieldError("namePattern", patternError);
      return;
    }

    const resolvedLimits = resolveCreateResourceLimits(
      { size: runnerSize, customCpu, customMemory },
      podCeiling,
    );
    if ("error" in resolvedLimits) {
      showFieldError(resolvedLimits.field, resolvedLimits.error);
      return;
    }
    const limits: RunnerResourceLimits = resolvedLimits.value;
    const parsedGroupCap = parseMaxRunnersPerPodText(maxRunnersPerPodText);
    if (parsedGroupCap.error) {
      showFieldError("maxRunnersPerPod", parsedGroupCap.error);
      return;
    }
    const layoutIssues = validatePodLayout(
      { runnerLimits: limits, extraContainers, volumes },
      podCeiling,
    );
    if (layoutIssues.length > 0) {
      setStatus(layoutIssues[0]!.message);
      return;
    }
    const remoteBuilderIssues = validateRemoteBuilderDraft(remoteBuilderDraft);
    if (remoteBuilderIssues.length > 0) {
      setStatus(remoteBuilderIssues[0]!.message);
      return;
    }
    const remoteBuilder = buildRemoteBuilderPayload(remoteBuilderDraft);
    const packingCheck = planRunnerPacking({
      runnerCount: maxRunners,
      ...(limits.cpuMillis !== undefined
        ? { cpuMillis: limits.cpuMillis }
        : {}),
      ...(limits.memoryMiB !== undefined
        ? { memoryMiB: limits.memoryMiB }
        : {}),
      extraContainers: extraContainers.map(
        ({ name, cpuMillis, memoryMiB }) => ({ name, cpuMillis, memoryMiB }),
      ),
      region: trimmedRegion,
      ...(parsedGroupCap.value !== undefined
        ? { maxRunnersPerPod: parsedGroupCap.value }
        : {}),
      limits: podPackingLimitsFromCeiling(
        podCeiling,
        choices?.maxReplicasPerAppPerRegion ??
          defaultMaxReplicasPerAppPerRegion,
      ),
    });
    if (!packingCheck.ok) {
      setStatus(packingCheck.message);
      return;
    }

    let scalingPolicy: Record<string, unknown> | undefined;
    if (initialPolicy) {
      const policy = policyFromFields({
        mode: scalingMode,
        fixedCount,
        idleMin,
        busyTarget,
        poolIdleMinutes,
        shutdownQuietMinutes: "10",
        runnerRefreshMinutes: "",
      });
      if ("error" in policy) {
        showFieldError(policy.field, policy.error);
        return;
      }
      if (scalingMode === "fixed" && Number(fixedCount) > maxRunners) {
        showFieldError(
          "fixedCount",
          `Must not exceed maximum runners (${maxRunners}).`,
        );
        return;
      }
      if (scalingMode === "activity" && Number(idleMin) > maxRunners) {
        showFieldError(
          "idleMin",
          `Must not exceed maximum runners (${maxRunners}).`,
        );
        return;
      }
      if (scalingMode !== "fixed" && Number(busyTarget) > maxRunners) {
        showFieldError(
          "busyTarget",
          `Must not exceed maximum runners (${maxRunners}).`,
        );
        return;
      }
      scalingPolicy = policy.value;
    }

    saving.current = true;
    setPending(true);
    dialog.setAttribute("closedby", "none");
    const prevent = (cancelEvent: Event) => cancelEvent.preventDefault();
    dialog.addEventListener("cancel", prevent);
    try {
      setStatus("Creating pool…");
      const response = await send(
        "/v1/pools",
        session,
        "POST",
        buildCreatePoolPayload({
          id: trimmedId,
          routingBackend,
          githubRouting,
          ...queue,
          generateAgentToken: mint,
          agentToken,
          namePattern: trimmedPattern,
          region: trimmedRegion,
          registryId: trimmedRegistry,
          image: { ...imageRepository, tag: trimmedTag, digest: pinnedDigest },
          imageVariant,
          adminCeiling: maxRunners,
          limits,
          maxRunnersPerPod: parsedGroupCap.value,
          extraContainers,
          volumes,
          remoteBuilder,
          scalingPolicy,
        }),
      );
      if (!active()) return;
      if (response.status === 201) {
        const result = (await response.json().catch(() => null)) as {
          agentTokenPreflight?: AgentTokenPreflight;
          scalingPolicy?: unknown;
        } | null;
        if (!active()) return;
        const warnings: PoolTokenWarningDetail[] = [
          ...preflightWarningDetails(result?.agentTokenPreflight),
          // A manager that didn't save the policy says so, or doesn't know the field.
          ...(scalingPolicy && result?.scalingPolicy !== "saved"
            ? [
                {
                  code: "scaling-policy-unconfirmed",
                  message: unconfirmedPolicy,
                },
              ]
            : []),
        ];
        if (warnings.length) setSavedWarnings(warnings);
        else dismiss();
        refresh(warnings.length ? undefined : trimmedId || undefined);
        return;
      }
      const problem = (await response.json().catch(() => null)) as {
        error?: string;
        field?: string;
        message?: string;
      } | null;
      if (!active()) return;
      if (
        mint &&
        generationRefusals.get(problem?.error ?? "") !== response.status
      ) {
        showUnconfirmedGeneration();
        return;
      }
      const scalingField = problem?.field?.startsWith("scalingPolicy.")
        ? problem.field.slice("scalingPolicy.".length)
        : undefined;
      if (scalingField && Object.hasOwn(fieldLabels, scalingField)) {
        showFieldError(
          scalingField,
          problem?.message ??
            `Enter a valid ${fieldLabels[scalingField as FieldName].toLowerCase()}.`,
        );
        return;
      }
      if (problem?.message) {
        setStatus(problem.message);
        return;
      }
      if (
        problem?.error === "agent-token-creation-refused" ||
        problem?.error === "agent-token-generation-disabled"
      ) {
        setGenerateToken(false);
        setStatus(
          "Buildkite couldn't create the token. Check that your Buildkite API token can manage clusters, or paste an existing token.",
        );
        return;
      }
      if (
        problem?.error === "queue-key-mismatch" ||
        problem?.error === "queue-verification-unavailable"
      ) {
        setStatus(
          "MagicKites couldn't confirm this cluster and queue together. Check the queue selection before saving.",
        );
        return;
      }
      const invalidField =
        problem?.field === "namespace"
          ? manualImage
            ? "namespace"
            : "repository"
          : problem?.field === "name"
            ? manualImage
              ? "imageName"
              : "repository"
            : problem?.field;
      if (problem?.error === "pool-creation-in-progress") {
        setStatus(
          "Another pool save is still using this ID or name template. Check Pools and, if the pool is absent, check the cluster's Agent Tokens before trying again.",
        );
      } else if (problem?.error === "pool-exists")
        showFieldError("id", "That pool ID is already in use.");
      else if (problem?.error === "name-pattern-overlaps")
        showFieldError(
          "namePattern",
          "Choose a name template that doesn't overlap another pool.",
        );
      else if (problem?.error === "name-pattern-app-conflict")
        showFieldError(
          "namePattern",
          "Choose a name template that doesn't match an existing Bunny app.",
        );
      else if (problem?.error === "app-inventory-unavailable")
        setStatus("Couldn't check existing Bunny apps right now. Try again.");
      else if (response.status === 403)
        setStatus("An installation Admin is required to create a pool.");
      else if (invalidField?.startsWith("runnerResources.")) {
        setStatus(
          "Check the runner limits against Bunny's maximum CPU and memory.",
        );
      } else if (invalidField && Object.hasOwn(fieldLabels, invalidField)) {
        showFieldError(
          invalidField,
          `Enter a valid ${fieldLabels[invalidField as FieldName].toLowerCase()}.`,
        );
      } else setStatus("Couldn't create the pool.");
    } catch {
      if (active() && mint) showUnconfirmedGeneration();
      else if (active())
        setStatus(
          "MagicKites didn't respond. Refresh the fleet before trying again.",
        );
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
    setStatus(
      "MagicKites couldn't confirm creation. Check Pools and the cluster's Agent Tokens for this pool before trying again.",
    );
  }

  const summary = summarizePoolCreate({
    routingBackend,
    poolId: effectivePoolId,
    namePattern: effectiveNamePattern,
    queueKey: queue.queueKey,
    hasQueue: Boolean(queue.clusterId && queue.queueId && queue.queueKey),
    generateToken: generateToken && !generationUnconfirmed,
    hasAgentToken: Boolean(agentToken.trim()),
    registryLabel,
    imageRepository,
    imageVariant,
    tag,
    digest: pinnedDigest,
    digestLoading: digestLookup === "loading",
    region,
    regions: choices?.regions,
    size: runnerSize,
    customCpu,
    customMemory,
    podCeiling,
    extraContainers,
    volumes,
    maxRunners,
    initialPolicy,
    scalingMode,
    fixedCount,
    idleMin,
    busyTarget,
    poolIdleMinutes,
  });

  const repoOptionStrings = repositoryChoices.map(
    ({ namespace, name }) => `${namespace}/${name}`,
  );
  const repoHint = !registryId.trim()
    ? "Choose a registry first to load repositories."
    : repoLookup === "error"
      ? "Could not list repositories from this registry."
      : publicRegistry
        ? "Type a prefix (for example owner/image) to search this public registry."
        : repoLookup === "ready" && repoOptionStrings.length === 0
          ? "No repositories returned. Switch to manual image entry below."
          : undefined;
  const tagHint = !imageRepository
    ? "Choose a repository first to load tags."
    : tagLookup === "error"
      ? "Could not list tags for this repository."
      : tagLookup === "ready" && tagChoices.length === 0
        ? "No tags returned. Switch to manual image entry below."
        : undefined;

  const sizingBadge =
    envelope.sizing === "invalid"
      ? { tone: "critical", label: resourceFieldLabels.invalidLimit }
      : envelope.sizing === "above-ceiling"
        ? { tone: "critical", label: resourceFieldLabels.aboveMax }
        : envelope.sizing === "near-ceiling"
          ? { tone: "attention", label: resourceFieldLabels.closeToMax }
          : { tone: "good", label: resourceFieldLabels.goodSize };

  if (savedWarnings.length)
    return (
      <>
        <DialogHeading id={heading} close={dismiss}>
          Pool created
        </DialogHeading>
        <PoolTokenWarnings warningDetails={savedWarnings} />
      </>
    );

  return (
    <>
      <DialogHeading id={heading} close={dismiss} disabled={pending} cancel>
        Create pool
      </DialogHeading>
      <form
        className="settings-form"
        ref={formRef}
        data-dirty={dirty ? "true" : undefined}
        onSubmit={(event) => void submit(event)}
        onInvalid={({ target }) => {
          if (
            target instanceof HTMLInputElement ||
            target instanceof HTMLSelectElement
          ) {
            const { name, validationMessage } = target;
            if (name === "digest") setAdvancedImageOpen(true);
            setErrors((previous) => ({
              ...previous,
              [name]: validationMessage,
            }));
          }
        }}
        onInput={({ target }) => {
          setDirty(true);
          if (
            !(
              target instanceof HTMLInputElement ||
              target instanceof HTMLSelectElement
            ) ||
            !errors[target.name]
          )
            return;
          setErrors((previous) => ({
            ...previous,
            [target.name]: target.validationMessage || undefined,
          }));
        }}
      >
        <fieldset className="form-group" disabled={pending}>
          <legend>1. Job routing</legend>
          <PoolRouting
            value={routingBackend}
            disabled={choices?.buildkiteConfigured === false}
            onChange={(next) => {
              setDirty(true);
              setRoutingBackend(next);
              setStatus("");
              if (next === "github") setAgentToken("");
            }}
          />
          {editRouting && <NewPoolRoute />}
          {needsQueue && (
            <>
              <div className="form-grid">
                {discoverQueue ? (
                  <>
                    <label className="field">
                      Cluster
                      <select
                        value={queue.clusterId}
                        id="create-pool-clusterId"
                        name="clusterId"
                        required
                        onChange={(event) => {
                          setDirty(true);
                          setQueues(undefined);
                          setQueue({
                            ...emptyQueue,
                            clusterId: event.target.value,
                          });
                        }}
                      >
                        <option value="">Choose a cluster</option>
                        {choices?.clusters?.map(({ id, name }) => (
                          <option key={id} value={id}>
                            {name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="field">
                      Queue
                      <select
                        value={queue.queueId}
                        id="create-pool-queueId"
                        name="queueId"
                        required
                        disabled={!queues?.length}
                        onChange={(event) => {
                          setDirty(true);
                          const selected = queues?.find(
                            ({ id }) => id === event.target.value,
                          );
                          setQueue({
                            ...queue,
                            queueId: selected?.id ?? "",
                            queueKey: selected?.key ?? "",
                          });
                        }}
                      >
                        <option value="">
                          {queue.clusterId && queues === undefined
                            ? "Loading queues…"
                            : "Choose a self-hosted queue"}
                        </option>
                        {queues?.map(({ id, key }) => (
                          <option key={id} value={id}>
                            {key}
                          </option>
                        ))}
                      </select>
                    </label>
                  </>
                ) : (
                  <>
                    {field("clusterId", {
                      maxLength: 36,
                      value: queue.clusterId,
                      onChange: (event) => {
                        setDirty(true);
                        setManualQueue(true);
                        setQueue({ ...queue, clusterId: event.target.value });
                      },
                    })}
                    {field("queueId", {
                      maxLength: 36,
                      value: queue.queueId,
                      onChange: (event) => {
                        setDirty(true);
                        setManualQueue(true);
                        setQueue({ ...queue, queueId: event.target.value });
                      },
                    })}
                    {field("queueKey", {
                      maxLength: 100,
                      value: queue.queueKey,
                      onChange: (event) => {
                        setDirty(true);
                        setManualQueue(true);
                        setQueue({ ...queue, queueKey: event.target.value });
                      },
                    })}
                  </>
                )}
              </div>
              {discoverQueue &&
                queue.clusterId &&
                (queues === null || queues?.length === 0) && (
                  <p className="muted">
                    No compatible queues could be loaded. Check Buildkite access
                    or enter the queue details manually.
                  </p>
                )}
              <div className="pool-create-toggles">
                {choices?.clusters?.length ? (
                  <label className="field-check">
                    <input
                      type="checkbox"
                      checked={manualQueue}
                      onChange={(event) => {
                        setDirty(true);
                        setManualQueue(event.target.checked);
                        if (!event.target.checked)
                          setQueue({
                            ...emptyQueue,
                            clusterId:
                              choices.clusters?.length === 1
                                ? choices.clusters[0]!.id
                                : "",
                          });
                      }}
                    />{" "}
                    Enter queue details manually
                  </label>
                ) : (
                  <p className="muted">
                    {choices === undefined
                      ? "Looking up Buildkite clusters…"
                      : "Cluster discovery needs a Buildkite API token with cluster read access."}
                  </p>
                )}
                {choices?.canGenerateAgentToken && (
                  <label className="field-check">
                    <input
                      type="checkbox"
                      checked={generateToken}
                      disabled={generationUnconfirmed}
                      onChange={(event) => {
                        setDirty(true);
                        setGenerateToken(event.target.checked);
                      }}
                    />
                    Create a Buildkite agent token for this queue automatically
                  </label>
                )}
              </div>
              {!generateToken &&
                field("agentToken", {
                  type: "password",
                  autoComplete: "new-password",
                  maxLength: 512,
                  value: agentToken,
                  onChange: (event) => {
                    setDirty(true);
                    setAgentToken(event.target.value);
                    if (event.target.value.trim())
                      setFieldError("agentToken", undefined);
                  },
                  hint:
                    "Restrict the token to the selected queue in Buildkite. " +
                    agentTokenPreflightHint,
                })}
            </>
          )}
        </fieldset>

        <fieldset className="form-group" disabled={pending}>
          <legend>2. Runner image</legend>
          <div className="form-grid">
            {field("registryId", {
              maxLength: 128,
              value: registryId,
              onChange: (event) => changeRegistry(event.target.value),
              choices: discoverRegistry ? registries : undefined,
              hint: discoverRegistry
                ? undefined
                : "Enter a Bunny registry ID, github, or dockerhub.",
            })}
            {!manualImage ? (
              <>
                <SearchablePicker
                  name="repository"
                  label={fieldLabels.repository}
                  value={repository}
                  choices={repoOptionStrings}
                  loading={repoLookup === "loading"}
                  disabled={!registryId.trim()}
                  placeholder={
                    publicRegistry
                      ? "Type prefix to search…"
                      : "Choose image repository"
                  }
                  loadingPlaceholder="Loading repositories…"
                  emptyMessage={
                    publicRegistry
                      ? repoSearchQuery.trim()
                        ? "No matching public repositories."
                        : "Type a prefix to search public registries."
                      : "No matching repositories."
                  }
                  hint={repoHint}
                  error={errors.repository}
                  onSelect={changeRepository}
                  onQueryChange={
                    publicRegistry ? setRepoSearchQuery : undefined
                  }
                  onRetry={
                    repoLookup === "error"
                      ? () => setRepoRetry((n) => n + 1)
                      : undefined
                  }
                  onBlurValidate={() => {
                    if (repository) validateField("repository", repository);
                  }}
                />
                <SearchablePicker
                  name="tag"
                  label={fieldLabels.tag}
                  value={tag}
                  choices={tagChoices}
                  loading={tagLookup === "loading"}
                  disabled={!imageRepository}
                  placeholder="Choose image tag"
                  loadingPlaceholder="Loading tags…"
                  emptyMessage="No matching tags."
                  hint={tagHint}
                  error={errors.tag}
                  onSelect={changeTag}
                  onRetry={
                    tagLookup === "error"
                      ? () => setTagRetry((n) => n + 1)
                      : undefined
                  }
                  onBlurValidate={() => {
                    if (tag) validateField("tag", tag);
                  }}
                />
              </>
            ) : (
              <>
                {field("namespace", {
                  maxLength: 128,
                  value: manualImageParts.namespace,
                  onChange: (event) =>
                    changeManualImageParts({
                      ...manualImageParts,
                      namespace: event.target.value,
                    }),
                  onBlur: (event) =>
                    validateField("namespace", event.target.value),
                })}
                {field("imageName", {
                  maxLength: 128,
                  value: manualImageParts.name,
                  onChange: (event) =>
                    changeManualImageParts({
                      ...manualImageParts,
                      name: event.target.value,
                    }),
                  onBlur: (event) =>
                    validateField("imageName", event.target.value),
                })}
                {field("tag", {
                  maxLength: 128,
                  value: tag,
                  onChange: (event) => changeTag(event.target.value),
                  onBlur: (event) => validateField("tag", event.target.value),
                })}
              </>
            )}
          </div>

          {(digestLookup !== "idle" || digestPattern.test(pinnedDigest)) && (
            <div
              className="notice digest-review"
              role="status"
              data-tone={
                digestLookup === "error" || digestLookup === "too-long"
                  ? "error"
                  : digestLookup === "loading"
                    ? "loading"
                    : undefined
              }
            >
              {digestLookup === "loading" && (
                <p>
                  Looking up the exact Linux AMD64 image version for{" "}
                  <code>
                    {imageNamespace}/{imageName}:{tag}
                  </code>
                  …
                </p>
              )}
              {digestLookup !== "loading" &&
                digestPattern.test(pinnedDigest) && (
                  <>
                    <strong>
                      {currentPin?.source === "manual"
                        ? "Manual exact image version (Linux AMD64)"
                        : "Exact image version verified (Linux AMD64)"}
                    </strong>
                    <p>
                      <code>{pinnedDigest}</code>
                    </p>
                  </>
                )}
              {digestLookup === "too-long" &&
                !digestPattern.test(pinnedDigest) && (
                  <p>
                    Bunny looks up version names up to {tagLookupLimit}{" "}
                    characters. Enter the exact Linux AMD64 image version below.
                  </p>
                )}
              {digestLookup === "error" &&
                !digestPattern.test(pinnedDigest) && (
                  <p>
                    Couldn&apos;t look up the exact Linux AMD64 image version
                    automatically.{" "}
                    <IconButton
                      icon="retry"
                      size="row"
                      tone="ghost"
                      label="Retry exact image lookup"
                      tooltip="Retry"
                      onClick={() => setDigestRetry((n) => n + 1)}
                    />{" "}
                    or enter an image ID below.
                  </p>
                )}
            </div>
          )}

          <div className="pool-create-toggles">
            <label className="field-check">
              <input
                type="checkbox"
                checked={manualImage}
                onChange={(event) => changeImageEntryMode(event.target.checked)}
              />
              Enter image manually
            </label>
          </div>

          <RunnerImageVariantPicker
            id="create-pool-imageVariant"
            value={imageVariant}
            disabled={pending}
            error={errors.imageVariant}
            onChange={(nextVariant) => {
              setDirty(true);
              setImageVariant(nextVariant);
              setFieldError("imageVariant", undefined);
            }}
          />

          <details
            className="advanced-settings"
            open={advancedImageOpen}
            onToggle={(event) => setAdvancedImageOpen(event.currentTarget.open)}
          >
            <summary>Manual registry ID &amp; image ID override</summary>
            <div className="advanced-stack">
              <label className="field-check">
                <input
                  type="checkbox"
                  checked={!discoverRegistry}
                  onChange={(event) => {
                    setDirty(true);
                    setManualRegistry(event.target.checked);
                    if (
                      !event.target.checked &&
                      !registries.some(({ value }) => value === registryId)
                    ) {
                      changeRegistry("");
                    }
                  }}
                />{" "}
                Enter registry ID manually
              </label>
              {field("digest", {
                maxLength: 71,
                pattern: "sha256:[0-9a-f]{64}",
                required: false,
                value: currentPin?.source === "manual" ? currentPin.digest : "",
                onChange: (event) => {
                  setDirty(true);
                  const next = event.target.value;
                  setPin(
                    next.trim()
                      ? {
                          identity: imageIdentity,
                          digest: next,
                          source: "manual",
                        }
                      : undefined,
                  );
                  validateField("digest", next);
                },
                onBlur: (event) => validateField("digest", event.target.value),
                hint: "Optional override. Enter a Linux AMD64 image ID (sha256:…) from your registry.",
              })}
            </div>
          </details>
        </fieldset>

        <fieldset className="form-group" disabled={pending}>
          <legend>3. Region, size &amp; capacity</legend>
          <div className="form-grid">
            {discoverRegion ? (
              <div className="field">
                <label htmlFor="create-pool-region">{fieldLabels.region}</label>
                <select
                  id="create-pool-region"
                  name="region"
                  value={region}
                  required
                  aria-invalid={errors.region ? true : undefined}
                  aria-describedby={
                    errors.region ? "create-pool-region-error" : undefined
                  }
                  onChange={(event) => {
                    setDirty(true);
                    setRegion(event.target.value);
                    validateField("region", event.target.value);
                  }}
                >
                  <option value="">Choose a region</option>
                  {regionGroups.map(({ group, options }) => (
                    <optgroup key={group} label={group}>
                      {options.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
                {errors.region && (
                  <p className="field-error" id="create-pool-region-error">
                    {errors.region}
                  </p>
                )}
              </div>
            ) : (
              field("region", {
                maxLength: 32,
                value: region,
                onChange: (event) => {
                  setDirty(true);
                  setRegion(event.target.value);
                },
                onBlur: (event) => validateField("region", event.target.value),
                hint: "Enter a Bunny region code (for example LA or DE).",
              })
            )}

            <div className="field">
              <label htmlFor="create-pool-runnerSize">
                {fieldLabels.runnerSize}
              </label>
              <select
                id="create-pool-runnerSize"
                name="runnerSize"
                value={runnerSize}
                aria-invalid={errors.runnerSize ? true : undefined}
                aria-describedby={
                  errors.runnerSize
                    ? "create-pool-runnerSize-hint create-pool-runnerSize-error"
                    : "create-pool-runnerSize-hint"
                }
                onChange={(event) =>
                  changeRunnerSize(event.target.value as RunnerSizeChoice)
                }
              >
                {presets.map((preset) => (
                  <option
                    key={preset.id}
                    value={preset.id}
                    disabled={!preset.available}
                  >
                    {preset.id === defaultAvailablePreset?.id
                      ? `${preset.label} (default)`
                      : preset.label}
                  </option>
                ))}
                <option value="custom">Custom CPU and memory…</option>
              </select>
              <p className="muted field-hint" id="create-pool-runnerSize-hint">
                Sets the CPU and memory limit for each runner.
                {unavailablePresets.length === presets.length
                  ? ` All standard sizes are above this account's Bunny maximum (${formatCores(podCeiling.cpuMillis / 1_000)} / ${formatMemoryMiB(Math.floor(podCeiling.memoryBytes / bytesPerMiB))}); using Custom.`
                  : unavailablePresets.length > 0
                    ? ` Unavailable: ${unavailablePresets.map((preset) => `${preset.name} (${preset.unavailableReason})`).join("; ")}.`
                    : ""}
              </p>
              {errors.runnerSize && (
                <p className="field-error" id="create-pool-runnerSize-error">
                  {errors.runnerSize}
                </p>
              )}
            </div>

            {runnerSize === "custom" && (
              <>
                {field("poolLimitCpu", {
                  type: "number",
                  min: 0.001,
                  max: podCeiling.cpuMillis / 1_000,
                  step: 0.001,
                  value: customCpu,
                  onChange: (event) => {
                    setDirty(true);
                    setCustomCpu(event.target.value);
                    validateField("poolLimitCpu", event.target.value);
                  },
                  onBlur: (event) =>
                    validateField("poolLimitCpu", event.target.value),
                  hint: `Per-runner CPU limit, up to ${podCeiling.cpuMillis / 1_000} cores.`,
                })}
                {field("poolLimitMemory", {
                  type: "number",
                  min: 1,
                  max: Math.floor(podCeiling.memoryBytes / bytesPerMiB),
                  step: 1,
                  required: false,
                  placeholder: customMemoryDefault
                    ? `${customMemoryDefault.memoryMiB} (4 GB/core default)`
                    : "4 GB per core default",
                  value: customMemory,
                  onChange: (event) => {
                    setDirty(true);
                    setCustomMemory(event.target.value);
                    validateField("poolLimitMemory", event.target.value);
                  },
                  onBlur: (event) =>
                    validateField("poolLimitMemory", event.target.value),
                  hint:
                    customMemoryDefault && !customMemory.trim()
                      ? customMemoryDefault.capped
                        ? `Blank defaults to ${formatMemoryMiB(customMemoryDefault.memoryMiB)} (${customMemoryDefault.memoryMiB} MB, limited to Bunny's maximum from 4 GB per core).`
                        : `Blank defaults to ${formatMemoryMiB(customMemoryDefault.memoryMiB)} (${customMemoryDefault.memoryMiB} MB · 4 GB per core).`
                      : `Optional — leave blank to default to 4 GB per core, up to ${Math.floor(podCeiling.memoryBytes / bytesPerMiB)} MB.`,
                })}
              </>
            )}

            {field("adminCeiling", {
              type: "number",
              min: 1,
              max: 1_000,
              step: 1,
              value: adminCeiling,
              onChange: (event) => {
                const nextValue = event.target.value;
                const nextMax =
                  /^\d+$/.test(nextValue.trim()) &&
                  Number(nextValue) >= 1 &&
                  Number(nextValue) <= 1_000
                    ? Number(nextValue)
                    : null;
                setDirty(true);
                setAdminCeiling(nextValue);
                validateField("adminCeiling", nextValue);
                if (initialPolicy) {
                  const ctx = {
                    ceiling: podCeiling,
                    maxRunners: nextMax,
                    idleMin: scalingMode === "activity" ? idleMin : undefined,
                  };
                  if (scalingMode === "fixed")
                    setFieldError(
                      "fixedCount",
                      validatePoolCreateField("fixedCount", fixedCount, ctx),
                    );
                  else {
                    if (scalingMode === "activity")
                      setFieldError(
                        "idleMin",
                        validatePoolCreateField("idleMin", idleMin, ctx),
                      );
                    setFieldError(
                      "busyTarget",
                      validatePoolCreateField("busyTarget", busyTarget, ctx),
                    );
                  }
                }
              },
              onBlur: (event) =>
                validateField("adminCeiling", event.target.value),
              hint: "Hard cap on how many runners this pool can run at once.",
            })}
          </div>

          {flatRegions.length > 0 && (
            <label className="field-check">
              <input
                type="checkbox"
                checked={!discoverRegion}
                onChange={(event) => {
                  setDirty(true);
                  setManualRegion(event.target.checked);
                  if (
                    !event.target.checked &&
                    !flatRegions.some(({ value }) => value === region)
                  )
                    setRegion("");
                }}
              />{" "}
              Enter region code manually
            </label>
          )}

          <div className="runner-size-summary">
            <div className="runner-size-summary-head">
              <span>
                {envelope.effectiveCpuCores !== null &&
                envelope.effectiveMemoryMiB !== null
                  ? `${formatCores(envelope.effectiveCpuCores)} · ${formatMemoryMiB(envelope.effectiveMemoryMiB)} per runner`
                  : "Enter valid custom CPU and memory"}
                {activePreset && ` · ${activePreset.githubLabel}`}
                {runnerSize === "custom" &&
                  envelope.memorySource === "cpu-default" &&
                  (envelope.memoryDefaultCapped
                    ? " · 4 GB/core limited to Bunny's maximum"
                    : " · default 4 GB/core")}
                {envelope.memoryBlocks64MiB !== null &&
                  ` (${envelope.memoryBlocks64MiB} × 64 MB blocks)`}
              </span>
              <span className={`badge ${sizingBadge.tone}`}>
                {sizingBadge.label}
              </span>
            </div>
            {envelope.poolMaxRunners !== null &&
              envelope.poolMaxCpuCores !== null &&
              envelope.poolMaxMemoryMiB !== null && (
                <p className="muted field-hint">
                  Pool total ({envelope.poolMaxRunners}{" "}
                  {envelope.poolMaxRunners === 1 ? "runner" : "runners"}):{" "}
                  {formatCores(envelope.poolMaxCpuCores)} ·{" "}
                  {formatMemoryMiB(envelope.poolMaxMemoryMiB)}
                  {envelope.cpuCeilingPercent !== null &&
                    envelope.memoryCeilingPercent !== null &&
                    ` · ${envelope.cpuCeilingPercent}% of Bunny's maximum CPU, ${envelope.memoryCeilingPercent}% of Bunny's maximum memory`}
                </p>
              )}
            <p className="muted field-hint">
              Temporary runner disk: {ephemeralStorageLimitGiB} GB per runner
              (fixed, wiped when the runner stops; smaller than GitHub&apos;s 14
              GB default).
            </p>
          </div>

          <RunnerPackingPreview
            runnerCount={maxRunners}
            runnerLimits={liveRunnerLimits}
            extraContainers={extraContainers}
            region={region}
            ceiling={podCeiling}
            maxReplicasPerAppPerRegion={choices?.maxReplicasPerAppPerRegion}
            maxRunnersPerPodText={maxRunnersPerPodText}
            maxRunnersPerPodError={errors.maxRunnersPerPod}
            maxRunnersPerPodInputName="maxRunnersPerPod"
            disabled={pending}
            onMaxRunnersPerPodChange={(next) => {
              setDirty(true);
              setMaxRunnersPerPodText(next);
              validateField("maxRunnersPerPod", next);
            }}
            onMaxRunnersPerPodBlur={(next) =>
              validateField("maxRunnersPerPod", next)
            }
          />

          <details className="advanced-settings">
            <summary>
              Extra services &amp; persistent volumes (optional —{" "}
              {extraContainers.length === 0 && volumes.length === 0
                ? "runner only by default"
                : `${extraContainers.length} extra ${extraContainers.length === 1 ? "service" : "services"}, ${volumes.length} ${volumes.length === 1 ? "volume" : "volumes"}`}
              )
            </summary>
            <div className="advanced-stack">
              <PoolLayoutFields
                ceiling={podCeiling}
                runnerLimits={liveRunnerLimits}
                extraContainers={extraContainers}
                volumes={volumes}
                disabled={pending}
                onExtraContainersChange={(next) => {
                  setDirty(true);
                  setExtraContainers(next);
                }}
                onVolumesChange={(next) => {
                  setDirty(true);
                  setVolumes(next);
                }}
              />
            </div>
          </details>

          <details className="advanced-settings">
            <summary>
              {remoteBuilderLabels.heading} (optional —{" "}
              {remoteBuilderDraft.buildkitHost.trim() ||
              remoteBuilderDraft.dockerHost.trim()
                ? "configured"
                : "none by default"}
              )
            </summary>
            <div className="advanced-stack">
              <RemoteBuilderFields
                draft={remoteBuilderDraft}
                disabled={pending}
                errors={errors}
                idPrefix="create-pool-remote-builder"
                onChange={(next) => {
                  setDirty(true);
                  setRemoteBuilderDraft(next);
                }}
              />
            </div>
          </details>
        </fieldset>

        <fieldset className="form-group" disabled={pending}>
          <legend>4. Pool identity &amp; scaling</legend>
          <div className="form-grid">
            {field("id", {
              maxLength: 63,
              value: effectivePoolId,
              onChange: (event) => {
                setDirty(true);
                setPoolId(event.target.value);
                validateField("id", event.target.value);
              },
              onBlur: (event) => validateField("id", event.target.value),
              hint: needsQueue
                ? "Auto-filled from the queue. Lowercase letters, digits and hyphens."
                : "Lowercase letters, digits and hyphens.",
            })}
            {field("namePattern", {
              maxLength: 64,
              value: effectiveNamePattern,
              onChange: (event) => {
                setDirty(true);
                setNamePattern(event.target.value);
                validateField("namePattern", event.target.value);
              },
              onBlur: (event) =>
                validateField("namePattern", event.target.value),
              hint: needsQueue
                ? "Auto-filled from the queue. Include a number placeholder such as %02d."
                : "Include a number placeholder such as %02d.",
            })}
          </div>
          <label className="field-check">
            <input
              type="checkbox"
              checked={initialPolicy}
              onChange={(event) => {
                setDirty(true);
                setInitialPolicy(event.target.checked);
              }}
            />
            Save scaling settings with the pool
          </label>
          {initialPolicy ? (
            <>
              <p className="muted">
                {scalingMode === "queue"
                  ? queueScalingHint(routingBackend)
                  : "Runner counts can't be above maximum runners. New pools start on; starting runners needs changes to Bunny turned on."}
              </p>
              <div className="form-grid">
                {field("mode", {
                  value: scalingMode,
                  onChange: (event) => changeScalingMode(event.target.value),
                  choices: scalingModes,
                })}
                {scalingMode === "fixed" ? (
                  field("fixedCount", {
                    type: "number",
                    min: 1,
                    max: maxRunners ?? undefined,
                    step: 1,
                    value: fixedCount,
                    onChange: (event) => {
                      setDirty(true);
                      setFixedCount(event.target.value);
                      validateField("fixedCount", event.target.value);
                    },
                    onBlur: (event) =>
                      validateField("fixedCount", event.target.value),
                  })
                ) : (
                  <>
                    {scalingMode === "activity" &&
                      field("idleMin", {
                        type: "number",
                        min: 1,
                        max: maxRunners ?? undefined,
                        step: 1,
                        value: idleMin,
                        onChange: (event) => {
                          const nextIdle = event.target.value;
                          setDirty(true);
                          setIdleMin(nextIdle);
                          validateField("idleMin", nextIdle);
                          setFieldError(
                            "busyTarget",
                            validatePoolCreateField("busyTarget", busyTarget, {
                              ceiling: podCeiling,
                              maxRunners,
                              idleMin: nextIdle,
                            }),
                          );
                        },
                        onBlur: (event) =>
                          validateField("idleMin", event.target.value),
                      })}
                    {field("busyTarget", {
                      type: "number",
                      min: 1,
                      max: maxRunners ?? undefined,
                      step: 1,
                      value: busyTarget,
                      onChange: (event) => {
                        setDirty(true);
                        setBusyTarget(event.target.value);
                        validateField("busyTarget", event.target.value);
                      },
                      onBlur: (event) =>
                        validateField("busyTarget", event.target.value),
                    })}
                    {field("poolIdleMinutes", {
                      type: "number",
                      min: 1,
                      step: 1,
                      value: poolIdleMinutes,
                      onChange: (event) => {
                        setDirty(true);
                        setPoolIdleMinutes(event.target.value);
                        validateField("poolIdleMinutes", event.target.value);
                      },
                      onBlur: (event) =>
                        validateField("poolIdleMinutes", event.target.value),
                    })}
                  </>
                )}
              </div>
            </>
          ) : (
            <p className="muted">
              No runners start until scaling settings are saved in the pool’s
              settings.
            </p>
          )}
        </fieldset>

        <section className="pool-create-summary" aria-label="Pool summary">
          <div className="pool-create-summary-head">
            <h3>Summary before create</h3>
            <span className={`badge ${summary.ready ? "good" : "attention"}`}>
              {summary.ready
                ? "Ready to create"
                : `Missing ${summary.missing.length}`}
            </span>
          </div>
          <dl className="pool-summary-grid">
            <div>
              <dt>Pool</dt>
              <dd>{summary.poolText}</dd>
            </div>
            <div>
              <dt>{needsQueue ? "Queue" : "Route"}</dt>
              <dd>{summary.queueText}</dd>
            </div>
            <div>
              <dt>Image</dt>
              <dd>{summary.imageText}</dd>
            </div>
            <div>
              <dt>Image variant</dt>
              <dd>{summary.variantText}</dd>
            </div>
            <div>
              <dt>Exact image version</dt>
              <dd>{summary.digestText}</dd>
            </div>
            <div>
              <dt>Region</dt>
              <dd>{summary.regionText}</dd>
            </div>
            <div>
              <dt>Runner size</dt>
              <dd>{summary.sizeText}</dd>
            </div>
            <div>
              <dt>Maximum runners</dt>
              <dd>{summary.capacityText}</dd>
            </div>
            <div>
              <dt>Scaling</dt>
              <dd>{summary.scalingText}</dd>
            </div>
          </dl>
          {!summary.ready && (
            <p className="muted field-hint">
              Still needed: {summary.missing.join(", ")}.
            </p>
          )}
        </section>

        <div className="form-footer dialog-footer">
          <ActionButton
            icon="plus"
            type="submit"
            variant="default"
            disabled={pending}
          >
            Create pool
          </ActionButton>
          <p
            className="notice"
            role="status"
            data-tone={pending ? "loading" : "error"}
          >
            {status}
          </p>
        </div>
      </form>
    </>
  );
}

export function openPoolCreation(
  dialog: HTMLDialogElement,
  session: EditorSession,
  refresh: (createdId?: string) => void,
  onDismiss: () => void,
  options?: OpenDialogOptions,
) {
  dialog.removeAttribute("closedby");
  return openDialog(
    dialog,
    heading,
    (active, dismiss) => (
      <CreatePool
        dialog={dialog}
        session={session}
        refresh={refresh}
        active={active}
        dismiss={dismiss}
      />
    ),
    onDismiss,
    options,
  );
}
