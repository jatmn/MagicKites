import { noticeClasses } from "./ui/alert.tsx";
import { fieldClasses, formGridClasses } from "./ui/form-section.tsx";
import { Disclosure } from "./ui/disclosure.tsx";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentProps,
  type FormEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { useQuery } from "@tanstack/react-query";
import { poolSettingsLabels } from "./dashboard-labels.ts";
import {
  dashboardHref,
  poolSettingsSections,
  type PoolSettingsSection,
} from "./dashboard-navigation.ts";
import {
  Alert,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Checkbox,
  FormField,
  FormSection,
  Input,
  NativeSelect,
  PageHeader,
  PageShell,
  TabBar,
  StatCard,
  StatCardGrid,
  StatusBadge,
  type StatusTone,
  TechnicalDetails,
  TooltipHint,
  UnavailableState,
} from "./ui/index.ts";
import { fetchJson, queries, read } from "./queries.ts";
import type { AnalyticsResponse } from "../../packages/metrics/analytics.ts";
import { suggestedCooldown } from "./savings-model.ts";
import GitHubApp from "./github-app.tsx";
import {
  isInstallationAdmin,
  failure,
  firstInvalid,
  send,
  poolCapabilities,
  type EditorSession,
} from "./settings.ts";
import {
  defaultBalancedMinutes,
  describeAvailability,
  describeScalingClamps,
  minutesToTime,
  policyFromFields,
  scalingFields,
  scalingProfileDraft,
  scheduleFromFields,
  summarizePoolBurstiness,
  type PoolBurstinessSummary,
  type ScalingDraft as Draft,
  type ScalingProfile,
  type SettingsView,
} from "./settings-model.ts";
import { Button } from "./ui/button.tsx";
import { ActionButton } from "./ui/icon-button.tsx";
import type {
  PodResourceCeiling,
  PoolExtraContainer,
  PoolRunnerResources,
} from "../../packages/control/store/runner-resources.ts";
import { RunnerPackingPreview } from "./runner-packing-preview.tsx";
import {
  formatDurationMinutes,
  browserTimeZone,
  dateTime,
  formatDollars,
  formatHours,
} from "./format.ts";

const weekdayNames = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
type Setting =
  "schedule" | "override" | "operating-limit" | "scaling-policy" | "ceiling";
type Tone = "error" | "warning";
/** A status line. A save's result shows next to that section's Save button. */
/**
 * `native` marks the browser's refusal of a field: it keeps focus on that field, and editing the field
 * rechecks it, unlike a manager refusal, which stays until the next save.
 */
type Feedback = {
  text: string;
  section?: Setting | undefined;
  tone?: Tone | undefined;
  reveal?: boolean | undefined;
  field?: string | undefined;
  native?: boolean | undefined;
};
type Message = (
  text: string,
  tone?: Tone,
  field?: string,
  native?: boolean,
) => void;
type Recheck = (
  event: FormEvent<HTMLFormElement>,
  rename?: Record<string, string>,
) => void;
type Save = (
  name: Setting,
  payload: Record<string, unknown>,
  revision: Record<string, unknown>,
) => Promise<void>;

/** Labels for the fields a refusal can name. */
const fieldLabels: Record<string, string> = {
  timeZone: "Time zone",
  weekdays: "Working days",
  startMinute: "Opens",
  endMinute: "Closes",
  openingTarget: "Runners at opening",
  count: "Runners while started",
  operatingMaximum: "Maximum runners right now",
  adminCeiling: "Maximum runners",
  mode: "Mode",
  fixedCount: poolSettingsLabels.numberOfRunners,
  idleMin: poolSettingsLabels.keptReadyWhenIdle,
  busyTarget: poolSettingsLabels.runnersWhileBusy,
  poolIdleMinutes: poolSettingsLabels.waitBeforeScalingDown,
  shutdownQuietMinutes: poolSettingsLabels.waitBeforeShutdown,
  runnerRefreshMinutes: poolSettingsLabels.replaceIdleAfter,
};
const fieldError = ({ error, field }: { error: string; field: string }) =>
  fieldLabels[field] ? `${fieldLabels[field]}: ${error}` : error;

const labelled = (field: string, text: string) =>
  fieldLabels[field] ? `${fieldLabels[field]}: ${text}` : text;

/** Report the browser's refusal of a constrained field as this section's status, marking the field. */
function reportInvalid(
  { target, currentTarget }: FormEvent<HTMLFormElement>,
  message: Message,
  rename: Record<string, string> = {},
) {
  const control = firstInvalid(target, currentTarget);
  if (!control) return;
  const field = rename[control.name] ?? control.name;
  message(labelled(field, control.validationMessage), "error", field, true);
}

function formFields(event: FormEvent<HTMLFormElement>) {
  event.preventDefault();
  const data = new FormData(event.currentTarget);
  return { value: (name: string) => String(data.get(name) ?? ""), data };
}

export function wholeNumber(text: string, min = 0): number | null {
  const value = Number(text);
  return text.trim() && Number.isSafeInteger(value) && value >= min
    ? value
    : null;
}

export function NumberField({
  label,
  hint,
  id,
  min = 0,
  required = true,
  ...input
}: ComponentProps<"input"> & {
  label: string;
  hint?: string | undefined;
}) {
  const generatedId = useId();
  const controlId = id ?? generatedId;
  return (
    <FormField label={label} htmlFor={controlId} help={hint}>
      <Input
        id={controlId}
        type="number"
        min={min}
        step={1}
        required={required}
        {...input}
        aria-describedby={
          [input["aria-describedby"], hint && `${controlId}-help`]
            .filter(Boolean)
            .join(" ") || undefined
        }
      />
    </FormField>
  );
}

export function SaveStatus({
  feedback,
  section,
  pending,
  target,
}: {
  feedback: Feedback;
  section: Setting;
  pending: boolean;
  target: RefObject<HTMLDivElement | null>;
}) {
  const shown = feedback.section === section;
  return (
    <div
      className={noticeClasses}
      role="status"
      tabIndex={-1}
      ref={shown ? target : undefined}
      data-tone={shown ? (pending ? "loading" : feedback.tone) : undefined}
    >
      {shown ? feedback.text : ""}
    </div>
  );
}

