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
import { DialogHeading, openDialog } from "./dialog-view.tsx";
import type { FleetResponse } from "./fleet-model.ts";
import {
  PoolPowerFeedback,
  PoolPowerSwitch,
  type PoolPowerState,
  type PoolPowerTarget,
  type PowerControls,
} from "./fleet-view.tsx";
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
  formatDurationMinutes,
  minutesToTime,
  policyFromFields,
  queueScalingHint,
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
import { ActionButton, IconButton } from "./ui/icon-button.tsx";
import {
  DEFAULT_RUNNER_IMAGE_VARIANT,
  type PodResourceCeiling,
  type PoolExtraContainer,
  type PoolRunnerResources,
  type RunnerImageVariantId,
} from "../../packages/control/store/runner-resources.ts";
import { RunnerPackingPreview } from "./runner-packing-preview.tsx";
import { RunnerImageVariantPicker } from "./runner-image-variant.tsx";

const dateTime = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});
const weekdayNames = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const heading = "settings-heading";
type Setting =
  | "schedule"
  | "override"
  | "operating-limit"
  | "scaling-policy"
  | "ceiling"
  | "configuration";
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
  imageVariant: "Runner image variant",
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
  const hintId = hint ? `${controlId}-hint` : undefined;
  return (
    <div className="field">
      <label htmlFor={controlId}>{label}</label>
      <input
        id={controlId}
        type="number"
        min={min}
        step={1}
        required={required}
        aria-describedby={hintId}
        {...input}
      />
      {hintId && (
        <p className="muted field-hint" id={hintId}>
          {hint}
        </p>
      )}
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="dialog-section">
      <h3>{title}</h3>
      {children}
    </section>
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
  target: RefObject<HTMLParagraphElement | null>;
}) {
  const shown = feedback.section === section;
  return (
    <p
      className="notice"
      role="status"
      tabIndex={-1}
      ref={shown ? target : undefined}
      data-tone={shown ? (pending ? "loading" : feedback.tone) : undefined}
    >
      {shown ? feedback.text : ""}
    </p>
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

export function Schedule({
  current,
  enabled,
  save,
  message,
  status,
  invalid,
  recheck,
}: {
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
    <p className="muted">
      Without a schedule, this pool is open at all hours unless stopped.
    </p>
  );
  if (!schedule && !enabled)
    return <Section title="Schedule">{availability}</Section>;
  return (
    <Section title={schedule ? "Schedule" : "Set working hours"}>
      {availability}
      <form
        className="settings-form"
        onSubmit={(event) => {
          const { value, data } = formFields(event);
          if (!enabled) return;
          const result = scheduleFromFields({
            timeZone: value("timeZone"),
            weekdays: data.getAll("weekday").map(Number),
            start: value("start"),
            end: value("end"),
            openingTarget: value("openingTarget"),
          });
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
        onInput={(event) => recheck(event, rename)}
      >
        <label className="field">
          Time zone
          <input
            name="timeZone"
            list={
              supportedTimeZones.length ? "magickites-timezones" : undefined
            }
            disabled={!enabled}
            aria-invalid={flag("timeZone")}
            defaultValue={
              schedule?.timeZone ??
              Intl.DateTimeFormat().resolvedOptions().timeZone
            }
          />
          {supportedTimeZones.length > 0 && (
            <datalist id="magickites-timezones">
              {supportedTimeZones.map((tz) => (
                <option key={tz} value={tz} />
              ))}
            </datalist>
          )}
          <span className="muted field-hint">
            {poolSettingsLabels.timeZoneHint}
          </span>
        </label>
        <fieldset className="weekdays">
          <legend>Working days</legend>
          {weekdayNames.map((name, index) => (
            <label key={name}>
              <input
                name="weekday"
                type="checkbox"
                value={index + 1}
                disabled={!enabled}
                defaultChecked={
                  schedule ? schedule.weekdays.includes(index + 1) : index < 5
                }
              />
              {name}
            </label>
          ))}
        </fieldset>
        <div className="form-grid">
          <label className="field">
            Opens
            <input
              type="time"
              name="start"
              disabled={!enabled}
              aria-invalid={flag("startMinute")}
              defaultValue={minutesToTime(schedule?.startMinute ?? 480)}
            />
          </label>
          <label className="field">
            Closes
            <input
              type="time"
              name="end"
              disabled={!enabled}
              aria-invalid={flag("endMinute")}
              defaultValue={minutesToTime(schedule?.endMinute ?? 1080)}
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
          defaultValue={schedule?.openingTarget ?? 1}
        />
        {enabled && (
          <div className="form-footer">
            <ActionButton icon="save" variant="default" type="submit">
              Save schedule
            </ActionButton>
            {schedule && (
              <IconButton
                icon="power"
                size="card"
                label="Turn schedule off"
                tooltip="Turn schedule off"
                onClick={() =>
                  void save("schedule", { schedule: null }, { settingsVersion })
                }
              />
            )}
            {status}
          </div>
        )}
      </form>
    </Section>
  );
}

export function Override({
  current,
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
  invalid?: string | undefined;
}) {
  const [count, setCount] = useState(String(current.override?.count ?? ""));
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
      <Section title="Start or stop">
        <div className="settings-actions">
          {stopped && (
            <IconButton
              icon="reset"
              size="card"
              label="Clear stop override"
              tooltip="Clear stop override"
              onClick={() => set(null)}
            />
          )}
          {status}
        </div>
      </Section>
    ) : null;
  return (
    <Section title="Start or stop">
      <div className="settings-actions">
        <NumberField
          label="Runners while started (optional)"
          name="count"
          value={count}
          onChange={(event) => setCount(event.target.value)}
          min={1}
          required={false}
          aria-invalid={invalid === "count" || undefined}
        />
        <div className="icon-group icon-group-card">
          <IconButton
            icon="start"
            size="card"
            tone="primary"
            label="Start now"
            tooltip="Start now"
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
          />
          <IconButton
            icon="stop"
            size="card"
            tone="danger"
            label="Stop now"
            tooltip="Stop now"
            onClick={() => {
              if (!window.confirm("Stop all runners in this pool now?")) return;
              set({ kind: "stop" });
            }}
          />
          <IconButton
            icon="clock"
            size="card"
            label="Follow the schedule"
            tooltip="Follow the schedule"
            onClick={() => set(null)}
          />
        </div>
        {status}
      </div>
    </Section>
  );
}

function CapacityField({
  label,
  button,
  hint,
  enabled,
  value,
  onSave,
  status,
  invalid,
  message,
  recheck,
}: {
  label: string;
  button: string;
  hint: string;
  enabled: boolean;
  value: number | null;
  onSave: (text: string) => void;
  status: ReactNode;
  invalid?: boolean;
  message: Message;
  recheck: Recheck;
}) {
  return (
    <form
      className="settings-form"
      onSubmit={(event) => {
        const { value } = formFields(event);
        if (enabled) onSave(value("capacity"));
      }}
      onInvalid={(event) => reportInvalid(event, message)}
      onInput={(event) => recheck(event)}
    >
      <NumberField
        label={label}
        name="capacity"
        hint={hint}
        disabled={!enabled}
        defaultValue={value ?? ""}
        aria-invalid={invalid || undefined}
      />
      {enabled && (
        <div className="form-footer">
          <ActionButton icon="save" type="submit" variant="default">
            {button}
          </ActionButton>
          {status}
        </div>
      )}
    </form>
  );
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
  const usd = (n: number) =>
    n.toLocaleString(undefined, {
      style: "currency",
      currency: "USD",
      maximumFractionDigits: 2,
    });
  const bursty =
    estimate !== null && summary.activePercent <= 50 && estimate >= 4;
  const badge =
    estimate === null
      ? { tone: "inactive", label: poolSettingsLabels.notEnoughHistory }
      : bursty
        ? { tone: "good", label: poolSettingsLabels.goodFitScaleToZero }
        : summary.activePercent >= 80
          ? { tone: "active", label: poolSettingsLabels.steadyWorkload }
          : { tone: "active", label: poolSettingsLabels.mixedWorkload };

  return (
    <div
      className="mt-2 grid gap-2 rounded-md border border-[var(--border)] bg-[var(--surface)] p-3"
      aria-label={poolSettingsLabels.last24Hours}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong className="text-sm">{poolSettingsLabels.last24Hours}</strong>
        <span className={`badge ${badge.tone}`}>{badge.label}</span>
      </div>
      <dl className="stat-tiles">
        <div>
          <dt>{poolSettingsLabels.activePeriods}</dt>
          <dd>
            {summary.activePercent}%
            <small>
              {summary.activeBuckets} of {summary.measuredBuckets} periods busy
            </small>
          </dd>
        </div>
        <div>
          <dt>{poolSettingsLabels.longestNoJobs}</dt>
          <dd>
            {formatDurationMinutes(summary.longestIdleGapMinutes)}
            <small>Longest quiet stretch</small>
          </dd>
        </div>
        <div>
          <dt>{poolSettingsLabels.busySpells}</dt>
          <dd>
            {summary.burstCount}
            <small>
              {summary.peakBusy > 0
                ? `Peak ${summary.peakBusy} busy`
                : "No busy periods yet"}
            </small>
          </dd>
        </div>
        <div>
          <dt>{poolSettingsLabels.idleHoursSavedPerDay}</dt>
          <dd>
            {estimate !== null ? `${estimate} h` : "—"}
            <small>
              {estimate !== null ? (
                <>
                  {poolSettingsLabels.scaleToZeroVsAlwaysOn} (
                  {summary.baselineRunners}{" "}
                  {summary.baselineRunners === 1 ? "runner" : "runners"})
                  {dailyUsd !== null
                    ? ` · ~${usd(dailyUsd)}/day (${usd(dailyUsd * 30)}/mo)`
                    : ""}
                </>
              ) : (
                `Needs at least 12 hours of history (${summary.observedHours} h so far)`
              )}
            </small>
          </dd>
        </div>
      </dl>
      {estimate === null ? (
        <p className="muted text-xs">
          {summary.observedHours} h of history so far; daily savings estimates
          appear once at least 12 hours of activity is recorded.
        </p>
      ) : (
        summary.observedHours < 23.5 && (
          <p className="muted text-xs">
            Estimated for 24 hours from {summary.observedHours} h of history;
            doesn&apos;t include runner startup time.
          </p>
        )
      )}
    </div>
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
    <dl className="scaling-limits" aria-label="Runner limits">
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
        <div className="scaling-limits-action">
          <IconButton
            icon="edit"
            size="row"
            tone="ghost"
            label="Edit limits"
            tooltip="Edit limits"
            onClick={onOpenCapacity}
          />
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
  const advancedFields = useRef<HTMLDetailsElement>(null);
  const advancedDraft =
    draft.shutdownQuietMinutes !== undefined ||
    draft.runnerRefreshMinutes !== undefined;
  useEffect(() => {
    if (advancedDraft && advancedFields.current)
      advancedFields.current.open = true;
  }, [advancedDraft]);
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
    const usd = (n: number) =>
      n.toLocaleString(undefined, {
        style: "currency",
        currency: "USD",
        maximumFractionDigits: 4,
      });
    return (
      <p role="status">
        {label} · {count}
        {idleRate &&
          rate >= 0 &&
          Number.isFinite(cost100) &&
          ` · ${usd(cost100)} per 100 idle hours (~${usd(costMonth)}/mo at 24/7)`}
      </p>
    );
  }
  return (
    <Section title="Scaling">
      <form
        className="settings-form"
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
            advancedFields.current.open = true;
          reportInvalid(event, message);
        }}
        onInput={(event) => recheck(event)}
      >
        <div className="form-grid">
          <label className="field">
            Mode
            <select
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
            </select>
          </label>
          {!hasMode ? (
            <div className="field scaling-unconfigured">
              <span>Runners</span>
              <p className="muted field-hint">
                {current.scalingInvalid
                  ? "Saved scaling settings aren't valid. Choose a mode to replace them."
                  : "Choose a scaling mode to set up runners."}
              </p>
            </div>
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
        {values.mode === "queue" && (
          <p className="form-help">
            {queueScalingHint(current.routingBackend)}
          </p>
        )}
        {clamps.length > 0 && (
          <div className="notice scaling-clamps" data-tone="warning">
            <p>{poolSettingsLabels.limitsAppliedNotice}</p>
            {clamps.map((line, index) => (
              <p key={index}>{line}</p>
            ))}
          </div>
        )}
        {(hasMode || advancedDraft) && (
          <details className="advanced-settings" ref={advancedFields}>
            <summary>Advanced scaling</summary>
            <div className="form-grid">
              {number("shutdownQuietMinutes", 0)}
              {number(
                "runnerRefreshMinutes",
                1,
                false,
                poolSettingsLabels.replaceIdleHint,
              )}
            </div>
          </details>
        )}
        {enabled && (
          <>
            {conflicting && (
              <div>
                <p className="notice" data-tone="warning">
                  The saved scaling settings changed. Review the current values
                  before reapplying your edits.
                </p>
                <ActionButton icon="undo" variant="outline" onClick={reapply}>
                  Reapply my scaling edits
                </ActionButton>
              </div>
            )}
            {incompatible.length > 0 && (
              <div>
                <p className="notice" data-tone="warning">
                  The selected mode can’t save some of your edits. Switch modes
                  to keep them, or discard the edits for the other mode.
                </p>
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
            <div className="form-footer">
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
      {enabled && maximum > 0 && (
        <details
          className="profile-preview"
          open={preview}
          onToggle={(event) => setPreview(event.currentTarget.open)}
        >
          <summary>Quick scaling presets &amp; last 24 hours</summary>
          <p className="muted">
            Pick a preset to fill the scaling form above.{" "}
            {poolSettingsLabels.presetScaleToZero2Min} saves the most on
            Bunny.net.
          </p>
          <div className="profile-choices">
            <ActionButton
              icon="apply"
              variant="outline"
              onClick={() => profile("economy")}
              tooltip={poolSettingsLabels.presetScaleToZero2MinTooltip}
            >
              {poolSettingsLabels.presetScaleToZero2Min}
            </ActionButton>
            <ActionButton
              icon="apply"
              variant="outline"
              disabled={cooldown === undefined}
              onClick={() => profile("balanced")}
              tooltip={poolSettingsLabels.presetTunedTooltip}
            >
              {poolSettingsLabels.presetTuned}
              {cooldown !== undefined &&
                " · " + (cooldown ?? defaultBalancedMinutes) + " min"}
            </ActionButton>
            <ActionButton
              icon="apply"
              variant="outline"
              onClick={() => profile("performance")}
              tooltip={poolSettingsLabels.presetKeep1Tooltip}
            >
              {poolSettingsLabels.presetKeep1}
            </ActionButton>
            <ActionButton
              icon="apply"
              variant="outline"
              disabled={!current.schedule}
              onClick={() => profile("scheduled")}
              tooltip={poolSettingsLabels.presetWorkingHoursTooltip}
            >
              {poolSettingsLabels.presetWorkingHours}
            </ActionButton>
            <IconButton
              icon="reset"
              size="card"
              label="Reset to saved"
              tooltip="Reset to saved"
              onClick={() => setDraft({})}
            />
          </div>
          {(preview || activityReport !== undefined) &&
            (activity.isError &&
            !activity.isFetching &&
            activityReport === undefined ? (
              <p role="alert">
                Couldn&apos;t load activity for the tuned preset.{" "}
                <IconButton
                  icon="retry"
                  size="row"
                  label="Retry loading activity"
                  tooltip="Retry"
                  onClick={() => void activity.refetch()}
                />
              </p>
            ) : cooldown === undefined ? (
              <p role="status">Loading activity for the tuned preset…</p>
            ) : (
              <p className="muted">
                {cooldown === null
                  ? "Fewer than three quiet gaps in the last day, so this defaults to 10 min."
                  : "Uses the gaps between busy spells in the last 24 hours."}
              </p>
            ))}
          {burstiness && (
            <PoolBurstinessCard summary={burstiness} idleRate={idleRate} />
          )}
          <p className="muted">
            {current.schedule
              ? "Working hours uses your opening runner count. All presets respect your saved hours."
              : "Set working hours under Schedule to enable Working hours."}{" "}
            Edit any field to customize.
          </p>
          <label className="field">
            {poolSettingsLabels.idleCostPerHour}
            <input
              type="number"
              min="0"
              step="any"
              placeholder="Optional"
              value={idleRate}
              onChange={(e) => setIdleRate(e.target.value)}
            />
          </label>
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
          <p className="muted">{poolSettingsLabels.excludesWaitAndStartup}</p>
        </details>
      )}
    </Section>
  );
}

export function resolveSelectedImageVariant(
  draft: {
    revision: number;
    saved: RunnerImageVariantId;
    value: RunnerImageVariantId;
  } | null,
  current: Pick<SettingsView, "revision" | "imageVariant">,
): { saved: RunnerImageVariantId; selected: RunnerImageVariantId } {
  const saved: RunnerImageVariantId =
    current.imageVariant ?? DEFAULT_RUNNER_IMAGE_VARIANT;
  const selected =
    draft && draft.revision === current.revision && draft.saved === saved
      ? draft.value
      : saved;
  return { saved, selected };
}

export function ImageVariantSection({
  current,
  enabled,
  save,
  status,
  invalid,
}: {
  current: Pick<SettingsView, "revision" | "imageVariant">;
  enabled: boolean;
  save: Save;
  status: ReactNode;
  invalid?: string | undefined;
}) {
  const [draft, setDraft] = useState<{
    revision: number;
    saved: RunnerImageVariantId;
    value: RunnerImageVariantId;
  } | null>(null);
  const { saved, selected } = resolveSelectedImageVariant(draft, current);
  useEffect(() => {
    setDraft((prev) =>
      prev && (prev.revision !== current.revision || prev.saved !== saved)
        ? null
        : prev,
    );
  }, [current.revision, saved]);
  return (
    <Section title="Runner image">
      <p className="muted">
        Choose which toolchain image new runners start from. Stop the pool and
        wait for all runners to finish before saving a different variant.
      </p>
      <form
        className="settings-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (!enabled || selected === saved) return;
          void save(
            "configuration",
            {
              imageVariant:
                selected === DEFAULT_RUNNER_IMAGE_VARIANT ? null : selected,
            },
            { revision: current.revision },
          );
        }}
      >
        <RunnerImageVariantPicker
          id="pool-settings-imageVariant"
          value={selected}
          disabled={!enabled}
          error={
            invalid === "imageVariant"
              ? "Choose a supported runner image variant."
              : undefined
          }
          onChange={(value) =>
            setDraft({ revision: current.revision, saved, value })
          }
        />
        {enabled && (
          <div className="form-footer">
            <ActionButton
              icon="save"
              type="submit"
              variant="default"
              disabled={selected === saved}
            >
              Save image variant
            </ActionButton>
            {status}
          </div>
        )}
      </form>
    </Section>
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

export interface PoolPowerSnapshot {
  poolName?: string | undefined;
  power?: PoolPowerState | undefined;
  change?: { pending: boolean; message: string } | undefined;
  gates?: FleetResponse["runnerActions"] | undefined;
}

export interface PoolPowerBridge {
  subscribe: (listener: () => void) => () => void;
  snapshot: () => PoolPowerSnapshot;
  toggle: (
    target: PoolPowerTarget,
    off: boolean,
    revision: number,
  ) => Promise<boolean>;
}

export interface PoolSettingsOptions {
  poolName?: string;
  power?: PoolPowerBridge;
}

export function PoolSettingsHeader({
  view,
  poolName,
  livePower,
  powerControls,
}: {
  view: SettingsView;
  poolName?: string | undefined;
  livePower?: PoolPowerState | undefined;
  powerControls?: PowerControls<PoolPowerTarget> | undefined;
}) {
  const powerOff = livePower
    ? livePower.off
    : typeof view.powerOff === "boolean"
      ? view.powerOff
      : undefined;
  const powerTarget: PoolPowerTarget | null =
    powerOff !== undefined
      ? {
          id: view.poolId,
          name: poolName ?? view.poolId,
          revision: view.revision,
          power: {
            off: powerOff,
            remaining: powerOff ? (livePower?.remaining ?? 0) : 0,
          },
        }
      : null;
  const powerMessage = powerControls?.changes.get(view.poolId)?.message ?? "";
  return (
    <>
      <div className="pool-settings-bar">
        <div className="pool-settings-availability">
          <span className="pool-settings-label">Availability</span>
          <span>
            {describeAvailability(view, (at) => dateTime.format(new Date(at)))}
          </span>
        </div>
        {powerTarget && (
          <div className="pool-settings-power">
            <span className="pool-settings-label">Pool power</span>
            <PoolPowerSwitch pool={powerTarget} controls={powerControls} />
          </div>
        )}
      </div>
      {powerTarget && (
        <PoolPowerFeedback pool={powerTarget} controls={powerControls} />
      )}
      {powerOff && !powerMessage && (
        <p className="muted pool-settings-note">
          This pool is off. Saved settings apply when it is turned on.
        </p>
      )}
    </>
  );
}

function PoolSettings({
  poolId,
  session,
  onSaved,
  active,
  dismiss,
  options,
}: {
  poolId: string;
  session: EditorSession;
  onSaved: () => void;
  active: () => boolean;
  dismiss: () => void;
  options?: PoolSettingsOptions | undefined;
}) {
  const [view, setView] = useState<SettingsView | null>(null);
  const [layoutConfig, setLayoutConfig] = useState<{
    region?: string | undefined;
    runnerResources?: PoolRunnerResources | undefined;
    extraContainers?: PoolExtraContainer[] | undefined;
    podCeiling: PodResourceCeiling;
    maxReplicasPerAppPerRegion?: number | undefined;
  } | null>(null);
  const [status, setStatus] = useState<Feedback>({ text: "Loading settings…" });
  const [retry, setRetry] = useState(false);
  const [pending, setPending] = useState(false);
  const [powerSnapshot, setPowerSnapshot] = useState<PoolPowerSnapshot | null>(
    () => options?.power?.snapshot() ?? null,
  );
  const [page, setPage] = useState<
    "Scaling" | "Schedule" | "Capacity" | "Image" | "Routing"
  >("Scaling");
  const [routingOpened, setRoutingOpened] = useState(false);
  const [formKey, setFormKey] = useState(0);
  const [draft, setDraft] = useState<Draft>({});
  const [conflicting, setConflicting] = useState<Draft | null>(null);
  const saving = useRef(false);
  const statusTarget = useRef<HTMLParagraphElement>(null);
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
    void load();
    void read(path("configuration")).then(
      async (response) => {
        if (!response.ok || !active()) return;
        const data = (await response.json().catch(() => null)) as {
          configuration?: {
            region?: string;
            runnerResources?: PoolRunnerResources;
            extraContainers?: PoolExtraContainer[];
          };
          podCeiling?: PodResourceCeiling;
          maxReplicasPerAppPerRegion?: number;
        } | null;
        if (!active() || !data?.podCeiling) return;
        setLayoutConfig({
          region: data.configuration?.region,
          runnerResources: data.configuration?.runnerResources,
          extraContainers: data.configuration?.extraContainers,
          podCeiling: data.podCeiling,
          maxReplicasPerAppPerRegion: data.maxReplicasPerAppPerRegion,
        });
      },
      () => {},
    );
  }, []);
  useEffect(() => {
    const bridge = options?.power;
    if (!bridge) return;
    setPowerSnapshot(bridge.snapshot());
    return bridge.subscribe(() => setPowerSnapshot(bridge.snapshot()));
  }, [options?.power]);
  // A save's result can be far from the top of a long dialog, so move to it once the save ends.
  useEffect(() => {
    if (!pending && !status.native && (status.section || status.reveal))
      statusTarget.current?.focus();
  }, [status, pending]);

  const save: Save = async (setting, payload, revision) => {
    if (!active() || saving.current || retry) return;
    saving.current = true;
    setPending(true);
    setStatus({ text: "Saving…", section: setting });
    try {
      const response = await send(path(setting), session, "PUT", {
        ...payload,
        ...revision,
      }).catch(() => null);
      if (!active()) return;
      if (!response) {
        setStatus({
          text: "MagicKites didn't confirm the save. Reload settings before trying again.",
          reveal: true,
        });
        setRetry(true);
        return;
      }
      if (response.status === 409) {
        const problem = (await response
          .clone()
          .json()
          .catch(() => null)) as { error?: string } | null;
        if (
          setting === "configuration" &&
          problem?.error &&
          problem.error !== "revision-conflict"
        ) {
          setStatus(await refusal(response, setting));
          return;
        }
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

  async function togglePower(
    target: PoolPowerTarget,
    off: boolean,
    revision: number,
  ) {
    const bridge = options?.power;
    if (!bridge || !active() || saving.current || retry) return;
    saving.current = true;
    setPending(true);
    try {
      const shouldReload = await bridge.toggle(target, off, revision);
      if (!active()) return;
      if (shouldReload) {
        await load(
          { text: "" },
          "The pool changed, and fresh settings could not be loaded. Try reloading.",
        );
      }
    } finally {
      saving.current = false;
      if (active()) setPending(false);
    }
  }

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

  const numberSave =
    (name: Setting, field: string, revision: number, wording: string) =>
    (text: string) => {
      const value = wholeNumber(text);
      if (value === null)
        setStatus({
          text: `Enter the ${wording} as a whole number.`,
          section: name,
          tone: "error",
        });
      else void save(name, { [field]: value }, { revision });
    };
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
  const busy = pending || powerSnapshot?.change?.pending === true;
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
  const powerChanges = new Map<string, { pending: boolean; message: string }>();
  if (powerSnapshot?.change) powerChanges.set(poolId, powerSnapshot.change);
  const powerControls: PowerControls<PoolPowerTarget> = {
    changes: powerChanges,
    allowed: (off) =>
      Boolean(options?.power) && can(off ? "start-pool" : "stop-pool"),
    change: (target, off, revision) => {
      void togglePower(target, off, revision);
    },
    gates: powerSnapshot?.gates,
  };
  const hasPendingDraft = Object.keys(draft).length > 0;
  return (
    <>
      <DialogHeading id={heading} close={dismiss} disabled={busy}>
        Pool settings · {poolId}
      </DialogHeading>
      <p
        className="notice"
        role="status"
        tabIndex={-1}
        ref={status.section ? undefined : statusTarget}
        data-tone={retry ? "error" : busy || !view ? "loading" : status.tone}
      >
        {status.section ? "" : status.text}
      </p>
      {retry && !busy && (
        <IconButton
          icon="refresh"
          size="card"
          label="Reload settings"
          tooltip="Reload settings"
          onClick={() => void reload()}
        />
      )}
      {view && (
        <div
          inert={busy || retry}
          key={formKey}
          data-dirty={hasPendingDraft ? "true" : undefined}
          data-busy={busy ? "true" : undefined}
        >
          <PoolSettingsHeader
            view={view}
            poolName={powerSnapshot?.poolName ?? options?.poolName}
            livePower={powerSnapshot?.power}
            powerControls={powerControls}
          />
          {!can("edit-schedule") && !can("edit-scaling-policy") && (
            <p className="muted pool-settings-note">
              Your role can view these settings but not change them.
            </p>
          )}
          <div
            className="settings-pages"
            role="group"
            aria-label="Pool settings sections"
          >
            {(["Scaling", "Schedule", "Capacity", "Image"] as const).map(
              (name) => (
                <Button
                  key={name}
                  aria-pressed={page === name}
                  onClick={() => setPage(name)}
                >
                  {name}
                  {name === "Scaling" && Object.keys(draft).length > 0
                    ? " •"
                    : ""}
                </Button>
              ),
            )}
            {(view.routingBackend === "github" ||
              view.routingBackend === "shared") &&
              isInstallationAdmin(session) && (
                <Button
                  aria-pressed={page === "Routing"}
                  onClick={() => {
                    setRoutingOpened(true);
                    setPage("Routing");
                  }}
                >
                  Routing
                </Button>
              )}
          </div>
          {routingOpened && isInstallationAdmin(session) && (
            <div hidden={page !== "Routing"}>
              <GitHubApp session={session} onlyPool={poolId} />
            </div>
          )}
          <div hidden={page !== "Scaling"}>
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
                  ? () => setPage("Capacity")
                  : undefined
              }
            />
          </div>
          <div hidden={page !== "Schedule"}>
            {!view.scaling && (
              <p className="notice" data-tone="warning">
                Save scaling settings under Scaling before setting working
                hours.{" "}
                <ActionButton
                  icon="arrow-right"
                  variant="outline"
                  onClick={() => setPage("Scaling")}
                >
                  Go to Scaling
                </ActionButton>
              </p>
            )}
            <Schedule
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
                save={save}
                message={notify("override")}
                invalid={invalid("override")}
                status={statusFor("override")}
                reporting={status.section === "override"}
              />
            )}
          </div>
          <div hidden={page !== "Capacity"}>
            <Section title="Capacity">
              <p className="muted">
                {poolSettingsLabels.runnersAllowedNow}:{" "}
                <strong>{view.effectiveOperatingMaximum}</strong> (lower of
                Maximum runners right now and Maximum runners).
              </p>
              {layoutConfig && (
                <RunnerPackingPreview
                  runnerCount={view.effectiveOperatingMaximum}
                  runnerLimits={layoutConfig.runnerResources?.limits}
                  extraContainers={layoutConfig.extraContainers}
                  region={layoutConfig.region}
                  ceiling={layoutConfig.podCeiling}
                  maxReplicasPerAppPerRegion={
                    layoutConfig.maxReplicasPerAppPerRegion
                  }
                  maxRunnersPerPod={
                    layoutConfig.runnerResources?.maxRunnersPerPod
                  }
                />
              )}
              <CapacityField
                label="Maximum runners right now"
                button="Save limit"
                hint={`Day-to-day limit. Can't be above Maximum runners (${view.adminCeiling ?? "not set"}).`}
                value={view.operatingMaximum}
                enabled={can("set-operating-limit")}
                onSave={numberSave(
                  "operating-limit",
                  "operatingMaximum",
                  view.policyRevision,
                  "maximum runners right now",
                )}
                status={statusFor("operating-limit")}
                invalid={invalid("operating-limit") !== undefined}
                message={notify("operating-limit")}
                recheck={recheck("operating-limit")}
              />
            </Section>
            {can("set-capacity-ceiling") && (
              <Section title="Admin">
                <CapacityField
                  label="Maximum runners"
                  button="Save maximum"
                  hint="Hard cap on how many runners this pool can start. Lowering it limits active targets without changing the saved scaling settings."
                  value={view.adminCeiling}
                  enabled
                  onSave={numberSave(
                    "ceiling",
                    "adminCeiling",
                    view.policyRevision,
                    "maximum runners",
                  )}
                  status={statusFor("ceiling")}
                  invalid={invalid("ceiling") !== undefined}
                  message={notify("ceiling")}
                  recheck={recheck("ceiling")}
                />
              </Section>
            )}
          </div>
          <div hidden={page !== "Image"}>
            <ImageVariantSection
              current={view}
              enabled={can("set-runner-resources")}
              save={save}
              status={statusFor("configuration")}
              invalid={invalid("configuration")}
            />
          </div>
          {view.history.length > 0 && (
            <details className="dialog-section">
              <summary>Recent settings changes</summary>
              <ul className="settings-history">
                {view.history.slice(0, 5).map((event, index) => (
                  <li key={index}>
                    {dateTime.format(new Date(event.occurredAt))}:{" "}
                    {event.kind.replace(/[-_]+/g, " ")} changed by {event.actor}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {view.changedBy && (
            <p className="muted">
              Runner limits last changed by {view.changedBy}
              {view.changedAt
                ? ` on ${dateTime.format(new Date(view.changedAt))}`
                : ""}
              .
            </p>
          )}
        </div>
      )}
    </>
  );
}

export function openPoolSettings(
  dialog: HTMLDialogElement,
  poolId: string,
  session: EditorSession,
  onSaved: () => void,
  onDismiss: () => void,
  options?: PoolSettingsOptions,
) {
  return openDialog(
    dialog,
    heading,
    (active, dismiss) => (
      <PoolSettings
        poolId={poolId}
        session={session}
        onSaved={onSaved}
        active={active}
        dismiss={dismiss}
        options={options}
      />
    ),
    onDismiss,
  );
}
