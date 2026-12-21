import {
  fieldClasses,
  formGridClasses,
  fieldsetClasses,
  fieldErrorClasses,
  FieldHelp,
} from "./ui/form-section.tsx";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import type { AgentTokenPreflight } from "../../packages/providers/buildkite.ts";
import {
  remoteBuilderLabels,
  resourceFieldLabels,
} from "./dashboard-labels.ts";
import {
  Input,
  Alert,
  AlertTitle,
  Checkbox,
  FormField,
  PageHeader,
  PageShell,
  InfoTip,
  Button,
  Disclosure,
} from "./ui/index.ts";
import { readJson, usePoolSetup } from "./queries.ts";
import { AdditionalRegions } from "./pool-regions.tsx";
import {
  groupBunnyRegions,
  parseAdditionalRegions,
  regionCodePattern,
} from "./bunny-regions.ts";
import { send, poolCapabilities, type EditorSession } from "./settings.ts";
import {
  PoolTokenWarnings,
  preflightWarningDetails,
  type PoolTokenWarningDetail,
} from "./pool-token-warnings.tsx";
import { ActionButton } from "./ui/icon-button.tsx";
import {
  maxRunnerSlot,
  validatePoolResources,
  type PodResourceCeiling,
  type PoolExtraContainer,
  type PoolRemoteBuilder,
  type PoolRunnerResources,
  type PoolVolume,
  type RunnerResourceLimits,
  type RunnerResourceOverride,
} from "../../packages/control/store/runner-resources.ts";
import type { RoutingBackendId } from "../../packages/control/store/contracts.ts";
import {
  PoolRouting,
  queueChangeMode,
  sameQueue,
  useQueueProgress,
  type QueueTarget,
} from "./pool-routing.tsx";
import { count } from "./format.ts";
import { PoolRolloutNotice } from "./rollout-status.tsx";
import { PoolLayoutFields } from "./pool-layout-fields.tsx";
import {
  buildRemoteBuilderPayload,
  emptyRemoteBuilderDraft,
  remoteBuilderDraftFromConfig,
  RemoteBuilderFields,
  validateRemoteBuilderDraft,
  type RemoteBuilderDraft,
} from "./remote-builder-fields.tsx";
import {
  parseMaxRunnersPerPodText,
  RunnerPackingPreview,
} from "./runner-packing-preview.tsx";
import {
  readResourceLimits,
  ResourceLimitFields,
  type LimitError,
} from "./runner-resource-fields.tsx";

export interface Configuration {
  revision: number;
  /** Pool revision at the last token rotation. Absent on older managers. */
  agentTokenRevision?: number;
  namePattern: string;
  region: string;
  additionalRegions?: string[];
  routingBackend?: RoutingBackendId;
  clusterId: string | null;
  queueId: string | null;
  queueKey: string | null;
  previousQueue?: QueueTarget & { runners: number };
  runnerResources?: PoolRunnerResources;
  extraContainers?: PoolExtraContainer[];
  volumes?: PoolVolume[];
  remoteBuilder?: PoolRemoteBuilder;
}

/** Saved extra services, volumes, a remote builder or limits for one runner open the Advanced section. */
function hasAdvancedSettings(configuration: Configuration | undefined) {
  return Boolean(
    configuration &&
    (configuration.extraContainers?.length ||
      configuration.volumes?.length ||
      configuration.remoteBuilder ||
      configuration.runnerResources?.overrides.length),
  );
}

export interface RunnerSetupSnapshot {
  configuration: Configuration;
  podCeiling: PodResourceCeiling;
  maxReplicasPerAppPerRegion?: number;
  /** Live runners, and how many still run an older runner setup. */
  rollout?: { runners: number; outdated: number };
}

/** Fields shown in the Advanced section; an error on one opens it. */
const advancedField = /^(?:override|remoteBuilder|extraContainers|volumes)/;
const reviewFields = "Review the highlighted fields.";
const confirmQueueMove = "Confirm the live queue change before saving.";
const routeNotice =
  "Stop the pool and let current actions finish before changing its job routing or queue.";
const fieldLabels: Record<string, string> = {
  namePattern: "runner name template",
  region: "primary region",
  additionalRegions: "additional regions",
  clusterId: "Buildkite cluster",
  queueId: "Buildkite queue",
  queueKey: "queue name",
  agentToken: "Buildkite agent token",
  "remoteBuilder.dockerHost": "Docker builder endpoint",
  "remoteBuilder.buildkitHost": "BuildKit builder endpoint",
  "remoteBuilder.credentials": "builder credentials",
  "remoteBuilder.keepCredentialKeys": "saved builder credentials",
};

interface SavedTokenWarnings {
  revision: number;
  queue: QueueTarget;
  details: PoolTokenWarningDetail[];
}

