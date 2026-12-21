import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ComponentProps,
  type FocusEvent,
  type FormEvent,
  type KeyboardEvent,
  useCallback,
} from "react";
import { resourceFieldLabels } from "./dashboard-labels.ts";
import {
  Alert,
  ActionButton,
  Button,
  Checkbox,
  ChoiceCard,
  FormField,
  FormSection,
  InfoTip,
  Input,
  Label,
  NativeSelect,
  PageHeader,
  PageShell,
  TechnicalDetails,
} from "./ui/index.ts";
import { bunnyDefaultRateCard } from "../../packages/control/budget/bunny-rates.ts";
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
import {
  isInstallationAdmin,
  poolCapabilities,
  send,
  type EditorSession,
} from "./settings.ts";
import {
  PoolTokenWarnings,
  preflightWarningDetails,
  type PoolTokenWarningDetail,
} from "./pool-token-warnings.tsx";
import { Icon } from "./icons.tsx";
import {
  bytesPerMiB,
  defaultMaxReplicasPerAppPerRegion,
  defaultPodResourceCeiling,
  minimumPodResourceCeiling,
  planRunnerPacking,
  podPackingLimitsFromCeiling,
  validatePodLayout,
  type PodResourceCeiling,
  type PoolExtraContainer,
  type PoolVolume,
  type RunnerResourceLimits,
} from "../../packages/control/store/runner-resources.ts";
import type { RoutingBackendId } from "../../packages/control/store/contracts.ts";
import { PoolRouting } from "./pool-routing.tsx";
import { layoutInputName, PoolLayoutFields } from "./pool-layout-fields.tsx";
import {
  parseMaxRunnersPerPodText,
  RunnerPackingPreview,
} from "./runner-packing-preview.tsx";
import {
  buildRemoteBuilderPayload,
  emptyRemoteBuilderDraft,
  RemoteBuilderFields,
  validateRemoteBuilderDraft,
  type RemoteBuilderDraft,
} from "./remote-builder-fields.tsx";
import {
  defaultMemoryMiBForCpu,
  firstAvailablePreset,
  parseCpuCores,
  runnerSizePresets,
} from "./runner-presets.ts";
import {
  runnerSizeCatalog,
  subscribeRunnerSizeCatalog,
} from "./runner-size-catalog.ts";
import { useRunnerSizeCatalog } from "./runner-size-settings.ts";
import { groupBunnyRegions, parseAdditionalRegions } from "./bunny-regions.ts";
import { AdditionalRegions, RegionOptions } from "./pool-regions.tsx";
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
  tagLookupLimit,
  validatePoolCreateField,
  type RunnerSizeChoice,
} from "./pool-create-model.ts";
import {
  formatCores,
  formatDollarsPrecise,
  formatMemoryMiB,
} from "./format.ts";

