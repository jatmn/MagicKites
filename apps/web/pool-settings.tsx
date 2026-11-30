import { useEffect, useId, useRef, useState, type ComponentProps, type FormEvent, type ReactNode } from "react";
import { DialogHeading, openDialog } from "./dialog-view.tsx";
import { read } from "./queries.ts";
import { failure, send, type EditorSession } from "./settings.ts";
import { describeAvailability, minutesToTime, policyFromFields, scheduleFromFields, type SettingsView } from "./settings-model.ts";
import { Button } from "./ui/button.tsx";

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const weekdayNames = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const heading = "settings-heading";
type Save = (name: string, payload: Record<string, unknown>, revision: Record<string, unknown>) => Promise<void>;
type Draft = Partial<ReturnType<typeof scalingFields>>;

function formFields(event: FormEvent<HTMLFormElement>) {
  event.preventDefault();
  const data = new FormData(event.currentTarget);
  return { value: (name: string) => String(data.get(name) ?? ""), data };
}

export function wholeNumber(text: string, min = 0): number | null {
  const value = Number(text);
  return text.trim() && Number.isSafeInteger(value) && value >= min ? value : null;
}

export function NumberField({ label, hint, id, min = 0, required = true, ...input }: ComponentProps<"input"> & {
  label: string; hint?: string;
}) {
  const generatedId = useId();
  const controlId = id ?? generatedId;
  const hintId = hint ? `${controlId}-hint` : undefined;
  return <div className="field">
    <label htmlFor={controlId}>{label}</label>
    <input id={controlId} type="number" min={min} step={1} required={required} aria-describedby={hintId} {...input} />
    {hintId && <p className="muted field-hint" id={hintId}>{hint}</p>}
  </div>;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return <section className="dialog-section"><h3>{title}</h3>{children}</section>;
}

function Schedule({ current, enabled, save, message }: {
  current: SettingsView; enabled: boolean; save: Save; message: (text: string) => void;
}) {
  const { schedule, settingsVersion } = current;
  return <Section title={schedule ? "Schedule" : "Schedule (off: always open unless stopped)"}>
    <form className="settings-form" onSubmit={(event) => {
      const { value, data } = formFields(event);
      if (!enabled) return;
      const result = scheduleFromFields({
        timeZone: value("timeZone"), weekdays: data.getAll("weekday").map(Number),
        start: value("start"), end: value("end"), openingTarget: value("openingTarget"),
      });
      if ("error" in result) message(result.error);
      else void save("schedule", { schedule: result.value }, { settingsVersion });
    }}>
      <label className="field">Time zone
        <input name="timeZone" disabled={!enabled} defaultValue={schedule?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone} />
        <span className="muted field-hint">An IANA name such as Europe/Berlin.</span>
      </label>
      <fieldset className="weekdays">
        <legend>Working days</legend>
        {weekdayNames.map((name, index) => <label key={name}>
          <input name="weekday" type="checkbox" value={index + 1} disabled={!enabled}
            defaultChecked={schedule ? schedule.weekdays.includes(index + 1) : index < 5} />{name}
        </label>)}
      </fieldset>
      <label className="field">Opens<input type="time" name="start" disabled={!enabled}
        defaultValue={minutesToTime(schedule?.startMinute ?? 480)} /></label>
      <label className="field">Closes<input type="time" name="end" disabled={!enabled}
        defaultValue={minutesToTime(schedule?.endMinute ?? 1080)} /></label>
      <NumberField label="Runners at opening" name="openingTarget" disabled={!enabled} min={1} defaultValue={schedule?.openingTarget ?? 1} />
      {enabled && <>
        <Button variant="default" type="submit">Save schedule</Button>
        {schedule && <Button onClick={() => void save("schedule", { schedule: null }, { settingsVersion })}>Turn schedule off</Button>}
      </>}
    </form>
  </Section>;
}