const supportedTimeZones: readonly string[] = (() => {
  try {
    return typeof Intl !== "undefined" && "supportedValuesOf" in Intl
      ? (
          Intl as typeof Intl & { supportedValuesOf(key: string): string[] }
        ).supportedValuesOf("timeZone")
      : [];
  } catch {
    return [];
  }
})();

function scheduleDraft(data: FormData) {
  return {
    timeZone: String(data.get("timeZone") ?? ""),
    weekdays: data.getAll("weekday").map(Number),
    start: String(data.get("start") ?? ""),
    end: String(data.get("end") ?? ""),
    openingTarget: String(data.get("openingTarget") ?? ""),
  };
}

type ScheduleDraft = ReturnType<typeof scheduleDraft>;

export function Schedule({
  draft,
  onDraft,
  current,
  enabled,
  save,
  message,
  status,
  invalid,
  recheck,
}: {
  draft?: ScheduleDraft | undefined;
  onDraft?: (draft: ScheduleDraft) => void;
  current: SettingsView;
  enabled: boolean;
  save: Save;
  message: Message;
  status: ReactNode;
  invalid?: string | undefined;
  recheck: Recheck;
}) {
  const rename = { start: "startMinute", end: "endMinute" };
  const { schedule, settingsVersion } = current;
  const flag = (...fields: string[]) =>
    invalid !== undefined && fields.includes(invalid) ? true : undefined;
  const availability = !schedule && (
    <Alert>Open all hours unless stopped.</Alert>
  );
  if (!schedule && !enabled)
    return <FormSection title="Schedule">{availability}</FormSection>;
  return (
    <FormSection title={schedule ? "Schedule" : "Set working hours"}>
      {availability}
      <form
        className="grid min-w-0 gap-4"
        onSubmit={(event) => {
          const { data } = formFields(event);
          if (!enabled) return;
          const result = scheduleFromFields(scheduleDraft(data));
          if ("error" in result)
            message(fieldError(result), "error", result.field);
          else
            void save(
              "schedule",
              { schedule: result.value },
              { settingsVersion },
            );
        }}
        onInvalid={(event) => reportInvalid(event, message, rename)}
        onChange={(event) =>
          onDraft?.(scheduleDraft(new FormData(event.currentTarget)))
        }
        onInput={(event) => recheck(event, rename)}
      >
        <FormField
          label="Time zone"
          htmlFor="schedule-time-zone"
          help={poolSettingsLabels.timeZoneHint}
        >
          <Input
            id="schedule-time-zone"
            aria-describedby="schedule-time-zone-help"
            name="timeZone"
            list={
              supportedTimeZones.length ? "magickites-timezones" : undefined
            }
            disabled={!enabled}
            aria-invalid={flag("timeZone")}
            defaultValue={
              draft?.timeZone ?? schedule?.timeZone ?? browserTimeZone()
            }
          />
          {supportedTimeZones.length > 0 && (
            <datalist id="magickites-timezones">
              {supportedTimeZones.map((tz) => (
                <option key={tz} value={tz} />
              ))}
            </datalist>
          )}
        </FormField>
        <fieldset className="flex min-w-0 flex-wrap gap-x-3.5 gap-y-2 border-0 p-0 text-[length:var(--text-sm)] accent-[var(--accent)] [&_label]:inline-flex [&_label]:items-center [&_label]:gap-1 [&_legend]:mb-1 [&_legend]:text-[var(--muted)]">
          <legend>Working days</legend>
          {weekdayNames.map((name, index) => (
            <label key={name}>
              <Checkbox
                name="weekday"
                value={index + 1}
                disabled={!enabled}
                defaultChecked={
                  (draft ?? schedule)?.weekdays.includes(index + 1) ?? index < 5
                }
              />
              {name}
            </label>
          ))}
        </fieldset>
        <div className={formGridClasses}>
          <label className={fieldClasses} htmlFor="schedule-start">
            Opens
            <Input
              id="schedule-start"
              type="time"
              name="start"
              disabled={!enabled}
              aria-invalid={flag("startMinute")}
              defaultValue={
                draft?.start ?? minutesToTime(schedule?.startMinute ?? 480)
              }
            />
          </label>
          <label className={fieldClasses} htmlFor="schedule-end">
            Closes
            <Input
              id="schedule-end"
              type="time"
              name="end"
              disabled={!enabled}
              aria-invalid={flag("endMinute")}
              defaultValue={
                draft?.end ?? minutesToTime(schedule?.endMinute ?? 1080)
              }
            />
          </label>
        </div>
        <NumberField
          label="Runners at opening"
          name="openingTarget"
          disabled={!enabled}
          min={1}
          aria-invalid={flag("openingTarget")}
          hint={`Up to ${current.effectiveOperatingMaximum} (Maximum runners right now: ${current.operatingMaximum ?? "not set"}, Maximum runners: ${current.adminCeiling ?? "not set"}).`}
          defaultValue={draft?.openingTarget ?? schedule?.openingTarget ?? 1}
        />
        {enabled && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <ActionButton icon="save" variant="default" type="submit">
              Save schedule
            </ActionButton>
            {schedule && (
              <ActionButton
                icon="power"
                variant="outline"
                onClick={() =>
                  void save("schedule", { schedule: null }, { settingsVersion })
                }
              >
                Turn schedule off
              </ActionButton>
            )}
            {status}
          </div>
        )}
      </form>
    </FormSection>
  );
}