const fieldLabels = {
  id: "Pool name",
  namePattern: "Runner name template",
  region: "Primary region",
  additionalRegions: "List of additional region codes",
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
  runnerSize: "Runner size",
  poolLimitCpu: resourceFieldLabels.cpuLimitCores,
  poolLimitMemory: resourceFieldLabels.memoryLimitMb,
  maxRunnersPerPod: "Max runners per group",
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
function estimatedHourlyCost(cpuMillis: number, memoryMiB: number) {
  const microdollars =
    (cpuMillis * bunnyDefaultRateCard.cpuCoreHour) / 1000 +
    Math.ceil(memoryMiB / 64) * bunnyDefaultRateCard.ramBlockHour;
  // A rate estimate: tenths of a cent keep neighbouring sizes apart.
  return `≈ ${formatDollarsPrecise(Math.round(microdollars / 1_000) / 1_000)} per hour`;
}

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
  const control = {
    id,
    name,
    value,
    onChange,
    onBlur,
    "aria-invalid": error ? true : undefined,
    "aria-describedby":
      [error && `${id}-error`, hint && `${id}-help`]
        .filter(Boolean)
        .join(" ") || undefined,
  };
  return (
    <FormField label={fieldLabels[name]} htmlFor={id} help={hint} error={error}>
      {choices ? (
        <NativeSelect {...control} required>
          <option value="">Choose {fieldLabels[name].toLowerCase()}</option>
          {choices.map(({ value, label }) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </NativeSelect>
      ) : (
        <Input {...control} required autoComplete="off" {...input} />
      )}
    </FormField>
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
    <FormField label={label} htmlFor={id} error={error}>
      <div
        className="relative flex items-stretch gap-1"
        ref={containerRef}
        onBlur={handleBlur}
      >
        <Input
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
          aria-invalid={error ? true : undefined}
          aria-describedby={
            [error && `${id}-error`, hint && `${id}-hint`]
              .filter(Boolean)
              .join(" ") || undefined
          }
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
        <Button
          size="icon"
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
        </Button>
        {open && !disabled && (
          <ul
            className="absolute inset-x-0 top-full z-10 m-0 max-h-52 list-none overflow-y-auto rounded-[var(--radius)] border border-[var(--field-border)] bg-[var(--paper)] p-1"
            id={listboxId}
            role="listbox"
            aria-label={label}
          >
            {loading && (
              <li className="p-2 text-[var(--muted)]" role="presentation">
                {loadingPlaceholder}
              </li>
            )}
            {!loading && filtered.length === 0 && (
              <li className="p-2 text-[var(--muted)]" role="presentation">
                {emptyMessage}
              </li>
            )}
            {!loading &&
              filtered.map((option, index) => (
                <li
                  key={option}
                  id={`${id}-option-${index}`}
                  role="option"
                  className="cursor-pointer rounded-sm p-2 wrap-anywhere aria-selected:text-[var(--accent)] data-[active=true]:bg-[var(--surface)]"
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
      {hint && (
        <Alert
          tone={onRetry ? "attention" : "info"}
          actions={
            onRetry && (
              <ActionButton
                icon="retry"
                variant="outline"
                onClick={() => {
                  containerRef.current?.querySelector("input")?.focus();
                  onRetry();
                }}
              >
                Retry
              </ActionButton>
            )
          }
        >
          <span id={`${id}-hint`}>{hint}</span>
        </Alert>
      )}
    </FormField>
  );
}

// Only these status and error pairs establish that the manager did not mint.
const generationRefusals = new Map<string, number>([
  ["invalid-body", 400],
  ["invalid-field", 400],
  ["invalid-remote-builder", 400],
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
  session,
  onCreated,
  initialChoices,
}: {
  session: EditorSession;
  onCreated: (createdId: string, warnings: PoolTokenWarningDetail[]) => void;
  initialChoices?: SetupOptions | null;
}) {
  const mounted = useRef(true);
  const active = useCallback(() => mounted.current, []);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [advanced, setAdvanced] = useState(false);
  const [pending, setPending] = useState(false);
  const [dirty, setDirty] = useState(false);
  const markDirty = () => setDirty(true);
  const saving = useRef(false);
  const [status, setStatus] = useState("");
  const [saved, setSaved] = useState<{
    id: string;
    visible: boolean;
    warnings: PoolTokenWarningDetail[];
  }>();
  // Keyed by input name: the create fields and the runner limit inputs.
  const [errors, setErrors] = useState<Partial<Record<string, string>>>({});
  const [rejectedLayout, setRejectedLayout] = useState<{
    name: string;
    message: string;
  }>();
  const [focusField, setFocusField] = useState<string>();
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
  const [regionList, setRegionList] = useState("");
  const additional = parseAdditionalRegions(region, regionList);
  const [registryId, setRegistryId] = useState(
    () =>
      initialChoices?.releaseRegistryId ??
      (initialChoices?.registries?.length === 1
        ? initialChoices.registries[0]!.id
        : ""),
  );
  const [manualRegistry, setManualRegistry] = useState(false);
  const [pickerUpfront, setPickerUpfront] = useState<boolean>();
  const [repository, setRepository] = useState("");
  const [repoSearchQuery, setRepoSearchQuery] = useState("");
  const [manualImage, setManualImage] = useState(false);
  const [manualImageParts, setManualImageParts] = useState({
    namespace: "",
    name: "",
  });
  const [tag, setTag] = useState("");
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
  const [pin, setPin] = useState<ImagePin>();
  const sizeSettings = useRunnerSizeCatalog();
  const [runnerSize, setRunnerSize] = useState<RunnerSizeChoice>(() =>
    defaultRunnerSizeForCeiling(initialPodCeiling, sizeSettings),
  );
  const runnerSizeTouched = useRef(false);
  const [customCpu, setCustomCpu] = useState(() =>
    defaultRunnerSizeForCeiling(initialPodCeiling, sizeSettings) === "custom"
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
  const effectiveNamePattern =
    namePattern ?? queueDefaults(effectivePoolId).namePattern;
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
  const presets = runnerSizePresets(
    podCeiling,
    { cpuMillis: reservedCpuMillis, memoryMiB: reservedMemoryMiB },
    sizeSettings,
  );
  const activePreset =
    runnerSize === "custom"
      ? null
      : (presets.find((preset) => preset.id === runnerSize) ??
        presetForSize(runnerSize, podCeiling, sizeSettings));
  const parsedCustomCpu =
    runnerSize === "custom" ? parseCpuCores(customCpu) : null;
  const customMemoryDefault =
    parsedCustomCpu !== null
      ? defaultMemoryMiBForCpu(parsedCustomCpu, podCeiling)
      : null;
  const resolvedLimits = resolveCreateResourceLimits(
    { size: runnerSize, customCpu, customMemory },
    podCeiling,
    sizeSettings,
  );
  const liveRunnerLimits =
    "value" in resolvedLimits ? resolvedLimits.value : {};
  // Settings can hide the default size or add one after the form opens.
  useEffect(
    () =>
      subscribeRunnerSizeCatalog(() => {
        if (runnerSizeTouched.current) return;
        const nextDefault = defaultRunnerSizeForCeiling(
          podCeiling,
          runnerSizeCatalog(),
        );
        setRunnerSize(nextDefault);
        if (nextDefault === "custom") {
          setCustomCpu(String(podCeiling.cpuMillis / 1_000));
          setCustomMemory("");
        }
      }),
    [podCeiling],
  );
  // Load provider choices once per mounted form.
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
          const nextDefault = defaultRunnerSizeForCeiling(
            options.podCeiling,
            runnerSizeCatalog(),
          );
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
              runnerSizeCatalog(),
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
      setAdvanced(true);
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
            setAdvanced(true);
            return;
          }
          setErrors((prior) =>
            prior.digest ? { ...prior, digest: undefined } : prior,
          );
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
          setAdvanced(true);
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
    if (target instanceof HTMLElement) target.focus();
    setFocusField(undefined);
  }, [focusField, pending]);

  function setFieldError(name: string, error: string | undefined) {
    setErrors((previous) =>
      previous[name] === error ? previous : { ...previous, [name]: error },
    );
  }

  function validateField(name: string, value: string) {
    const error = validatePoolCreateField(name, value, {
      ceiling: podCeiling,
      maxRunners,
    });
    setFieldError(name, error);
    return error;
  }

  function clearQueueErrors() {
    for (const name of ["clusterId", "queueId", "queueKey", "agentToken"])
      if (errors[name]) setFieldError(name, undefined);
  }

  function changeQueue(next: typeof queue) {
    clearQueueErrors();
    setQueue(next);
  }

  function showFieldError(fieldName: string, error: string) {
    const name =
      discoverQueue && fieldName === "queueKey" ? "queueId" : fieldName;
    if (!Object.hasOwn(fieldLabels, name)) return;
    const input = formRef.current?.elements.namedItem(name);
    setErrors({ [name]: error });
    if (
      input instanceof HTMLElement &&
      input.closest('[data-slot="technical-details-content"]')
    )
      setAdvanced(true);
    setStatus("");
    setFocusField(name);
  }

  function changeRegistry(nextRegistry: string) {
    if (nextRegistry === registryId) return;
    retainPickerPlacement();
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
    if (value === repository) return;
    markDirty();
    setRepository(value);
    setTag("");
    setTagChoices([]);
    setPin(undefined);
    setFieldError("repository", undefined);
  }

  function changeTag(value: string) {
    if (value === tag) return;
    markDirty();
    setTag(value);
    setPin(undefined);
    setFieldError("tag", undefined);
  }

  function changeManualImageParts(parts: BunnyImageRepository) {
    setManualImageParts(parts);
    setPin(undefined);
  }

  function changeImageEntryMode(manual: boolean) {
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
    runnerSizeTouched.current = true;
    if (nextSize === "custom" && !customCpu && !customMemory) {
      const seed =
        (activePreset?.available ? activePreset : null) ??
        firstAvailablePreset(podCeiling, undefined, sizeSettings);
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

  function revealAdvancedError(fieldName: string, rejection?: string) {
    setAdvanced(true);
    setStatus("");
    const name = layoutInputName(fieldName);
    if (name && formRef.current?.elements.namedItem(name)) {
      setFocusField(name);
      if (rejection) setRejectedLayout({ name, message: rejection });
    } else if (
      fieldName === "remoteBuilder.buildkitHost" ||
      fieldName === "remoteBuilder.dockerHost"
    ) {
      setFocusField(
        fieldName === "remoteBuilder.buildkitHost"
          ? "remoteBuilderBuildkitHost"
          : "remoteBuilderDockerHost",
      );
      if (rejection) setErrors({ [fieldName]: rejection });
    } else if (rejection) setStatus(rejection);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving.current) return;
    let githubRouting;
    if (editRouting) {
      const values = new FormData(event.currentTarget);
      const fields = routeValues(values, routingBackend);
      if (!values.has("githubRevision") || !fields) {
        setAdvanced(true);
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
      if (digestLookup === "loading") {
        setStatus("");
        if (!imageRequired) setAdvanced(true);
      } else
        showFieldError(
          "digest",
          "Enter a Linux AMD64 digest or retry the lookup.",
        );
      return;
    }
    const regionError = validateField("region", trimmedRegion);
    if (regionError) {
      showFieldError("region", regionError);
      return;
    }
    if (additional.error) {
      setFocusField("additionalRegions");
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

    if ("error" in resolvedLimits) {
      showFieldError(resolvedLimits.field, resolvedLimits.error);
      return;
    }
    const limits: RunnerResourceLimits = resolvedLimits.value;
    const parsedGroupCap = parseMaxRunnersPerPodText(
      routingBackend === "buildkite" ? maxRunnersPerPodText : "",
    );
    if (parsedGroupCap.error) {
      showFieldError("maxRunnersPerPod", parsedGroupCap.error);
      return;
    }
    const layoutIssues = validatePodLayout(
      { runnerLimits: limits, extraContainers, volumes },
      podCeiling,
    );
    if (layoutIssues.length > 0) {
      revealAdvancedError(layoutIssues[0]!.field);
      return;
    }
    const remoteBuilderIssues = validateRemoteBuilderDraft(remoteBuilderDraft);
    if (remoteBuilderIssues.length > 0) {
      revealAdvancedError(remoteBuilderIssues[0]!.field);
      return;
    }
    const remoteBuilder = buildRemoteBuilderPayload(remoteBuilderDraft);
    const packingCheck = planRunnerPacking({
      routingBackend,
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

    saving.current = true;
    setPending(true);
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
          additionalRegions: additional.regions,
          registryId: trimmedRegistry,
          image: { ...imageRepository, tag: trimmedTag, digest: pinnedDigest },
          adminCeiling: maxRunners,
          limits,
          maxRunnersPerPod: parsedGroupCap.value,
          extraContainers,
          volumes,
          remoteBuilder,
        }),
      );
      if (!active()) return;
      if (response.status === 201) {
        const result = (await response.json().catch(() => null)) as {
          agentTokenPreflight?: AgentTokenPreflight;
        } | null;
        if (!active()) return;
        setDirty(false);
        setPending(false);
        const warnings = preflightWarningDetails(result?.agentTokenPreflight);
        const grants = poolCapabilities(session, trimmedId);
        const visible = grants.includes("view-status");
        if (!visible || (warnings.length && !grants.includes("view-policy")))
          setSaved({ id: trimmedId, visible, warnings });
        else onCreated(trimmedId, warnings);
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
      if (problem?.field === "runnerResources.maxRunnersPerPod") {
        showFieldError(
          "maxRunnersPerPod",
          problem.message ?? "Check the maximum runners per group.",
        );
        return;
      }
      if (
        problem?.field &&
        /^(?:extraContainers|volumes|remoteBuilder|githubRouting)\b/.test(
          problem.field,
        )
      ) {
        revealAdvancedError(
          problem.field,
          problem.message ?? "Check the advanced settings for this pool.",
        );
        return;
      }
      if (problem?.message) {
        if (problem.field && Object.hasOwn(fieldLabels, problem.field)) {
          showFieldError(problem.field, problem.message);
          return;
        }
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
        showFieldError(
          "queueKey",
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

  const repoOptionStrings = repositoryChoices.map(
    ({ namespace, name }) => namespace + "/" + name,
  );
  const repoHint =
    repoLookup === "error"
      ? "Couldn’t list repositories. Retry or use Advanced."
      : repoLookup === "ready" && !repoOptionStrings.length
        ? "No repositories found. Enter the image in Advanced."
        : undefined;
  const tagHint =
    tagLookup === "error"
      ? "Couldn’t list tags. Retry or use Advanced."
      : tagLookup === "ready" && !tagChoices.length
        ? "No tags found. Enter the image in Advanced."
        : undefined;
  // Discovery can change the initial placement. Once the operator enters the
  // picker, keep it mounted there through loading, retries and new results.
  const imageRequired =
    !manualRegistry &&
    !manualImage &&
    (pickerUpfront ??
      (!registryId ||
        publicRegistry ||
        repoLookup === "error" ||
        tagLookup === "error" ||
        (repoLookup === "ready" && repoOptionStrings.length !== 1) ||
        (tagLookup === "ready" && tagChoices.length !== 1) ||
        digestLookup === "error" ||
        digestLookup === "too-long"));
  function retainPickerPlacement() {
    if (!manualRegistry && !manualImage) setPickerUpfront(imageRequired);
  }
  const imageFields = (
    <>
      <div
        className="grid gap-3 lg:grid-cols-3"
        onFocusCapture={retainPickerPlacement}
      >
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
              onQueryChange={publicRegistry ? setRepoSearchQuery : undefined}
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
              onBlur: (event) => validateField("namespace", event.target.value),
            })}
            {field("imageName", {
              maxLength: 128,
              value: manualImageParts.name,
              onChange: (event) =>
                changeManualImageParts({
                  ...manualImageParts,
                  name: event.target.value,
                }),
              onBlur: (event) => validateField("imageName", event.target.value),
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

      {digestLookup === "loading" && (
        <Alert>Wait for the Linux AMD64 image lookup to finish.</Alert>
      )}
      {digestLookup === "ready" && digestPattern.test(pinnedDigest) && (
        <Alert tone="good">Linux AMD64 image pinned.</Alert>
      )}
      {digestLookup === "error" && !hasManualPin && (
        <Alert
          tone="attention"
          actions={
            <ActionButton
              icon="retry"
              variant="outline"
              onClick={() => {
                const target = formRef.current?.elements.namedItem("tag");
                if (target instanceof HTMLElement) target.focus();
                setDigestRetry((n) => n + 1);
              }}
            >
              Retry
            </ActionButton>
          }
        >
          Image lookup failed. Retry or enter the digest in Advanced.
        </Alert>
      )}
      {digestLookup === "too-long" && !hasManualPin && (
        <Alert tone="attention">
          Tag too long for lookup. Enter the digest in Advanced.
        </Alert>
      )}
    </>
  );
  const header = <PageHeader as="h2" title="New pool" />;
  if (saved)
    return (
      <PageShell header={header}>
        <FormSection
          title="Pool created"
          footer={
            <ActionButton
              icon="settings"
              onClick={() => onCreated(saved.id, saved.warnings)}
            >
              {saved.visible ? "View pool" : "View pools"}
            </ActionButton>
          }
        >
          <Alert>
            Ask a pool administrator to save scaling settings before runners
            start.
          </Alert>
          <PoolTokenWarnings warningDetails={saved.warnings} />
        </FormSection>
      </PageShell>
    );
  return (
    <PageShell header={header}>
      <form
        className="grid min-w-0 gap-4"
        ref={formRef}
        data-dirty={dirty || undefined}
        data-busy={pending || undefined}
        onChange={markDirty}
        onSubmit={(event) => void submit(event)}
        onInvalid={({ target }) => {
          if (
            target instanceof HTMLInputElement ||
            target instanceof HTMLSelectElement ||
            target instanceof HTMLTextAreaElement
          ) {
            if (target.closest('[data-slot="technical-details-content"]'))
              setAdvanced(true);
            setFieldError(target.name, target.validationMessage);
          }
        }}
        onInput={({ target }) => {
          markDirty();
          if (
            (target instanceof HTMLInputElement ||
              target instanceof HTMLSelectElement) &&
            errors[target.name]
          )
            setFieldError(target.name, target.validationMessage || undefined);
        }}
      >
        <fieldset
          disabled={pending}
          className="m-0 grid min-w-0 gap-4 border-0 p-0"
        >
          <FormSection title="Name and region">
            <div className="grid gap-3 sm:grid-cols-2">
              {field("id", {
                maxLength: 63,
                value: effectivePoolId,
                onChange: (event) => {
                  setPoolId(event.target.value);
                  validateField("id", event.target.value);
                },
                onBlur: (event) => validateField("id", event.target.value),
                hint: "Use lowercase letters, digits and hyphens.",
              })}
              {discoverRegion ? (
                <FormField
                  label={fieldLabels.region}
                  htmlFor="create-pool-region"
                  error={errors.region}
                >
                  <NativeSelect
                    id="create-pool-region"
                    name="region"
                    required
                    value={region}
                    aria-invalid={!!errors.region}
                    aria-describedby={
                      errors.region ? "create-pool-region-error" : undefined
                    }
                    onChange={(event) => {
                      setRegion(event.target.value);
                      validateField("region", event.target.value);
                    }}
                  >
                    <option value="">Choose a region</option>
                    <RegionOptions groups={regionGroups} />
                  </NativeSelect>
                </FormField>
              ) : (
                field("region", {
                  maxLength: 32,
                  value: region,
                  onChange: (event) => setRegion(event.target.value),
                  onBlur: (event) =>
                    validateField("region", event.target.value),
                  hint: "Enter a Bunny region code such as LA or DE.",
                })
              )}
            </div>
            <AdditionalRegions
              primary={region}
              groups={regionGroups}
              value={regionList}
              regions={additional.regions}
              error={additional.error ?? errors.additionalRegions}
              onChange={(value) => {
                markDirty();
                setRegionList(value);
                setFieldError("additionalRegions", undefined);
              }}
            />
            {choices === null && (
              <Alert tone="attention">
                Setup lookup failed. Enter provider details manually.
              </Alert>
            )}
          </FormSection>
          <FormSection
            title="Runner size"
            help="Hourly estimates use Bunny standard CPU and memory rates at the selected limits, excluding network, storage and extra services."
          >
            <fieldset
              className="m-0 grid min-w-0 gap-2 border-0 p-0 sm:grid-cols-2 lg:grid-cols-3"
              aria-label="Runner size"
            >
              {presets.map((preset) => (
                <div key={preset.id} className="relative grid min-w-0">
                  <ChoiceCard
                    name="runnerSize"
                    value={preset.id}
                    checked={runnerSize === preset.id}
                    disabled={!preset.available}
                    onChange={() => changeRunnerSize(preset.id)}
                    label={preset.name}
                    title={preset.githubLabel}
                  >
                    <span>
                      {formatCores(preset.cpuMillis / 1000)} ·{" "}
                      {formatMemoryMiB(preset.memoryMiB)}
                    </span>
                    <span>
                      {estimatedHourlyCost(preset.cpuMillis, preset.memoryMiB)}
                    </span>
                    {preset.unavailableReason && (
                      <span>{preset.unavailableReason}</span>
                    )}
                  </ChoiceCard>
                  {preset.available && preset.tooltip && (
                    <span className="absolute top-3 right-3">
                      <InfoTip text={preset.tooltip} />
                    </span>
                  )}
                </div>
              ))}
              <ChoiceCard
                name="runnerSize"
                value="custom"
                checked={runnerSize === "custom"}
                label="Custom"
                onChange={() => changeRunnerSize("custom")}
              >
                {runnerSize === "custom" && "value" in resolvedLimits && (
                  <>
                    <span>
                      {formatCores(resolvedLimits.value.cpuMillis / 1000)} ·{" "}
                      {formatMemoryMiB(resolvedLimits.value.memoryMiB)}
                    </span>
                    <span>
                      {estimatedHourlyCost(
                        resolvedLimits.value.cpuMillis,
                        resolvedLimits.value.memoryMiB,
                      )}
                    </span>
                  </>
                )}
              </ChoiceCard>
            </fieldset>
            {errors.runnerSize && (
              <Alert tone="critical">{errors.runnerSize}</Alert>
            )}
            {runnerSize === "custom" && (
              <div className="grid gap-3 sm:grid-cols-2">
                {field("poolLimitCpu", {
                  type: "number",
                  min: 0.001,
                  max: podCeiling.cpuMillis / 1_000,
                  step: 0.001,
                  value: customCpu,
                  onChange: (event) => {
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
              </div>
            )}

            {imageRequired && imageFields}
          </FormSection>
          <FormSection title="Job routing">
            <PoolRouting
              value={routingBackend}
              disabled={choices?.buildkiteConfigured === false}
              onChange={(next) => {
                clearQueueErrors();
                setRoutingBackend(next);
                setStatus("");
                if (next === "github") setAgentToken("");
              }}
            />
            {needsQueue && (
              <>
                <div className="grid gap-3 sm:grid-cols-2">
                  {discoverQueue ? (
                    <>
                      <FormField
                        label="Cluster"
                        htmlFor="create-pool-clusterId"
                        error={errors.clusterId}
                      >
                        <NativeSelect
                          value={queue.clusterId}
                          id="create-pool-clusterId"
                          name="clusterId"
                          aria-invalid={!!errors.clusterId}
                          aria-describedby={
                            errors.clusterId
                              ? "create-pool-clusterId-error"
                              : undefined
                          }
                          required
                          onChange={(event) => {
                            setQueues(undefined);
                            changeQueue({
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
                        </NativeSelect>
                      </FormField>
                      <FormField
                        label="Queue"
                        htmlFor="create-pool-queueId"
                        error={errors.queueId}
                      >
                        <NativeSelect
                          value={queue.queueId}
                          id="create-pool-queueId"
                          name="queueId"
                          aria-invalid={!!errors.queueId}
                          aria-describedby={
                            errors.queueId
                              ? "create-pool-queueId-error"
                              : undefined
                          }
                          required
                          disabled={!queues?.length}
                          onChange={(event) => {
                            const selected = queues?.find(
                              ({ id }) => id === event.target.value,
                            );
                            changeQueue({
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
                        </NativeSelect>
                      </FormField>
                    </>
                  ) : (
                    <>
                      {field("clusterId", {
                        maxLength: 36,
                        value: queue.clusterId,
                        onChange: (event) => {
                          setManualQueue(true);
                          changeQueue({
                            ...queue,
                            clusterId: event.target.value,
                          });
                        },
                      })}
                      {field("queueId", {
                        maxLength: 36,
                        value: queue.queueId,
                        onChange: (event) => {
                          setManualQueue(true);
                          changeQueue({
                            ...queue,
                            queueId: event.target.value,
                          });
                        },
                      })}
                      {field("queueKey", {
                        maxLength: 100,
                        value: queue.queueKey,
                        onChange: (event) => {
                          setManualQueue(true);
                          changeQueue({
                            ...queue,
                            queueKey: event.target.value,
                          });
                        },
                      })}
                    </>
                  )}
                </div>
                {discoverQueue &&
                  queue.clusterId &&
                  (queues === null || queues?.length === 0) && (
                    <Alert tone="attention">
                      No queues found. Check access or enter details in
                      Advanced.
                    </Alert>
                  )}
                {choices === undefined && (
                  <Alert>Loading provider options…</Alert>
                )}
                {!generateToken &&
                  field("agentToken", {
                    type: "password",
                    autoComplete: "new-password",
                    maxLength: 512,
                    value: agentToken,
                    onChange: (event) => {
                      clearQueueErrors();
                      setAgentToken(event.target.value);
                    },
                    hint: "Restrict this token to the selected queue and, if MagicKites can’t verify its Buildkite organization, cluster or queue, confirm the first runner connects before scaling up.",
                  })}
              </>
            )}
          </FormSection>
          <TechnicalDetails
            label="Advanced"
            open={advanced}
            onOpenChange={setAdvanced}
            keepMounted
          >
            <div className="grid gap-4">
              <div className="grid gap-3 sm:grid-cols-2">
                {field("namePattern", {
                  maxLength: 64,
                  value: effectiveNamePattern,
                  onChange: (event) => {
                    setNamePattern(event.target.value);
                    validateField("namePattern", event.target.value);
                  },
                  hint: "Include a number placeholder such as %02d.",
                })}
                {field("adminCeiling", {
                  type: "number",
                  min: 1,
                  max: 1000,
                  step: 1,
                  value: adminCeiling,
                  onChange: (event) => {
                    setAdminCeiling(event.target.value);
                    validateField("adminCeiling", event.target.value);
                  },
                  hint: "Limit how many runners this pool can run at once.",
                })}
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                {flatRegions.length > 0 && (
                  <Label>
                    <Checkbox
                      checked={!discoverRegion}
                      onCheckedChange={(value) => {
                        markDirty();
                        setManualRegion(!!value);
                        if (
                          !value &&
                          !flatRegions.some((o) => o.value === region)
                        )
                          setRegion("");
                      }}
                    />
                    Enter region code manually
                  </Label>
                )}
                {needsQueue && !!choices?.clusters?.length && (
                  <Label>
                    <Checkbox
                      checked={manualQueue}
                      onCheckedChange={(value) => {
                        markDirty();
                        clearQueueErrors();
                        setManualQueue(!!value);
                        if (!value)
                          setQueue({
                            ...emptyQueue,
                            clusterId:
                              choices.clusters?.length === 1
                                ? choices.clusters[0]!.id
                                : "",
                          });
                      }}
                    />
                    Enter queue details manually
                  </Label>
                )}
                {needsQueue && choices?.canGenerateAgentToken && (
                  <Label>
                    <Checkbox
                      checked={generateToken}
                      disabled={generationUnconfirmed}
                      onCheckedChange={(value) => {
                        markDirty();
                        clearQueueErrors();
                        setGenerateToken(!!value);
                      }}
                    />
                    Generate a queue token
                  </Label>
                )}
                <Label>
                  <Checkbox
                    checked={manualImage}
                    onCheckedChange={(value) => {
                      markDirty();
                      changeImageEntryMode(!!value);
                    }}
                  />
                  Enter image manually
                </Label>
                <Label>
                  <Checkbox
                    checked={!discoverRegistry}
                    onCheckedChange={(value) => {
                      markDirty();
                      setManualRegistry(!!value);
                      if (
                        !value &&
                        !registries.some((o) => o.value === registryId)
                      )
                        changeRegistry("");
                    }}
                  />
                  Enter registry ID manually
                </Label>
              </div>
              {!imageRequired && imageFields}
              {field("digest", {
                maxLength: 71,
                pattern: "sha256:[0-9a-f]{64}",
                required: false,
                value: currentPin?.source === "manual" ? currentPin.digest : "",
                onChange: (event) => {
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
                hint: "Override the image lookup with a Linux AMD64 digest from your registry.",
              })}
              {currentPin?.source === "bunny" && (
                <Alert>
                  <code className="wrap-anywhere">{pinnedDigest}</code>
                </Alert>
              )}
              {editRouting && <NewPoolRoute routingBackend={routingBackend} />}
              <RunnerPackingPreview
                routingBackend={routingBackend}
                runnerCount={maxRunners}
                runnerLimits={liveRunnerLimits}
                extraContainers={extraContainers}
                region={region}
                additionalRegions={additional.regions}
                ceiling={podCeiling}
                maxReplicasPerAppPerRegion={choices?.maxReplicasPerAppPerRegion}
                maxRunnersPerPodText={maxRunnersPerPodText}
                maxRunnersPerPodError={errors.maxRunnersPerPod}
                maxRunnersPerPodInputName="maxRunnersPerPod"
                disabled={pending}
                onMaxRunnersPerPodChange={(next) => {
                  setMaxRunnersPerPodText(next);
                  validateField("maxRunnersPerPod", next);
                }}
                onMaxRunnersPerPodBlur={(next) =>
                  validateField("maxRunnersPerPod", next)
                }
              />
              <PoolLayoutFields
                ceiling={podCeiling}
                runnerLimits={liveRunnerLimits}
                extraContainers={extraContainers}
                volumes={volumes}
                disabled={pending}
                rejected={rejectedLayout}
                onExtraContainersChange={(next) => {
                  markDirty();
                  setRejectedLayout(undefined);
                  setExtraContainers(next);
                }}
                onVolumesChange={(next) => {
                  markDirty();
                  setRejectedLayout(undefined);
                  setVolumes(next);
                }}
              />
              <RemoteBuilderFields
                draft={remoteBuilderDraft}
                disabled={pending}
                errors={errors}
                idPrefix="create-pool-remote-builder"
                onChange={(next) => {
                  markDirty();
                  setFieldError("remoteBuilder.buildkitHost", undefined);
                  setFieldError("remoteBuilder.dockerHost", undefined);
                  setRemoteBuilderDraft(next);
                }}
              />
            </div>
          </TechnicalDetails>
          {status && (
            <Alert tone={pending ? "info" : "critical"}>{status}</Alert>
          )}
          <div className="flex justify-end gap-2">
            {pending ? (
              <Button disabled>Cancel</Button>
            ) : (
              <Button asChild>
                <a href="#/pools">Cancel</a>
              </Button>
            )}
            <ActionButton icon="plus" type="submit" disabled={pending}>
              Create pool
            </ActionButton>
          </div>
        </fieldset>
      </form>
    </PageShell>
  );
}