function warningsFor(
  saved: SavedTokenWarnings | null,
  configuration?: Configuration | null,
) {
  if (!saved || !configuration) return saved;
  const revision = configuration.agentTokenRevision ?? configuration.revision;
  return revision === saved.revision && sameQueue(configuration, saved.queue)
    ? saved
    : null;
}

export function RunnerConfiguration({
  poolId,
  session,
  onSaved,
  active,
  onReload,
  fleetRevision,
  fleetQueue,
  savedWarnings = null,
  initialLoaded,
}: {
  poolId: string;
  session: EditorSession;
  onSaved: (warnings: SavedTokenWarnings | null) => void;
  fleetRevision?: number | null | undefined;
  fleetQueue?: string;
  savedWarnings?: SavedTokenWarnings | null;
  active: () => boolean;
  onReload: (warnings: SavedTokenWarnings | null) => void;
  /** Optional preloaded configuration for deterministic tests. */
  initialLoaded?: RunnerSetupSnapshot;
}) {
  const [loaded, setLoaded] = useState(initialLoaded);
  const [maxRunners, setMaxRunners] = useState<number | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(() =>
    hasAdvancedSettings(initialLoaded?.configuration),
  );
  const [poolLimits, setPoolLimits] = useState<RunnerResourceLimits>(
    () => initialLoaded?.configuration.runnerResources?.limits ?? {},
  );
  const [maxRunnersPerPodText, setMaxRunnersPerPodText] = useState(() =>
    initialLoaded?.configuration.runnerResources?.maxRunnersPerPod != null
      ? String(initialLoaded.configuration.runnerResources.maxRunnersPerPod)
      : "",
  );
  const [extraContainers, setExtraContainers] = useState<PoolExtraContainer[]>(
    () => initialLoaded?.configuration.extraContainers ?? [],
  );
  const [volumes, setVolumes] = useState<PoolVolume[]>(
    () => initialLoaded?.configuration.volumes ?? [],
  );
  const [remoteBuilderDraft, setRemoteBuilderDraft] =
    useState<RemoteBuilderDraft>(() =>
      initialLoaded?.configuration.remoteBuilder
        ? remoteBuilderDraftFromConfig(
            initialLoaded.configuration.remoteBuilder,
          )
        : emptyRemoteBuilderDraft(),
    );
  const current = loaded?.configuration;
  const [selectedRoute, setSelectedRoute] = useState<RoutingBackendId>();
  const savedRoute = current?.routingBackend ?? "buildkite";
  const routingBackend = selectedRoute ?? savedRoute;
  const [queueEdits, setQueueEdits] = useState<Partial<QueueTarget>>({});
  const [rollQueue, setRollQueue] = useState(false);
  const needsQueue = routingBackend !== "github";
  const [overrideRows, setOverrideRows] = useState<
    { key: number; initial?: RunnerResourceOverride }[]
  >(() =>
    (initialLoaded?.configuration.runnerResources?.overrides ?? []).map(
      (initial, key) => ({ key, initial }),
    ),
  );
  const nextRow = useRef(
    initialLoaded?.configuration.runnerResources?.overrides.length ?? 0,
  );
  const [status, setStatus] = useState(() =>
    initialLoaded ? "" : "Loading runner setup…",
  );
  const [pending, setPending] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [errors, setErrors] = useState<Partial<Record<string, string>>>({});
  const formRef = useRef<HTMLFormElement>(null);
  const saving = useRef(false);
  const hasEdits = useRef(false);
  const markFormDirty = () => {
    hasEdits.current = true;
    formRef.current
      ?.querySelector("input")
      ?.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const can = (capability: string) =>
    poolCapabilities(session, poolId).includes(capability);
  const path = `/v1/pools/${encodeURIComponent(poolId)}/configuration`;

  const canEditRegion = can("set-pool-region");
  const canDiscover =
    canEditRegion && session.capabilities.installation.includes("create-pool");
  const setup = usePoolSetup(canDiscover);
  const [primaryEdit, setPrimaryEdit] = useState<string>();
  const [listEdit, setListEdit] = useState<string>();
  const primary = primaryEdit ?? current?.region ?? "";
  const regionList = listEdit ?? current?.additionalRegions?.join(", ") ?? "";
  const additional = parseAdditionalRegions(primary, regionList);
  const canViewPolicy = can("view-policy");
  useEffect(() => {
    if (initialLoaded) return;
    void readJson<RunnerSetupSnapshot>(path).then(
      (data) => {
        if (!active()) return;
        setLoaded(data);
        setAdvancedOpen(hasAdvancedSettings(data.configuration));
        setPoolLimits(data.configuration.runnerResources?.limits ?? {});
        setMaxRunnersPerPodText(
          data.configuration.runnerResources?.maxRunnersPerPod !== undefined
            ? String(data.configuration.runnerResources.maxRunnersPerPod)
            : "",
        );
        setExtraContainers(
          (data.configuration.extraContainers ?? []).map((entry) => ({
            ...entry,
            ...(entry.environmentKeys?.length
              ? { keepEnvironmentKeys: [...entry.environmentKeys] }
              : {}),
          })),
        );
        setVolumes(data.configuration.volumes ?? []);
        setRemoteBuilderDraft(
          remoteBuilderDraftFromConfig(data.configuration.remoteBuilder),
        );
        setOverrideRows(
          (data.configuration.runnerResources?.overrides ?? []).map(
            (initial, key) => ({ key, initial }),
          ),
        );
        nextRow.current =
          data.configuration.runnerResources?.overrides.length ?? 0;
        setStatus("");
      },
      () => {
        if (active()) setStatus("Runner setup isn't available right now.");
      },
    );
    if (canViewPolicy) {
      void readJson<{
        settings?: {
          effectiveOperatingMaximum?: number;
          adminCeiling?: number | null;
        };
      }>(`/v1/pools/${encodeURIComponent(poolId)}/settings`).then(
        (data) => {
          if (!active()) return;
          const limit =
            data.settings?.effectiveOperatingMaximum ??
            data.settings?.adminCeiling ??
            null;
          setMaxRunners(typeof limit === "number" && limit > 0 ? limit : null);
        },
        () => {},
      );
    }
  }, [active, canViewPolicy, initialLoaded, path, poolId]);

  const progress = useQueueProgress(
    path,
    !!current && !initialLoaded,
    fleetRevision,
  );
  const latest = initialLoaded ?? progress.data ?? loaded;
  const rollout = latest?.rollout;
  const previousQueue = latest?.configuration.previousQueue;
  const outdatedDraft =
    current && current.revision !== latest?.configuration.revision;
  // Before a fresh read, the cache can still hold the pre-save snapshot.
  // A newer Fleet revision alone may just be a replacement starting.
  const retainedWarnings =
    savedWarnings &&
    fleetRevision != null &&
    fleetRevision > savedWarnings.revision &&
    fleetQueue != null &&
    fleetQueue !== savedWarnings.queue.queueKey
      ? null
      : warningsFor(savedWarnings, current ? latest?.configuration : undefined);
  // A move can begin or advance elsewhere. Refresh an untouched form,
  // but never replace a draft or submit it against a different revision.
  useEffect(() => {
    if (
      outdatedDraft &&
      !hasEdits.current &&
      !saving.current &&
      !progress.isError
    )
      onReload(retainedWarnings);
  }, [outdatedDraft, progress.isError, onReload, retainedWarnings]);
  const canEditQueue =
    !previousQueue &&
    !outdatedDraft &&
    can("change-pool-queue") &&
    can("change-agent-token");
  const draftQueue = {
    clusterId: queueEdits.clusterId ?? current?.clusterId ?? "",
    queueId: queueEdits.queueId ?? current?.queueId ?? "",
    queueKey: queueEdits.queueKey ?? current?.queueKey ?? "",
  };
  const queueMode =
    current && canEditQueue
      ? queueChangeMode(
          current,
          routingBackend,
          draftQueue,
          rollout?.runners ?? 0,
        )
      : "none";
  function resetConfirmation() {
    if (status === routeNotice || status === confirmQueueMove) setStatus("");
    setConfirmed(false);
    setRollQueue(false);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!loaded || !current || saving.current || outdatedDraft) return;
    if (!canEditQueue && routingBackend !== savedRoute) {
      setStatus("Routing can no longer be changed. Reload setup.");
      return;
    }
    setErrors({});
    const fields = new FormData(event.currentTarget);
    const value = (name: string) => String(fields.get(name) ?? "").trim();
    const name = value("namePattern");
    const region = value("region");
    const token = value("agentToken");
    const queue = {
      clusterId: value("clusterId"),
      queueId: value("queueId"),
      queueKey: value("queueKey"),
    };
    const change: Record<string, unknown> = {};
    if (can("set-runner-name-pattern") && name !== current.namePattern)
      change.namePattern = name;
    if (canEditRegion) {
      if (!regionCodePattern.test(region)) {
        setErrors({ region: "Enter a valid region code." });
        setStatus(reviewFields);
        return;
      }
      if (additional.error) {
        formRef.current
          ?.querySelector<HTMLInputElement>('[name="additionalRegions"]')
          ?.focus();
        return;
      }
      if (region !== current.region) change.region = region;
      if (
        additional.regions.join(",") !==
        (current.additionalRegions ?? []).join(",")
      )
        change.additionalRegions = additional.regions;
    }
    if (routingBackend !== savedRoute) change.routingBackend = routingBackend;
    if (needsQueue && canEditQueue && !sameQueue(current, queue)) {
      change.queue = queue;
    }
    if (can("set-runner-resources")) {
      try {
        const { podCeiling } = loaded;
        const limits = readResourceLimits(
          fields,
          "poolLimit",
          podCeiling,
          current.runnerResources?.limits,
        );
        const slots = new Set<number>();
        const savedSlots = new Map(
          current.runnerResources?.overrides.map((override) => [
            override.slot,
            override,
          ]),
        );
        const overrides = overrideRows
          .map(({ key }) => {
            const slot = Number(value(`overrideSlot${key}`));
            if (
              !Number.isInteger(slot) ||
              slot < 1 ||
              slot > maxRunnerSlot ||
              slots.has(slot)
            ) {
              throw Object.assign(
                new Error(
                  `Enter a different runner number from 1 to ${maxRunnerSlot} for each runner.`,
                ),
                { field: `overrideSlot${key}` },
              );
            }
            slots.add(slot);
            const override = readResourceLimits(
              fields,
              `override${key}`,
              podCeiling,
              savedSlots.get(slot),
              { defaultMemoryForCpu: false },
            );
            if (Object.keys(override).length === 0) {
              throw Object.assign(
                new Error("Set at least one limit for each runner."),
                { field: `override${key}Cpu` },
              );
            }
            return { slot, ...override };
          })
          .sort((a, b) => a.slot - b.slot);
        const parsedGroupCap = parseMaxRunnersPerPodText(
          routingBackend === "buildkite"
            ? value("poolMaxRunnersPerPod")
            : String(current.runnerResources?.maxRunnersPerPod ?? ""),
        );
        if (parsedGroupCap.error) {
          throw Object.assign(new Error(parsedGroupCap.error), {
            field: "poolMaxRunnersPerPod",
          });
        }
        const next: PoolRunnerResources = {
          limits,
          overrides,
          ...(parsedGroupCap.value !== undefined
            ? { maxRunnersPerPod: parsedGroupCap.value }
            : {}),
        };
        const layoutIssues = validatePoolResources(
          {
            runnerResources: next,
            extraContainers,
            volumes,
          },
          podCeiling,
        );
        if (layoutIssues.length > 0) {
          throw Object.assign(new Error(layoutIssues[0]!.message), {
            field: layoutIssues[0]!.field,
          });
        }
        if (
          JSON.stringify(next) !==
          JSON.stringify(
            current.runnerResources ?? { limits: {}, overrides: [] },
          )
        ) {
          change.runnerResources = next;
        }
        const initialContainers = (current.extraContainers ?? []).map(
          (entry) => ({
            ...entry,
            ...(entry.environmentKeys?.length
              ? { keepEnvironmentKeys: [...entry.environmentKeys] }
              : {}),
          }),
        );
        if (
          JSON.stringify(extraContainers) !== JSON.stringify(initialContainers)
        ) {
          change.extraContainers = extraContainers.map(
            ({ environmentKeys: _ignoredKeys, ...container }) => container,
          );
        }
        if (JSON.stringify(volumes) !== JSON.stringify(current.volumes ?? [])) {
          change.volumes = volumes;
        }
        const initialRemoteBuilder = buildRemoteBuilderPayload(
          remoteBuilderDraftFromConfig(current.remoteBuilder),
        );
        const nextRemoteBuilder = buildRemoteBuilderPayload(remoteBuilderDraft);
        const remoteBuilderIssues =
          validateRemoteBuilderDraft(remoteBuilderDraft);
        if (remoteBuilderIssues.length > 0) {
          throw Object.assign(new Error(remoteBuilderIssues[0]!.message), {
            field: remoteBuilderIssues[0]!.field,
          });
        }
        if (
          JSON.stringify(nextRemoteBuilder) !==
          JSON.stringify(initialRemoteBuilder)
        ) {
          change.remoteBuilder = nextRemoteBuilder;
        }
      } catch (error) {
        const { message, field } = error as LimitError;
        if (field) setErrors({ [field]: message });
        if (field && advancedField.test(field)) setAdvancedOpen(true);
        setStatus(message);
        return;
      }
    }
    if (queueMode === "stop") {
      setStatus(routeNotice);
      return;
    }
    if (queueMode === "roll") {
      if (
        !rollQueue ||
        !change.queue ||
        queue.clusterId !== draftQueue.clusterId ||
        queue.queueId !== draftQueue.queueId ||
        queue.queueKey !== draftQueue.queueKey
      ) {
        setStatus(confirmQueueMove);
        return;
      }
      change.rollQueue = true;
    }
    if (needsQueue && can("change-agent-token") && (change.queue || token)) {
      if (!token || !confirmed) {
        if (!token)
          setErrors({
            agentToken: "Enter the new Buildkite agent token for this queue.",
          });
        setStatus("Enter the new agent token and confirm the selected queue.");
        return;
      }
      change.agentToken = token;
      change.confirmedQueueToken = true;
    }
    if (!Object.keys(change).length) {
      setStatus("There are no changes to save.");
      return;
    }
    saving.current = true;
    setPending(true);
    setStatus("Saving runner setup…");
    try {
      const response = await send(path, session, "PUT", {
        ...change,
        revision: current.revision,
      });
      if (!active()) return;
      if (response.ok) {
        const result = (await response.json().catch(() => null)) as {
          configuration?: Configuration | null;
          agentTokenPreflight?: AgentTokenPreflight;
        } | null;
        if (!active()) return;
        // A rotation is recorded at the submitted revision plus one. The
        // readback can already include a handoff or another token change.
        const details = preflightWarningDetails(result?.agentTokenPreflight);
        const notice = change.agentToken
          ? details.length
            ? {
                revision: current.revision + 1,
                queue: change.queue ? queue : draftQueue,
                details,
              }
            : null
          : retainedWarnings;
        onSaved(warningsFor(notice, result?.configuration));
        return;
      }
      const problem = (await response.json().catch(() => null)) as {
        error?: string;
        field?: string;
        message?: string;
      } | null;
      if (!active()) return;
      const named =
        problem?.error === "prefix-overlap" ||
        problem?.error === "name-pattern-app-conflict"
          ? "namePattern"
          : problem?.field?.startsWith("queue.")
            ? problem.field.slice("queue.".length)
            : problem?.field;
      const limit = /^runnerResources\.limits\.(cpuMillis|memoryMiB)$/.exec(
        problem?.field ?? "",
      )?.[1];
      if (named && advancedField.test(named)) setAdvancedOpen(true);
      if (named && Object.hasOwn(fieldLabels, named))
        setErrors({ [named]: "Check this value." });
      else if (limit)
        setErrors({
          [limit === "cpuMillis" ? "poolLimitCpu" : "poolLimitMemory"]:
            "Check this limit against Bunny's maximum.",
        });
      setStatus(
        problem?.message ??
          (problem?.error === "revision-conflict"
            ? "This pool changed while you were editing it. Reload setup before trying again."
            : problem?.error === "pool-not-empty" ||
                problem?.error === "operation-active"
              ? "Let current pool actions finish and reload setup to review queue change options."
              : problem?.error === "prefix-overlap"
                ? "This runner name template overlaps another pool."
                : problem?.error === "name-pattern-app-conflict"
                  ? "This runner name template matches an existing Bunny app. Choose a different template."
                  : problem?.error === "app-inventory-unavailable"
                    ? "Couldn't check existing Bunny apps right now. Try again."
                    : problem?.field?.startsWith("runnerResources.")
                      ? "Check the runner limits against Bunny's maximum."
                      : problem?.field
                        ? `Check the ${fieldLabels[named ?? ""] ?? problem.field} field.`
                        : "Runner setup couldn't be saved."),
      );
    } catch {
      if (active())
        setStatus(
          "MagicKites didn't respond. Reload setup to check whether it saved.",
        );
    } finally {
      saving.current = false;
      if (active()) setPending(false);
    }
  }

  function input(
    label: string,
    name: keyof Omit<
      Configuration,
      | "revision"
      | "additionalRegions"
      | "runnerResources"
      | "extraContainers"
      | "volumes"
      | "remoteBuilder"
      | "previousQueue"
    >,
    allowed: boolean,
    resetConfirm = false,
  ) {
    const error = errors[name];
    return (
      <label className={fieldClasses}>
        {label}
        <Input
          name={name}
          defaultValue={current?.[name] ?? ""}
          disabled={!allowed}
          required
          autoComplete="off"
          aria-invalid={error ? true : undefined}
          aria-describedby={
            error ? `runner-configuration-${name}-error` : undefined
          }
          onInput={
            resetConfirm
              ? ({ currentTarget }) => {
                  resetConfirmation();
                  const edited = currentTarget.value.trim();
                  setQueueEdits((edits) => ({ ...edits, [name]: edited }));
                }
              : undefined
          }
        />
        {error && (
          <span
            className={fieldErrorClasses}
            id={`runner-configuration-${name}-error`}
          >
            {error}
          </span>
        )}
      </label>
    );
  }

  const savedOverLimitIssues =
    loaded && current
      ? validatePoolResources(
          {
            ...(current.runnerResources !== undefined
              ? { runnerResources: current.runnerResources }
              : {}),
            ...(current.extraContainers !== undefined
              ? { extraContainers: current.extraContainers }
              : {}),
            ...(current.volumes !== undefined
              ? { volumes: current.volumes }
              : {}),
          },
          loaded.podCeiling,
        )
      : [];

  const warnings = retainedWarnings && (
    <PoolTokenWarnings
      savedQueueKey={retainedWarnings.queue.queueKey}
      warningDetails={retainedWarnings.details}
    />
  );
  return (
    <>
      {!(loaded && current) && (
        <>
          {warnings}
          <Alert
            actions={
              <Button
                variant="outline"
                onClick={() => onReload(retainedWarnings)}
              >
                Reload setup
              </Button>
            }
          >
            {status}
          </Alert>
        </>
      )}
      {loaded && current && (
        <form
          ref={formRef}
          className="grid min-w-0 gap-4"
          data-busy={pending ? "true" : undefined}
          onSubmit={(event) => void save(event)}
          onInvalid={({ target }) => {
            // The browser refuses constrained fields before submit runs, so record its message beside each one.
            if (!(target instanceof HTMLInputElement)) return;
            // A closed Advanced section hides its fields, so open it to show the error.
            if (target.closest('[data-slot="advanced-settings"]'))
              setAdvancedOpen(true);
            const { name, validationMessage } = target;
            setErrors((previous) => ({
              ...previous,
              [name]: validationMessage,
            }));
            setStatus(reviewFields);
          }}
          onInput={({ target }) => {
            hasEdits.current = true;
            if (!(target instanceof HTMLInputElement)) return;
            if (target.name === "region") setPrimaryEdit(target.value);
            if (!errors[target.name]) return;
            const { name, validity, validationMessage } = target;
            const next = {
              ...errors,
              [name]: validity.valid ? undefined : validationMessage,
            };
            setErrors(next);
            // The prompt only points at highlighted fields, so it goes with the last of them.
            if (!Object.values(next).some(Boolean))
              setStatus((shown) => (shown === reviewFields ? "" : shown));
          }}
        >
          {savedOverLimitIssues.length > 0 && (
            <Alert tone="critical">
              <strong>Saved limits are above Bunny&apos;s maximum.</strong> New
              runners won&apos;t start until limits are lowered and saved:{" "}
              {savedOverLimitIssues[0]!.message}
            </Alert>
          )}
          <Alert
            badge={
              rollout?.outdated
                ? `Updating · ${rollout.runners - rollout.outdated} of ${rollout.runners} runners`
                : undefined
            }
          >
            Changes roll out to runners as they become idle.
          </Alert>
          <fieldset className={fieldsetClasses} disabled={pending}>
            <legend>Runner placement</legend>
            <div className={formGridClasses}>
              {input(
                "Runner name template",
                "namePattern",
                can("set-runner-name-pattern"),
              )}
              {input("Primary region", "region", canEditRegion)}
            </div>
            <AdditionalRegions
              primary={primary}
              groups={canDiscover ? groupBunnyRegions(setup.data?.regions) : []}
              value={regionList}
              regions={additional.regions}
              error={additional.error ?? errors.additionalRegions}
              disabled={!canEditRegion}
              onChange={(value) => {
                markFormDirty();
                setListEdit(value);
                setErrors((previous) => ({
                  ...previous,
                  additionalRegions: undefined,
                }));
              }}
            />
          </fieldset>
          {can("set-runner-resources") && (
            <fieldset className={fieldsetClasses} disabled={pending}>
              <legend>
                <span className="flex items-center gap-1.5">
                  Runner size limits
                  <InfoTip text={resourceFieldLabels.leaveBlankMaxHint} />
                </span>
              </legend>
              <div className={formGridClasses}>
                <ResourceLimitFields
                  ceiling={loaded.podCeiling}
                  limits={current.runnerResources?.limits}
                  prefix="poolLimit"
                  errors={errors}
                  maxRunners={maxRunners}
                  extraContainers={extraContainers}
                  onLimitsChange={setPoolLimits}
                />
              </div>
              <RunnerPackingPreview
                routingBackend={routingBackend}
                runnerCount={maxRunners}
                runnerLimits={poolLimits}
                extraContainers={extraContainers}
                region={primary}
                additionalRegions={additional.regions}
                ceiling={loaded.podCeiling}
                maxReplicasPerAppPerRegion={loaded.maxReplicasPerAppPerRegion}
                maxRunnersPerPodText={maxRunnersPerPodText}
                maxRunnersPerPodError={errors.poolMaxRunnersPerPod}
                maxRunnersPerPodInputName="poolMaxRunnersPerPod"
                disabled={pending}
                onMaxRunnersPerPodChange={(next) => {
                  markFormDirty();
                  setMaxRunnersPerPodText(next);
                }}
              />
            </fieldset>
          )}
          <fieldset className={fieldsetClasses} disabled={pending}>
            <legend>Queues and credentials</legend>
            <PoolRouting
              value={routingBackend}
              disabled={!canEditQueue}
              onChange={(next) => {
                markFormDirty();
                setSelectedRoute(next);
                // Queue fields unmount on a GitHub route and come back at their saved values.
                if (next === "github") setQueueEdits({});
                resetConfirmation();
                setStatus("");
              }}
            />
            {routingBackend === savedRoute &&
              sameQueue(current, draftQueue) &&
              warnings}
            {progress.isError && (
              <Alert tone="attention">
                Showing last known queue status. Refresh to check progress.
              </Alert>
            )}
            {previousQueue && (
              <Alert tone="attention">
                <AlertTitle>
                  Moving runners to{" "}
                  <span className="wrap-anywhere">
                    {latest?.configuration.queueKey}
                  </span>
                </AlertTitle>
                {count(previousQueue.runners)}{" "}
                {previousQueue.runners === 1 ? "runner" : "runners"} still on{" "}
                <span className="wrap-anywhere">{previousQueue.queueKey}</span>.
                Existing jobs stay there. Both queues stay reserved until the
                move finishes. You can replace the destination token while
                dispatch is paused.
              </Alert>
            )}
            {queueMode === "stop" && (
              <Alert tone="attention">
                {routingBackend === "buildkite" && savedRoute === "buildkite"
                  ? "For a live move, enter a different queue ID and name in the same cluster. Otherwise stop the pool and let current actions finish."
                  : routeNotice}
              </Alert>
            )}
            {routingBackend !== "buildkite" && (
              <Alert tone="attention">
                New GitHub routes allow all enabled repositories until an
                installation admin restricts access in Settings → Routing.
                Returning restores previous GitHub settings.
              </Alert>
            )}
            {!needsQueue && savedRoute !== "github" && (
              <Alert tone="attention">
                Saving removes the Buildkite queue and token. Switching back
                requires a new token.
              </Alert>
            )}
            {needsQueue && (
              <>
                <div className={formGridClasses}>
                  {input(
                    "Buildkite cluster ID",
                    "clusterId",
                    canEditQueue,
                    true,
                  )}
                  {input("Buildkite queue ID", "queueId", canEditQueue, true)}
                  {input("Queue key", "queueKey", canEditQueue, true)}
                  {can("change-agent-token") && (
                    <FormField
                      label="Buildkite agent token (one queue only)"
                      htmlFor="runner-configuration-agentToken"
                      help={
                        savedRoute === "github"
                          ? "Enter a token for this queue."
                          : "Leave blank to keep the current token unless changing queues, which requires a new token."
                      }
                      error={errors.agentToken}
                    >
                      <Input
                        id="runner-configuration-agentToken"
                        name="agentToken"
                        type="password"
                        autoComplete="new-password"
                        maxLength={512}
                        aria-invalid={errors.agentToken ? true : undefined}
                        aria-describedby={`runner-configuration-agentToken-help${errors.agentToken ? " runner-configuration-agentToken-error" : ""}`}
                        onInput={resetConfirmation}
                      />
                    </FormField>
                  )}
                </div>
                {can("change-agent-token") && (
                  <div className="flex min-h-9 items-center gap-2 self-end text-[length:var(--text-sm)] accent-[var(--accent)]">
                    <Checkbox
                      id="confirm-queue-token"
                      aria-describedby="confirm-queue-token-help"
                      checked={confirmed}
                      onCheckedChange={(next) => {
                        hasEdits.current = true;
                        setConfirmed(next === true);
                        setRollQueue(false);
                      }}
                    />
                    <label htmlFor="confirm-queue-token">
                      I selected the new token for this queue.
                    </label>
                    <FieldHelp
                      label="Queue token confirmation"
                      id="confirm-queue-token-help"
                      text={
                        queueMode === "roll" || previousQueue
                          ? "Buildkite must verify a new token scoped to the destination queue with run_jobs permission."
                          : "If the token check against your Buildkite organization, cluster and queue fails on save, confirm the first runner connects before scaling up."
                      }
                    />
                  </div>
                )}
                {queueMode === "roll" && (
                  <>
                    <Alert tone="attention" id="queue-roll-impact">
                      <AlertTitle>Before moving runners</AlertTitle>
                      Redirect new builds to{" "}
                      <span className="wrap-anywhere">
                        {draftQueue.queueKey}
                      </span>{" "}
                      and let waiting jobs start on{" "}
                      <span className="wrap-anywhere">{current.queueKey}</span>.
                      Jobs stay on their original queue. Enable dispatch on the
                      destination and wait for runners to be ready and pool
                      actions to finish. Both queues stay reserved while each
                      replacement starts before the old app retires. Leave room
                      for one more app and enough runner slots to replace the
                      largest app in the pool.
                    </Alert>
                    <div className="flex min-h-9 items-center gap-2 text-[length:var(--text-sm)]">
                      <Checkbox
                        id="confirm-queue-roll"
                        aria-describedby="queue-roll-impact"
                        checked={rollQueue}
                        disabled={!confirmed}
                        onCheckedChange={(next) => {
                          if (status === confirmQueueMove) setStatus("");
                          setRollQueue(next === true);
                        }}
                      />
                      <label
                        htmlFor="confirm-queue-roll"
                        className="wrap-anywhere"
                      >
                        Move live runners to {draftQueue.queueKey} one app at a
                        time.
                      </label>
                    </div>
                  </>
                )}
              </>
            )}
          </fieldset>
          {can("set-runner-resources") && (
            <Disclosure
              data-slot="advanced-settings"
              label={`Advanced (optional — extra services, persistent volumes, ${remoteBuilderLabels.heading.toLowerCase()} and limits for one runner)`}
              keepMounted
              open={advancedOpen}
              onOpenChange={setAdvancedOpen}
            >
              <fieldset
                className="m-0 grid min-w-0 gap-2.5 border-0 p-0"
                disabled={pending}
              >
                <legend className="sr-only">Advanced</legend>
                <PoolLayoutFields
                  ceiling={loaded.podCeiling}
                  runnerLimits={poolLimits}
                  extraContainers={extraContainers}
                  volumes={volumes}
                  disabled={pending}
                  onExtraContainersChange={(next) => {
                    markFormDirty();
                    setExtraContainers(next);
                  }}
                  onVolumesChange={(next) => {
                    markFormDirty();
                    setVolumes(next);
                  }}
                />
                {overrideRows.map(({ key, initial }, index) => {
                  const overrideLabel = initial?.slot
                    ? `runner ${initial.slot}`
                    : `row ${index + 1}`;
                  return (
                    <fieldset className={fieldsetClasses} key={key}>
                      <legend>{resourceFieldLabels.limitsForOneRunner}</legend>
                      <div className={formGridClasses}>
                        <FormField
                          label={resourceFieldLabels.runnerNumber}
                          htmlFor={`overrideSlot${key}`}
                          help={resourceFieldLabels.runnerNumberHint}
                          error={errors[`overrideSlot${key}`]}
                        >
                          <Input
                            id={`overrideSlot${key}`}
                            name={`overrideSlot${key}`}
                            type="number"
                            min={1}
                            max={maxRunnerSlot}
                            step={1}
                            defaultValue={initial?.slot}
                            required
                            aria-invalid={
                              errors[`overrideSlot${key}`] ? true : undefined
                            }
                            aria-describedby={`overrideSlot${key}-help${errors[`overrideSlot${key}`] ? ` overrideSlot${key}-error` : ""}`}
                          />
                        </FormField>
                        <ResourceLimitFields
                          ceiling={loaded.podCeiling}
                          limits={initial}
                          prefix={`override${key}`}
                          errors={errors}
                          isOverride
                          inheritedLimits={poolLimits}
                        />
                      </div>
                      <Button
                        variant="destructive"
                        aria-label={`Remove runner override for ${overrideLabel}`}
                        onClick={() => {
                          markFormDirty();
                          setOverrideRows((rows) =>
                            rows.filter((row) => row.key !== key),
                          );
                        }}
                      >
                        Remove override
                      </Button>
                    </fieldset>
                  );
                })}
                <ActionButton
                  icon="plus"
                  variant="outline"
                  disabled={overrideRows.length >= maxRunnerSlot}
                  onClick={() => {
                    markFormDirty();
                    setOverrideRows((rows) => [
                      ...rows,
                      { key: nextRow.current++ },
                    ]);
                  }}
                >
                  Add limits for one runner
                </ActionButton>
                <RemoteBuilderFields
                  draft={remoteBuilderDraft}
                  disabled={pending}
                  errors={errors}
                  idPrefix="runner-configuration-remote-builder"
                  onChange={(next) => {
                    markFormDirty();
                    setRemoteBuilderDraft(next);
                  }}
                />
              </fieldset>
            </Disclosure>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <ActionButton
              icon="save"
              type="submit"
              variant="default"
              disabled={pending || outdatedDraft}
            >
              Save runner setup
            </ActionButton>
            {(status || outdatedDraft) && (
              <Alert
                tone={pending ? "info" : "critical"}
                actions={
                  !pending && (
                    <Button
                      variant="outline"
                      onClick={() => onReload(retainedWarnings)}
                    >
                      Reload setup
                    </Button>
                  )
                }
              >
                {outdatedDraft
                  ? "The pool changed. Reload setup before saving."
                  : status}
              </Alert>
            )}
          </div>
        </form>
      )}
    </>
  );
}

export function RunnerSetup({
  poolId,
  fleetRevision,
  fleetQueue,
  session,
  onSaved,
}: {
  poolId: string;
  session: EditorSession;
  onSaved: () => void;
  fleetRevision: number | null;
  fleetQueue: string;
}) {
  const [version, setVersion] = useState(0);
  // Remount after a save to clear credentials and read the new revision.
  // Keep the warning alongside the refreshed progress and repair controls.
  const [savedWarnings, setSavedWarnings] = useState<SavedTokenWarnings | null>(
    null,
  );
  function reload(warnings: SavedTokenWarnings | null) {
    setSavedWarnings(warnings);
    setVersion((v) => v + 1);
  }
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const active = useCallback(() => mounted.current, []);
  return (
    <PageShell header={<PageHeader as="h2" title="Runner setup" />}>
      <PoolRolloutNotice poolId={poolId} session={session} />
      <RunnerConfiguration
        key={version}
        poolId={poolId}
        session={session}
        active={active}
        fleetRevision={fleetRevision}
        fleetQueue={fleetQueue}
        savedWarnings={savedWarnings}
        onSaved={(warnings) => {
          reload(warnings);
          onSaved();
        }}
        onReload={reload}
      />
    </PageShell>
  );
}