export function Override({
  current,
  count = String(current.override?.count ?? ""),
  onCountChange,
  save,
  message,
  status,
  reporting,
  invalid,
}: {
  current: SettingsView;
  save: Save;
  message: Message;
  status: ReactNode;
  reporting: boolean;
  count?: string | undefined;
  onCountChange: (value: string) => void;
  invalid?: string | undefined;
}) {
  const set = (override: Record<string, unknown> | null) =>
    void save(
      "override",
      { override },
      { settingsVersion: current.settingsVersion },
    );
  const stopped = current.override?.kind === "stop";
  // Clearing a stop without a scaling policy removes the button, but its result still shows here.
  if (!current.scaling)
    return stopped || reporting ? (
      <FormSection title="Start or stop">
        <div className="flex flex-wrap items-end gap-2">
          {stopped && (
            <ActionButton
              icon="reset"
              variant="outline"
              onClick={() => set(null)}
            >
              Clear stop override
            </ActionButton>
          )}
          {status}
        </div>
      </FormSection>
    ) : null;
  return (
    <FormSection title="Start or stop">
      <div className="flex flex-wrap items-end gap-2">
        <NumberField
          label="Runners while started (optional)"
          name="count"
          value={count}
          onChange={(event) => onCountChange(event.target.value)}
          min={1}
          required={false}
          aria-invalid={invalid === "count" || undefined}
        />
        <div className="flex flex-wrap gap-2">
          <ActionButton
            icon="start"
            variant="outline"
            onClick={() => {
              const runners = count.trim() ? wholeNumber(count, 1) : null;
              if (count.trim() && runners === null)
                message(
                  "Enter a whole number of runners, or leave it blank.",
                  "error",
                  "count",
                );
              else set({ kind: "open", count: runners });
            }}
          >
            Start now
          </ActionButton>
          <ActionButton
            icon="stop"
            variant="destructive"
            onClick={() => {
              if (!window.confirm("Stop all runners in this pool now?")) return;
              set({ kind: "stop" });
            }}
          >
            Stop now
          </ActionButton>
          <ActionButton
            icon="clock"
            variant="outline"
            onClick={() => set(null)}
          >
            Follow the schedule
          </ActionButton>
        </div>
        {status}
      </div>
    </FormSection>
  );
}

type CapacityChange = {
  setting: "operating-limit" | "ceiling";
  payload: Record<string, number>;
};

export function capacityChanges(
  current: SettingsView,
  fields: FormData,
): CapacityChange[] | string {
  const changes: CapacityChange[] = [];
  for (const field of ["operatingMaximum", "adminCeiling"] as const) {
    const raw = fields.get(field);
    if (raw === null || (raw === "" && current[field] === null)) continue;
    const value = wholeNumber(String(raw));
    if (value === null) return "Enter whole numbers for runner limits.";
    if (value === current[field]) continue;
    if (field === "adminCeiling") {
      if (value > 1000) return "Maximum runners cannot exceed 1,000.";
      // A raised ceiling must land before an increase to the operating limit.
      const change: CapacityChange = {
        setting: "ceiling",
        payload: { adminCeiling: value },
      };
      if (value > (current.adminCeiling ?? 0)) changes.unshift(change);
      else changes.push(change);
    } else
      changes.push({
        setting: "operating-limit",
        payload: { operatingMaximum: value },
      });
  }
  const limit = changes.find((change) => change.setting === "operating-limit")
    ?.payload.operatingMaximum;
  const ceiling =
    changes.find((change) => change.setting === "ceiling")?.payload
      .adminCeiling ??
    current.adminCeiling ??
    0;
  if (limit !== undefined && limit > ceiling)
    return "Maximum runners right now exceeds Maximum runners.";
  return changes;
}

export function PoolBurstinessCard({
  summary,
  idleRate = "",
}: {
  summary: PoolBurstinessSummary;
  idleRate?: string;
}) {
  const estimate = summary.estimatedIdleHoursSavedPerDay;
  const rate = Number(idleRate);
  const dailyUsd =
    estimate !== null && idleRate.trim() && Number.isFinite(rate) && rate > 0
      ? estimate * rate
      : null;
  const bursty =
    estimate !== null && summary.activePercent <= 50 && estimate >= 4;
  const badge: { tone: StatusTone; label: string } =
    estimate === null
      ? { tone: "inactive", label: poolSettingsLabels.notEnoughHistory }
      : bursty
        ? { tone: "good", label: poolSettingsLabels.goodFitScaleToZero }
        : summary.activePercent >= 80
          ? { tone: "active", label: poolSettingsLabels.steadyWorkload }
          : { tone: "active", label: poolSettingsLabels.mixedWorkload };

  return (
    <Card>
      <CardHeader>
        <CardTitle>{poolSettingsLabels.last24Hours}</CardTitle>
        <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
      </CardHeader>
      <CardContent>
        <StatCardGrid>
          <StatCard
            label={poolSettingsLabels.activePeriods}
            value={`${summary.activePercent}%`}
            detail={`${summary.activeBuckets} of ${summary.measuredBuckets} periods busy`}
          />
          <StatCard
            label={poolSettingsLabels.longestNoJobs}
            value={formatDurationMinutes(summary.longestIdleGapMinutes)}
          />
          <StatCard
            label={poolSettingsLabels.busySpells}
            value={summary.burstCount}
            detail={
              summary.peakBusy > 0
                ? `Peak ${summary.peakBusy} busy`
                : "No busy periods yet"
            }
          />
          <StatCard
            label={poolSettingsLabels.idleHoursSavedPerDay}
            value={estimate !== null ? formatHours(estimate) : "—"}
            detail={
              estimate === null
                ? `${formatHours(summary.observedHours)} so far`
                : dailyUsd !== null
                  ? `~${formatDollars(dailyUsd)}/day (${formatDollars(dailyUsd * 30)}/mo)`
                  : undefined
            }
            help={
              estimate === null
                ? "Estimates need 12 hours of activity."
                : `${poolSettingsLabels.scaleToZeroVsAlwaysOn} (${summary.baselineRunners} ${summary.baselineRunners === 1 ? "runner" : "runners"}) projected from ${summary.observedHours} h of activity, excluding startup time.`
            }
          />
        </StatCardGrid>
      </CardContent>
    </Card>
  );
}

export function ScalingLimits({
  current,
  onOpenCapacity,
}: {
  current: Pick<
    SettingsView,
    "effectiveOperatingMaximum" | "operatingMaximum" | "adminCeiling"
  >;
  onOpenCapacity?: (() => void) | undefined;
}) {
  return (
    <dl
      className="flex flex-wrap items-center gap-3 text-sm [&_dd]:font-semibold [&_dd]:tabular-nums [&_dt]:text-[var(--muted)] [&>div]:flex [&>div]:items-baseline [&>div]:gap-1"
      aria-label="Runner limits"
    >
      <div>
        <dt>{poolSettingsLabels.runnersAllowedNow}</dt>
        <dd>{current.effectiveOperatingMaximum}</dd>
      </div>
      <div>
        <dt>Maximum runners right now</dt>
        <dd>{current.operatingMaximum ?? "Not set"}</dd>
      </div>
      <div>
        <dt>Maximum runners</dt>
        <dd>{current.adminCeiling ?? "Not set"}</dd>
      </div>
      {onOpenCapacity && (
        <div className="ms-auto">
          <ActionButton icon="edit" variant="outline" onClick={onOpenCapacity}>
            Edit limits
          </ActionButton>
        </div>
      )}
    </dl>
  );
}