function Override({ current, save, message }: {
  current: SettingsView; save: Save; message: (text: string) => void;
}) {
  const [count, setCount] = useState(String(current.override?.count ?? ""));
  const set = (override: Record<string, unknown> | null) => void save("override", { override }, { settingsVersion: current.settingsVersion });
  if (!current.scaling) return current.override?.kind === "stop"
    ? <Section title="Start or stop"><Button onClick={() => set(null)}>Clear stop override</Button></Section>
    : null;
  return <Section title="Start or stop">
    <div className="settings-actions">
      <NumberField label="Runners while started (optional)" name="count" value={count} onChange={(event) => setCount(event.target.value)}
        min={1} required={false} />
      <Button onClick={() => {
        const runners = count.trim() ? wholeNumber(count, 1) : null;
        if (count.trim() && runners === null) message("Enter a whole number of runners, or leave it blank.");
        else set({ kind: "open", count: runners });
      }}>Start now</Button>
      <Button onClick={() => set({ kind: "stop" })}>Stop now</Button>
      <Button onClick={() => set(null)}>Follow the schedule</Button>
    </div>
  </Section>;
}

function CapacityField({ label, button, hint, enabled, value, onSave }: {
  label: string; button: string; hint: string; enabled: boolean; value: number | null; onSave: (text: string) => void;
}) {
  return <form className="settings-form" onSubmit={(event) => {
    const { value } = formFields(event);
    if (enabled) onSave(value("capacity"));
  }}>
    <NumberField label={label} name="capacity" hint={hint} disabled={!enabled} defaultValue={value ?? ""} />
    {enabled && <Button type="submit" variant="default">{button}</Button>}
  </form>;
}

function scalingFields(scaling: Record<string, unknown> | null) {
  return {
    mode: String(scaling?.mode ?? "fixed"),
    fixedCount: String(scaling?.fixedCount ?? 1),
    idleMin: String(scaling?.idleMin ?? 1),
    busyTarget: String(scaling?.busyTarget ?? 2),
    poolIdleMinutes: String(scaling?.poolIdleMinutes ?? 60),
    shutdownQuietMinutes: String(scaling?.shutdownQuietMinutes ?? 10),
    runnerRefreshMinutes: String(scaling?.runnerRefreshMinutes ?? ""),
  };
}