export function submitScalingPolicy(
  values: ReturnType<typeof scalingFields>,
  incompatible: readonly (keyof Draft)[],
  current: Pick<SettingsView, "policyRevision">,
  enabled: boolean,
  save: Save,
  message: Message,
) {
  if (!enabled) return;
  if (incompatible.length) {
    message("Resolve your scaling mode edits before saving.", "error");
    return;
  }
  const result = policyFromFields(values);
  if ("error" in result) message(fieldError(result), "error", result.field);
  else
    void save(
      "scaling-policy",
      { policy: result.value },
      { revision: current.policyRevision },
    );
}

export function Scaling({
  current,
  draft,
  setDraft,
  conflicting,
  reapply,
  enabled,
  save,
  message,
  status,
  invalid,
  recheck = () => {},
  activityReport,
  onOpenCapacity,
}: {
  current: SettingsView;
  draft: Draft;
  setDraft: (draft: Draft) => void;
  conflicting: Draft | null;
  reapply: () => void;
  enabled: boolean;
  save: Save;
  message: Message;
  status: ReactNode;
  invalid?: string | undefined;
  recheck?: Recheck;
  activityReport?: AnalyticsResponse | undefined;
  onOpenCapacity?: (() => void) | undefined;
}) {
  const [preview, setPreview] = useState(false);
  const previewPool =
    enabled && preview && activityReport === undefined ? current.poolId : null;
  const activity = useQuery(
    {
      queryKey: ["balanced", previewPool],
      enabled: previewPool !== null,
      staleTime: 60_000,
      queryFn: async ({ signal }) => {
        const path =
          "/v1/analytics?range=24h&group=fleet&metric=busy&pool=" +
          encodeURIComponent(current.poolId);
        return await fetchJson<AnalyticsResponse>(path, signal);
      },
    },
    queries,
  );
  const report =
    activityReport ??
    (previewPool !== null && activity.isSuccess && !activity.isFetching
      ? activity.data
      : undefined);
  const cooldown = report !== undefined ? suggestedCooldown(report) : undefined;
  const [idleRate, setIdleRate] = useState("");
  const defaults = scalingFields(current.scaling);
  if (draft.mode && draft.mode !== defaults.mode) {
    defaults.poolIdleMinutes = draft.mode === "queue" ? "5" : "60";
  }
  const values = { ...defaults, ...draft };
  const hasMode =
    values.mode === "fixed" ||
    values.mode === "activity" ||
    values.mode === "queue";
  const fixedCandidate =
    values.mode === "fixed"
      ? Number(values.fixedCount)
      : Number(current.scaling?.fixedCount ?? 1);
  const baselineRunners =
    Number.isSafeInteger(fixedCandidate) && fixedCandidate >= 1
      ? fixedCandidate
      : 1;
  const burstiness =
    report !== undefined
      ? summarizePoolBurstiness(report, baselineRunners)
      : null;
  const advancedFields = useRef<HTMLDivElement>(null);
  const advancedDraft =
    draft.shutdownQuietMinutes !== undefined ||
    draft.runnerRefreshMinutes !== undefined;
  const [advancedOpen, setAdvancedOpen] = useState(advancedDraft);
  const [openedForDraft, setOpenedForDraft] = useState(advancedDraft);
  if (openedForDraft !== advancedDraft) {
    setOpenedForDraft(advancedDraft);
    if (advancedDraft) setAdvancedOpen(true);
  }
  function edit(name: keyof Draft, value: string) {
    const edits = { ...draft };
    if (value === defaults[name]) delete edits[name];
    else edits[name] = value;
    if (name === "mode") {
      const nextInactive: (keyof Draft)[] =
        value === "fixed"
          ? ["idleMin", "busyTarget", "poolIdleMinutes"]
          : value === "queue"
            ? ["fixedCount", "idleMin"]
            : value === "activity"
              ? ["fixedCount"]
              : ["fixedCount", "idleMin", "busyTarget", "poolIdleMinutes"];
      for (const field of nextInactive) delete edits[field];
    }
    setDraft(edits);
  }
  const inactive: (keyof Draft)[] =
    values.mode === "fixed"
      ? ["idleMin", "busyTarget", "poolIdleMinutes"]
      : values.mode === "queue"
        ? ["fixedCount", "idleMin"]
        : values.mode === "activity"
          ? ["fixedCount"]
          : ["fixedCount", "idleMin", "busyTarget", "poolIdleMinutes"];
  const incompatible = inactive.filter((name) => draft[name] !== undefined);
  const number = (
    name: Exclude<keyof Draft, "mode">,
    min = 1,
    required = true,
    hint?: string,
  ) => (
    <NumberField
      label={fieldLabels[name]!}
      name={name}
      min={min}
      required={required}
      hint={hint}
      value={values[name]}
      disabled={!enabled}
      aria-invalid={invalid === name || undefined}
      onChange={(event) => edit(name, event.target.value)}
    />
  );
  const maximum = current.effectiveOperatingMaximum;
  const countLimitHint = `Max ${maximum}`;
  const clamps = describeScalingClamps(current, fieldLabels);
  function profile(name: ScalingProfile) {
    setDraft(scalingProfileDraft(name, current, draft, cooldown));
  }
  const warm = !hasMode
    ? null
    : values.mode === "queue"
      ? 0
      : Number(values.mode === "fixed" ? values.fixedCount : values.idleMin);
  const scheduled =
    values.mode === "fixed" && current.schedule
      ? Math.min(maximum, current.schedule.openingTarget)
      : null;
  const showSchedule = scheduled !== null && scheduled !== warm;
  function estimate(label: string, count: number) {
    const rate = Number(idleRate);
    const cost100 = rate * count * 100;
    const costMonth = rate * count * 24 * 30;
    return (
      <Alert>
        {label} · {count} {count === 1 ? "runner" : "runners"}
        {idleRate &&
          rate >= 0 &&
          Number.isFinite(cost100) &&
          ` · ${formatDollars(cost100)} per 100 idle hours (~${formatDollars(costMonth)}/mo at 24/7)`}
      </Alert>
    );
  }
  return (
    <FormSection title="Scaling">
      {enabled && maximum > 0 && (
        <ScalingPresets
          current={current}
          cooldown={cooldown}
          preview={preview}
          setPreview={setPreview}
          activityReport={activityReport}
          activity={activity}
          burstiness={burstiness}
          idleRate={idleRate}
          setIdleRate={setIdleRate}
          profile={profile}
          reset={() => setDraft({})}
          estimates={
            <>
              {warm !== null &&
                Number.isSafeInteger(warm) &&
                warm >= (values.mode === "queue" ? 0 : 1) &&
                warm <= maximum &&
                estimate(
                  showSchedule
                    ? "Runners without schedule"
                    : poolSettingsLabels.keptReadyWhileOpen,
                  warm,
                )}
              {showSchedule && estimate("During working hours", scheduled)}
            </>
          }
        />
      )}
      <form
        className="grid min-w-0 gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          submitScalingPolicy(
            values,
            incompatible,
            current,
            enabled,
            save,
            message,
          );
        }}
        onInvalid={(event) => {
          const { target } = event;
          if (
            target instanceof HTMLInputElement &&
            advancedFields.current?.contains(target)
          )
            setAdvancedOpen(true);
          reportInvalid(event, message);
        }}
        onInput={(event) => recheck(event)}
      >
        <div className={formGridClasses}>
          <FormField
            label="Mode"
            htmlFor="scaling-mode"
            help={
              values.mode !== "queue"
                ? undefined
                : current.routingBackend === "github"
                  ? "Each eligible waiting or running job starts a runner up to the limit, and the next build waits for startup after idle shutdown."
                  : "Needs a dedicated Buildkite queue and starts one runner per eligible job up to the limit, with a startup wait after idle shutdown."
            }
          >
            <NativeSelect
              id="scaling-mode"
              aria-describedby={
                values.mode === "queue" ? "scaling-mode-help" : undefined
              }
              name="mode"
              value={values.mode}
              disabled={!enabled}
              aria-invalid={invalid === "mode" || undefined}
              onChange={(event) => edit("mode", event.target.value)}
            >
              {!current.scaling && <option value="">No settings saved</option>}
              {current.scaling && !hasMode && (
                <option value="">Choose a compatible mode</option>
              )}
              <option value="fixed">{poolSettingsLabels.modeFixed}</option>
              <option value="activity">
                {poolSettingsLabels.modeActivity}
              </option>
              <option value="queue">{poolSettingsLabels.modeQueue}</option>
            </NativeSelect>
          </FormField>
          {!hasMode ? (
            <Alert tone={current.scalingInvalid ? "attention" : "info"}>
              {current.scalingInvalid
                ? enabled
                  ? "Saved scaling settings aren't valid. Choose a mode to replace them."
                  : "Ask a pool administrator to replace invalid scaling settings."
                : enabled
                  ? "Choose a scaling mode to set up runners."
                  : "Ask a pool administrator to save scaling settings before runners start."}
            </Alert>
          ) : values.mode === "fixed" ? (
            number("fixedCount", 1, true, countLimitHint)
          ) : (
            <>
              {values.mode === "activity" &&
                number("idleMin", 1, true, countLimitHint)}
              {number("busyTarget", 1, true, countLimitHint)}
              {number("poolIdleMinutes")}
            </>
          )}
        </div>
        <ScalingLimits current={current} onOpenCapacity={onOpenCapacity} />
        {clamps.length > 0 && (
          <Alert tone="attention">
            {poolSettingsLabels.limitsAppliedNotice}
            <ul>
              {clamps.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </Alert>
        )}
        {(hasMode || advancedDraft) && (
          <Disclosure
            data-slot="advanced-settings"
            label="Advanced scaling"
            keepMounted
            open={advancedOpen}
            onOpenChange={setAdvancedOpen}
            ref={advancedFields}
          >
            <div className={formGridClasses}>
              {number("shutdownQuietMinutes", 0)}
              {number(
                "runnerRefreshMinutes",
                1,
                false,
                poolSettingsLabels.replaceIdleHint,
              )}
            </div>
          </Disclosure>
        )}
        {enabled && (
          <>
            {conflicting && (
              <div>
                <Alert tone="attention">
                  The saved scaling settings changed. Review the current values
                  before reapplying your edits.
                </Alert>
                <ActionButton icon="undo" variant="outline" onClick={reapply}>
                  Reapply my scaling edits
                </ActionButton>
              </div>
            )}
            {incompatible.length > 0 && (
              <div>
                <Alert tone="attention">
                  The selected mode can’t save some of your edits. Switch modes
                  to keep them, or discard the edits for the other mode.
                </Alert>
                <ActionButton
                  icon="delete"
                  variant="outline"
                  onClick={() => {
                    const edits = { ...draft };
                    for (const name of incompatible) delete edits[name];
                    setDraft(edits);
                    message("Review the remaining changes before saving.");
                  }}
                >
                  Discard edits for the other mode
                </ActionButton>
              </div>
            )}
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <ActionButton
                icon="save"
                type="submit"
                variant="default"
                disabled={!hasMode}
              >
                Save scaling
              </ActionButton>
              {status}
            </div>
          </>
        )}
      </form>
    </FormSection>
  );
}

function ScalingPresets({
  current,
  cooldown,
  preview,
  setPreview,
  activityReport,
  activity,
  burstiness,
  idleRate,
  setIdleRate,
  profile,
  reset,
  estimates,
}: {
  current: SettingsView;
  cooldown: number | null | undefined;
  preview: boolean;
  setPreview: (open: boolean) => void;
  activityReport: AnalyticsResponse | undefined;
  activity: { isError: boolean; isFetching: boolean; refetch: () => unknown };
  burstiness: PoolBurstinessSummary | null;
  idleRate: string;
  setIdleRate: (value: string) => void;
  profile: (name: ScalingProfile) => void;
  reset: () => void;
  estimates: ReactNode;
}) {
  const tuned =
    cooldown === null
      ? `${poolSettingsLabels.presetTunedTooltip} Fewer than three quiet gaps in the last day, so this uses ${defaultBalancedMinutes} min.`
      : cooldown === undefined
        ? `${poolSettingsLabels.presetTunedTooltip} Available once the last 24 hours of activity load.`
        : poolSettingsLabels.presetTunedTooltip;
  const presets = [
    {
      id: "economy",
      label: poolSettingsLabels.presetScaleToZero2Min,
      help: poolSettingsLabels.presetScaleToZero2MinTooltip,
      disabled: false,
    },
    {
      id: "balanced",
      label:
        poolSettingsLabels.presetTuned +
        (cooldown !== undefined
          ? " · " + (cooldown ?? defaultBalancedMinutes) + " min"
          : ""),
      help: tuned,
      disabled: cooldown === undefined,
    },
    {
      id: "performance",
      label: poolSettingsLabels.presetKeep1,
      help: poolSettingsLabels.presetKeep1Tooltip,
      disabled: false,
    },
    {
      id: "scheduled",
      label: poolSettingsLabels.presetWorkingHours,
      help: current.schedule
        ? poolSettingsLabels.presetWorkingHoursTooltip
        : poolSettingsLabels.presetWorkingHoursUnavailable,
      disabled: !current.schedule,
    },
  ] as const satisfies readonly {
    id: ScalingProfile;
    label: string;
    help: string;
    disabled: boolean;
  }[];
  return (
    <Disclosure
      aria-label="Quick scaling presets"
      label="Quick scaling presets & last 24 hours"
      help={
        current.schedule
          ? `${poolSettingsLabels.presetsHelp} ${poolSettingsLabels.presetsScheduleHelp}`
          : poolSettingsLabels.presetsHelp
      }
      keepMounted
      open={preview}
      onOpenChange={setPreview}
    >
      <div className="flex flex-wrap items-center gap-2">
        {presets.map(({ id, label, help, disabled }) => (
          <TooltipHint key={id} text={help}>
            <Button disabled={disabled} onClick={() => profile(id)}>
              {label}
            </Button>
          </TooltipHint>
        ))}
        <ActionButton icon="reset" variant="outline" onClick={reset}>
          Reset to saved
        </ActionButton>
      </div>
      {(preview || activityReport !== undefined) &&
        (activity.isError &&
        !activity.isFetching &&
        activityReport === undefined ? (
          <Alert tone="critical">
            Couldn&apos;t load activity for the tuned preset.{" "}
            <ActionButton
              icon="retry"
              variant="outline"
              onClick={() => void activity.refetch()}
            >
              Retry loading activity
            </ActionButton>
          </Alert>
        ) : cooldown === undefined ? (
          <Alert>Loading activity for the tuned preset…</Alert>
        ) : null)}
      {burstiness && (
        <PoolBurstinessCard summary={burstiness} idleRate={idleRate} />
      )}
      <FormField
        label={poolSettingsLabels.idleCostPerHour}
        htmlFor="scaling-idle-cost"
        help={poolSettingsLabels.excludesWaitAndStartup}
      >
        <Input
          id="scaling-idle-cost"
          aria-describedby="scaling-idle-cost-help"
          type="number"
          min="0"
          step="any"
          placeholder="Optional"
          value={idleRate}
          onChange={(e) => setIdleRate(e.target.value)}
        />
      </FormField>
      {estimates}
    </Disclosure>
  );
}