function Scaling({ current, draft, setDraft, conflicting, reapply, enabled, save, message }: {
  current: SettingsView; draft: Draft; setDraft: (draft: Draft) => void; conflicting: Draft | null;
  reapply: () => void; enabled: boolean; save: Save; message: (text: string) => void;
}) {
  const defaults = scalingFields(current.scaling);
  const values = { ...defaults, ...draft };
  const advancedFields = useRef<HTMLDetailsElement>(null);
  const advancedDraft = draft.shutdownQuietMinutes !== undefined || draft.runnerRefreshMinutes !== undefined;
  useEffect(() => {
    if (advancedDraft && advancedFields.current) advancedFields.current.open = true;
  }, [advancedDraft]);
  function edit(name: keyof Draft, value: string) {
    const edits = { ...draft };
    if (value === defaults[name]) delete edits[name];
    else edits[name] = value;
    setDraft(edits);
  }
  const inactive = values.mode === "fixed" ? ["idleMin", "busyTarget", "poolIdleMinutes"] as const : ["fixedCount"] as const;
  const incompatible = inactive.filter((name) => draft[name] !== undefined);
  const number = (name: Exclude<keyof Draft, "mode">, label: string, min = 1, required = true, hint?: string) =>
    <NumberField label={label} name={name} min={min} required={required} hint={hint} value={values[name]} disabled={!enabled}
      onChange={(event) => edit(name, event.target.value)} />;
  return <Section title="Scaling">
    <form className="settings-form" onSubmit={(event) => {
      event.preventDefault();
      if (!enabled) return;
      if (incompatible.length) {
        message("Resolve your scaling mode edits before saving.");
        return;
      }
      const result = policyFromFields(values);
      if ("error" in result) message(result.error);
      else void save("scaling-policy", { policy: result.value }, { revision: current.policyRevision });
    }} onInvalid={({ target }) => {
      if (target instanceof HTMLInputElement && advancedFields.current?.contains(target)) advancedFields.current.open = true;
    }}>
      <div className="form-grid">
        <label className="field">Mode<select name="mode" value={values.mode} disabled={!enabled}
          onChange={(event) => edit("mode", event.target.value)}>
          <option value="fixed">Fixed</option><option value="activity">Scale on job activity</option>
        </select></label>
        {number("fixedCount", "Runners (Fixed)")}
        {number("idleMin", "Minimum running while idle")}
        {number("busyTarget", "Target while jobs are running")}
        {number("poolIdleMinutes", "Scale down after the pool is idle (minutes)")}
      </div>
      <details className="advanced-settings" ref={advancedFields}>
        <summary>Advanced scaling</summary>
        <div className="form-grid">
          {number("shutdownQuietMinutes", "Quiet time before shutdown (minutes)", 0)}
          {number("runnerRefreshMinutes", "Refresh a runner after idle (minutes)", 1, false, "Leave blank to keep warm caches.")}
        </div>
      </details>
      {current.effectiveScaling && JSON.stringify(current.effectiveScaling) !== JSON.stringify(current.scaling) &&
        <p className="muted">Some saved values are above today's limits and apply clamped.</p>}
      {enabled && <>
        {conflicting && <div>
          <p className="notice" data-tone="warning">The saved scaling policy changed. Review the current values before reapplying your edits.</p>
          <Button onClick={reapply}>Reapply my scaling edits</Button>
        </div>}
        {incompatible.length > 0 && <div>
          <p className="notice" data-tone="warning">The selected mode can’t save some of your edits. Switch modes to keep them, or discard the edits for the other mode.</p>
          <Button onClick={() => {
            const edits = { ...draft };
            for (const name of incompatible) delete edits[name];
            setDraft(edits);
            message("Review the remaining changes before saving.");
          }}>Discard edits for the other mode</Button>
        </div>}
        <Button type="submit" variant="default">Save policy</Button>
      </>}
    </form>
  </Section>;
}

function PoolSettings({ poolId, session, onSaved, active, dismiss }: {
  poolId: string; session: EditorSession; onSaved: () => void; active: () => boolean; dismiss: () => void;
}) {
  const [view, setView] = useState<SettingsView | null>(null);
  const [status, setStatus] = useState("Loading settings…");
  const [retry, setRetry] = useState(false);
  const [pending, setPending] = useState(false);
  const [formKey, setFormKey] = useState(0);
  const [draft, setDraft] = useState<Draft>({});
  const [conflicting, setConflicting] = useState<Draft | null>(null);
  const saving = useRef(false);
  const path = (setting: string) => `/v1/pools/${encodeURIComponent(poolId)}/${setting}`;
  const can = (capability: string) => session.capabilities.pool.includes(capability);

  async function apply(response: Response | null, message: string, applyingDraft: Draft): Promise<boolean> {
    if (!response?.ok) return false;
    const data = await response.json().catch(() => null) as { settings?: SettingsView } | null;
    if (!active()) return true;
    const next = data?.settings;
    if (!next || !Number.isSafeInteger(next.policyRevision) || !Array.isArray(next.history)) return false;
    if (view && Object.keys(applyingDraft).length && (view.scalingInvalid !== next.scalingInvalid ||
        JSON.stringify(view.scaling) !== JSON.stringify(next.scaling))) {
      setConflicting({ ...conflicting, ...applyingDraft });
      setDraft({});
    }
    setView(next);
    setFormKey((current) => current + 1);
    setRetry(false);
    setStatus(message);
    return true;
  }

  async function load(message = "", error = "Could not load these settings. Try reloading.", applying = draft) {
    const response = await read(path("settings")).catch(() => null);
    if (await apply(response, message, applying) || !active()) return;
    setStatus(error);
    setRetry(true);
  }

  useEffect(() => { void load(); }, []);

  const save: Save = async (setting, payload, revision) => {
    if (!active() || saving.current || retry) return;
    saving.current = true;
    setPending(true);
    setStatus("Saving…");
    try {
      const response = await send(path(setting), session, "PUT", { ...payload, ...revision }).catch(() => null);
      if (!active()) return;
      if (!response) {
        setStatus("The manager didn't confirm the save. Reload settings before trying again.");
        setRetry(true);
        return;
      }
      if (response.status === 409) {
        setStatus("The save failed because these settings changed. Reloading…");
        await load("Your changes were not saved. The latest settings are shown. Review them before saving again.",
          "Your changes were not saved, and the latest settings could not be loaded. Try reloading.");
        return;
      }
      if (!response.ok) {
        setStatus(await failure(response));
        return;
      }
      const applying = setting === "scaling-policy" ? {} : draft;
      if (setting === "scaling-policy") {
        setDraft({});
        setConflicting(null);
      }
      if (!await apply(response, "Saved.", applying) && active()) {
        await load("Saved.", "The change was saved, but fresh settings could not be loaded. Try reloading.", applying);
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
    setStatus("Reloading settings…");
    try {
      await load();
    } finally {
      saving.current = false;
      if (active()) setPending(false);
    }
  }

  const numberSave = (name: string, field: string, revision: number, wording: string) => (text: string) => {
    const value = wholeNumber(text);
    if (value === null) setStatus(`Enter the ${wording} as a whole number.`);
    else void save(name, { [field]: value }, { revision });
  };
  const powerOff = (view as (SettingsView & { powerOff?: boolean }) | null)?.powerOff;
  return <>
    <DialogHeading id={heading} close={dismiss}>Pool settings · {poolId}</DialogHeading>
    <p className="notice" role="status" data-tone={retry ? "error" : pending || !view ? "loading" : undefined}>{status}</p>
    {retry && !pending && <Button onClick={() => void reload()}>Reload settings</Button>}
    {view && <div inert={pending || retry} key={formKey}>
      {powerOff && <p className="notice">This pool is off. Saved settings apply when it is turned on.</p>}
      <Section title="Availability"><p>{describeAvailability(view, (at) => dateTime.format(new Date(at)))}</p></Section>
      {!can("edit-schedule") && !can("edit-scaling-policy") &&
        <p className="muted">Your role can view these settings but not change them.</p>}
      {!view.scaling && <p className="notice">{view.scalingInvalid
        ? "The saved scaling policy is invalid. Save a valid policy to enable automatic scaling."
        : "No scaling policy is saved. Save one before the control loop can start runners."}</p>}
      <Schedule current={view} enabled={can("edit-schedule") && view.scaling !== null} save={save} message={setStatus} />
      {can("set-manual-override") && <Override current={view} save={save} message={setStatus} />}
      <Section title="Capacity">
        <CapacityField label="Operating maximum" button="Save limit" hint={`Admin ceiling: ${view.adminCeiling ?? "not set"}.`}
          value={view.operatingMaximum} enabled={can("set-operating-limit")}
          onSave={numberSave("operating-limit", "operatingMaximum", view.policyRevision, "operating maximum")} />
      </Section>
      <Scaling current={view} draft={draft} setDraft={setDraft} conflicting={conflicting}
        reapply={() => {
          setDraft({ ...conflicting, ...draft });
          setConflicting(null);
          setStatus("Review your reapplied edits before saving.");
        }} enabled={can("edit-scaling-policy")} save={save} message={setStatus} />
      {can("set-capacity-ceiling") && <Section title="Admin">
        <CapacityField label="Admin ceiling" button="Save ceiling" hint="Lowering it keeps saved targets and applies them clamped."
          value={view.adminCeiling} enabled onSave={numberSave("ceiling", "adminCeiling", view.policyRevision, "ceiling")} />
      </Section>}
      {view.history.length > 0 && <Section title="Recent settings changes">
        <ul className="settings-history">{view.history.slice(0, 5).map((event, index) => <li key={index}>
          {dateTime.format(new Date(event.occurredAt))}: {event.kind} changed by {event.actor}
        </li>)}</ul>
      </Section>}
      {view.changedBy && <p className="muted">Capacity policy last changed by {view.changedBy}
        {view.changedAt ? ` on ${dateTime.format(new Date(view.changedAt))}` : ""}.</p>}
    </div>}
  </>;
}

export function openPoolSettings(dialog: HTMLDialogElement, poolId: string, session: EditorSession, onSaved: () => void, onDismiss: () => void) {
  return openDialog(dialog, heading, (active, dismiss) => <PoolSettings poolId={poolId}
    session={session} onSaved={onSaved} active={active} dismiss={dismiss} />, onDismiss);
}