/** The status for a refused save, named by field label, shown next to the section's Save button. */
export async function refusal(
  response: Response,
  section: Setting,
): Promise<Feedback> {
  const { field } = (await response
    .clone()
    .json()
    .catch(() => ({}))) as { field?: string };
  return {
    text: await failure(response, fieldLabels),
    section,
    tone: "error",
    field,
  };
}

export function PoolSettings({
  poolId,
  session,
  onSaved,
  page,
  powerPending,
  canContinue,
}: {
  poolId: string;
  session: EditorSession;
  onSaved: () => void;
  page: PoolSettingsSection;
  powerPending: boolean;
  canContinue: () => boolean;
}) {
  const mounted = useRef(false);
  const active = () => mounted.current;
  const [view, setView] = useState<SettingsView | null>(null);
  const [layoutConfig, setLayoutConfig] = useState<{
    region?: string | undefined;
    additionalRegions?: string[] | undefined;
    runnerResources?: PoolRunnerResources | undefined;
    extraContainers?: PoolExtraContainer[] | undefined;
    podCeiling: PodResourceCeiling;
    maxReplicasPerAppPerRegion?: number | undefined;
  } | null>(null);
  const [status, setStatus] = useState<Feedback>({ text: "Loading settings…" });
  const [retry, setRetry] = useState(false);
  const [pending, setPending] = useState(false);
  const [formKey, setFormKey] = useState(0);
  // The active section unmounts on tab changes. Keep unsaved inputs until fresh settings arrive.
  const [edits, setEdits] = useState<{
    schedule?: ScheduleDraft;
    count?: string;
    operatingMaximum?: string;
    adminCeiling?: string;
  }>({});
  const [draft, setDraft] = useState<Draft>({});
  const [conflicting, setConflicting] = useState<Draft | null>(null);
  const saving = useRef(false);
  const statusTarget = useRef<HTMLDivElement>(null);
  const path = (setting: string) =>
    `/v1/pools/${encodeURIComponent(poolId)}/${setting}`;
  const can = (capability: string) =>
    poolCapabilities(session, poolId).includes(capability);

  async function apply(
    response: Response | null,
    message: Feedback,
    applyingDraft: Draft,
  ): Promise<boolean> {
    if (!response?.ok) return false;
    const data = (await response.json().catch(() => null)) as {
      settings?: SettingsView;
    } | null;
    if (!active()) return true;
    const next = data?.settings;
    if (
      !next ||
      !Number.isSafeInteger(next.policyRevision) ||
      !Array.isArray(next.history)
    )
      return false;
    if (
      view &&
      Object.keys(applyingDraft).length &&
      (view.scalingInvalid !== next.scalingInvalid ||
        JSON.stringify(view.scaling) !== JSON.stringify(next.scaling))
    ) {
      setConflicting({ ...conflicting, ...applyingDraft });
      setDraft({});
    }
    setView(next);
    setEdits({});
    setFormKey((current) => current + 1);
    setRetry(false);
    setStatus(message);
    return true;
  }

  async function load(
    message: Feedback = { text: "" },
    error = "Could not load these settings. Try reloading.",
    applying = draft,
  ) {
    const response = await read(path("settings")).catch(() => null);
    if ((await apply(response, message, applying)) || !active()) return;
    // Reloading is offered at the top, so bring the failure into view there.
    setStatus({ text: error, reveal: message.section !== undefined });
    setRetry(true);
  }

  useEffect(() => {
    mounted.current = true;
    void load();
    void read(path("configuration")).then(
      async (response) => {
        if (!response.ok || !active()) return;
        const data = (await response.json().catch(() => null)) as {
          configuration?: {
            region?: string;
            additionalRegions?: string[];
            runnerResources?: PoolRunnerResources;
            extraContainers?: PoolExtraContainer[];
          };
          podCeiling?: PodResourceCeiling;
          maxReplicasPerAppPerRegion?: number;
        } | null;
        if (!active() || !data?.podCeiling) return;
        setLayoutConfig({
          region: data.configuration?.region,
          additionalRegions: data.configuration?.additionalRegions,
          runnerResources: data.configuration?.runnerResources,
          extraContainers: data.configuration?.extraContainers,
          podCeiling: data.podCeiling,
          maxReplicasPerAppPerRegion: data.maxReplicasPerAppPerRegion,
        });
      },
      () => {},
    );
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!pending && !status.native && (status.section || status.reveal))
      statusTarget.current?.focus();
  }, [status, pending]);

  const save = async (
    setting: Setting,
    payload: Record<string, unknown>,
    revision: Record<string, unknown>,
    following?: CapacityChange,
  ) => {
    if (!active() || saving.current || retry || !canContinue()) return;
    saving.current = true;
    setPending(true);
    setStatus({ text: "Saving…", section: setting });
    try {
      let response = await send(path(setting), session, "PUT", {
        ...payload,
        ...revision,
      }).catch(() => null);
      if (!active()) return;
      if (following && response?.ok) {
        const first = await response.json().catch(() => null);
        if (!active()) return;
        if (!canContinue()) {
          await load({
            text: "First limit saved. Review capacity to finish.",
            tone: "warning",
          });
          return;
        }
        const fresh = first?.settings?.policyRevision;
        const next = Number.isSafeInteger(fresh)
          ? await send(path(following.setting), session, "PUT", {
              ...following.payload,
              revision: fresh,
            }).catch(() => null)
          : null;
        if (!active()) return;
        if (!next?.ok) {
          const reason = next
            ? await failure(next, fieldLabels)
            : "Check the latest values.";
          await load(
            {
              text: `Only the first limit was confirmed. ${reason}`,
              tone: "warning",
            },
            "One limit saved. Reload to check both limits.",
          );
          return;
        }
        response = next;
      }
      if (!response) {
        setStatus({
          text: "MagicKites didn't confirm the save. Reload settings before trying again.",
          reveal: true,
        });
        setRetry(true);
        return;
      }
      if (response.status === 409) {
        setStatus({
          text: "The save failed because these settings changed. Reloading…",
          section: setting,
        });
        await load(
          {
            text: "Your changes were not saved. The latest settings are shown. Review them before saving again.",
            section: setting,
            tone: "warning",
          },
          "Your changes were not saved, and the latest settings could not be loaded. Try reloading.",
        );
        return;
      }
      if (!response.ok) {
        setStatus(await refusal(response, setting));
        return;
      }
      const applying = setting === "scaling-policy" ? {} : draft;
      if (setting === "scaling-policy") {
        setDraft({});
        setConflicting(null);
      }
      const saved = { text: "Saved.", section: setting };
      if (!(await apply(response, saved, applying)) && active()) {
        await load(
          saved,
          "The change was saved, but fresh settings could not be loaded. Try reloading.",
          applying,
        );
      }
      if (active()) onSaved();
    } finally {
      saving.current = false;
      if (active()) setPending(false);
    }
  };

  async function reload() {
    if (saving.current) return;
    saving.current = true;
    setPending(true);
    setStatus({ text: "Reloading settings…" });
    try {
      await load();
    } finally {
      saving.current = false;
      if (active()) setPending(false);
    }
  }

  const notify =
    (section: Setting): Message =>
    (text, tone, field, native) =>
      setStatus({ text, section, tone, field, native });
  // The browser's refusal follows the field as it's edited: updated while still invalid, gone once valid.
  const recheck =
    (section: Setting): Recheck =>
    ({ target }, rename = {}) => {
      if (!(
        target instanceof HTMLInputElement ||
        target instanceof HTMLSelectElement
      ))
        return;
      const field = rename[target.name] ?? target.name;
      const { valid } = target.validity;
      const text = labelled(field, target.validationMessage);
      setStatus((shown) =>
        !shown.native || shown.section !== section || shown.field !== field
          ? shown
          : valid
            ? { text: "" }
            : { ...shown, text },
      );
    };
  const busy = pending || powerPending;
  // A refused save marks the field it names, beside the status that explains it.
  const invalid = (section: Setting) =>
    !busy && status.section === section && status.tone === "error"
      ? (status.field ?? "")
      : undefined;
  const statusFor = (section: Setting) => (
    <SaveStatus
      feedback={status}
      section={section}
      pending={busy}
      target={statusTarget}
    />
  );
  const routingBackend = view?.routingBackend;
  const canRoute =
    isInstallationAdmin(session) &&
    (routingBackend === "github" || routingBackend === "shared");
  const hrefFor = (settingsSection: PoolSettingsSection) =>
    dashboardHref({
      section: "pools",
      poolId,
      subpage: "settings",
      settingsSection,
    });
  const navigate = (next: PoolSettingsSection) => {
    window.location.hash = hrefFor(next);
  };
  const showTabs = page !== "routing" || canRoute;
  const editLimit = can("set-operating-limit");
  const editCeiling = can("set-capacity-ceiling");
  const capacityStatus =
    status.section === "ceiling" ? "ceiling" : "operating-limit";
  return (
    <PageShell header={<PageHeader as="h2" title="Settings" />}>
      {showTabs && (
        <TabBar
          tabs={poolSettingsSections.filter(
            (tab) => tab.id !== "routing" || canRoute,
          )}
          activeTab={page}
          onSelectTab={navigate}
          hrefFor={hrefFor}
          idPrefix="pool-settings"
          ariaLabel="Pool settings"
        />
      )}
      {!status.section && status.text && (
        <div role="status" ref={statusTarget} tabIndex={-1}>
          <Alert
            tone={
              retry
                ? "critical"
                : status.tone === "warning"
                  ? "attention"
                  : "info"
            }
            actions={
              retry && (
                <Button
                  variant="outline"
                  onClick={() => void reload()}
                  disabled={busy}
                >
                  Reload settings
                </Button>
              )
            }
          >
            {status.text}
          </Alert>
        </div>
      )}
      {view && (
        <div
          inert={busy || retry}
          key={formKey}
          id={`pool-settings-panel-${page}`}
          role={showTabs ? "tabpanel" : undefined}
          aria-labelledby={showTabs ? `pool-settings-tab-${page}` : undefined}
          className="grid min-w-0 gap-4"
        >
          {page === "routing" &&
            (canRoute && isInstallationAdmin(session) ? (
              <GitHubApp
                session={session}
                onlyPool={{ poolId, routingBackend }}
              />
            ) : (
              <UnavailableState
                message="Routing requires a GitHub pool and installation admin access."
                actionLabel="Scaling"
                actionHref={hrefFor("scaling")}
              />
            ))}
          {page === "scaling" && (
            <Scaling
              current={view}
              draft={draft}
              setDraft={setDraft}
              conflicting={conflicting}
              reapply={() => {
                setDraft({ ...conflicting, ...draft });
                setConflicting(null);
                setStatus({
                  text: "Review your reapplied edits before saving.",
                  section: "scaling-policy",
                });
              }}
              enabled={can("edit-scaling-policy")}
              save={save}
              message={notify("scaling-policy")}
              status={statusFor("scaling-policy")}
              invalid={invalid("scaling-policy")}
              recheck={recheck("scaling-policy")}
              onOpenCapacity={
                can("set-operating-limit") || can("set-capacity-ceiling")
                  ? () => navigate("capacity")
                  : undefined
              }
            />
          )}
          {page === "schedule" && (
            <>
              <Alert>
                {describeAvailability(view, (at) =>
                  dateTime.format(new Date(at)),
                )}
              </Alert>
              {!view.scaling && (
                <UnavailableState
                  message="Save scaling settings before scheduling runners."
                  actionLabel="Go to Scaling"
                  actionHref={hrefFor("scaling")}
                />
              )}
              <Schedule
                draft={edits.schedule}
                onDraft={(schedule) => setEdits({ ...edits, schedule })}
                current={view}
                enabled={can("edit-schedule") && view.scaling !== null}
                save={save}
                message={notify("schedule")}
                status={statusFor("schedule")}
                invalid={invalid("schedule")}
                recheck={recheck("schedule")}
              />
              {can("set-manual-override") && (
                <Override
                  current={view}
                  count={edits.count}
                  onCountChange={(count) => setEdits({ ...edits, count })}
                  save={save}
                  message={notify("override")}
                  invalid={invalid("override")}
                  status={statusFor("override")}
                  reporting={status.section === "override"}
                />
              )}
            </>
          )}
          {page === "capacity" && (
            <FormSection title="Capacity">
              <form
                className="grid min-w-0 gap-4"
                onInvalid={(event) =>
                  reportInvalid(
                    event,
                    notify(
                      event.target instanceof HTMLInputElement &&
                        event.target.name === "adminCeiling"
                        ? "ceiling"
                        : "operating-limit",
                    ),
                  )
                }
                onInput={recheck(capacityStatus)}
                onSubmit={(event) => {
                  const { data } = formFields(event);
                  const changes = capacityChanges(view, data);
                  if (typeof changes === "string")
                    return notify("operating-limit")(changes, "error");
                  const [first, second] = changes;
                  if (!first)
                    return notify("operating-limit")("No changes to save.");
                  void save(
                    first.setting,
                    first.payload,
                    { revision: view.policyRevision },
                    second,
                  );
                }}
              >
                <div className={formGridClasses}>
                  <NumberField
                    label="Maximum runners right now"
                    hint={`The day-to-day limit cannot exceed Maximum runners (${edits.adminCeiling || (view.adminCeiling ?? "not set")}).`}
                    name="operatingMaximum"
                    value={
                      edits.operatingMaximum ?? view.operatingMaximum ?? ""
                    }
                    onChange={(event) =>
                      setEdits({
                        ...edits,
                        operatingMaximum: event.target.value,
                      })
                    }
                    required={view.operatingMaximum !== null}
                    disabled={!editLimit}
                    aria-invalid={invalid("operating-limit") !== undefined}
                  />
                  {editCeiling && (
                    <NumberField
                      label="Maximum runners"
                      hint="Lowering this limit caps active runners without changing saved scaling settings."
                      name="adminCeiling"
                      max={1000}
                      value={edits.adminCeiling ?? view.adminCeiling ?? ""}
                      onChange={(event) =>
                        setEdits({ ...edits, adminCeiling: event.target.value })
                      }
                      required={view.adminCeiling !== null}
                      aria-invalid={invalid("ceiling") !== undefined}
                    />
                  )}
                </div>
                {layoutConfig && (
                  <RunnerPackingPreview
                    routingBackend={routingBackend ?? "buildkite"}
                    runnerCount={view.effectiveOperatingMaximum}
                    runnerLimits={layoutConfig.runnerResources?.limits}
                    extraContainers={layoutConfig.extraContainers}
                    region={layoutConfig.region}
                    additionalRegions={layoutConfig.additionalRegions}
                    ceiling={layoutConfig.podCeiling}
                    maxReplicasPerAppPerRegion={
                      layoutConfig.maxReplicasPerAppPerRegion
                    }
                    maxRunnersPerPod={
                      layoutConfig.runnerResources?.maxRunnersPerPod
                    }
                  />
                )}
                {(editLimit || editCeiling) && (
                  <div className="flex flex-wrap gap-2">
                    <ActionButton type="submit" icon="save">
                      Save capacity
                    </ActionButton>
                    {statusFor(capacityStatus)}
                  </div>
                )}
              </form>
            </FormSection>
          )}
          {view.history.length > 0 && page !== "routing" && (
            <TechnicalDetails label="Recent settings changes">
              <ul>
                {view.history.slice(0, 5).map((event, index) => (
                  <li key={index}>
                    {dateTime.format(new Date(event.occurredAt))}:{" "}
                    {event.kind.replace(/[-_]+/g, " ")} changed by {event.actor}
                  </li>
                ))}
              </ul>
            </TechnicalDetails>
          )}
        </div>
      )}
    </PageShell>
  );
}
