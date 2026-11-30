import {
  describeAvailability, minutesToTime, policyFromFields, scheduleFromFields, type SettingsView,
} from "./settings-model.ts";

export interface EditorSession {
  csrfToken: string;
  capabilities: { pool: string[]; installation: string[] };
}

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const weekdayNames = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, attributes: Record<string, string> = {}, text?: string) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  if (text !== undefined) element.textContent = text;
  return element;
}

export function field(label: string, input: HTMLElement, hint?: string): HTMLLabelElement {
  const wrapper = el("label", { class: "field" }, label);
  wrapper.append(input);
  if (hint) wrapper.append(el("span", { class: "muted field-hint" }, hint));
  return wrapper;
}

function numberInput(name: string, value: unknown, min = 0, required = true): HTMLInputElement {
  const input = el("input", { name, type: "number", min: String(min), step: "1", value: value === null || value === undefined ? "" : String(value) });
  // A blank number would otherwise be sent as 0, the most drastic value.
  input.required = required;
  return input;
}

/** A whole number from a required field, or null when it is blank or not a number. */
function wholeNumber(input: HTMLInputElement): number | null {
  const value = Number(input.value);
  return input.value.trim() !== "" && Number.isSafeInteger(value) && value >= Number(input.min || 0) ? value : null;
}

export async function send(path: string, session: EditorSession, method: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(path, {
    method,
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
    headers: body === undefined
      ? { "X-CSRF-Token": session.csrfToken, ...headers }
      : { "Content-Type": "application/json", "X-CSRF-Token": session.csrfToken, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(9_000),
  });
}

/** A short message for a failed write, naming the field when the server did. */
export async function failure(response: Response): Promise<string> {
  const data = await response.json().catch(() => ({})) as { error?: string; field?: string; message?: string };
  if (response.status === 409) return "Someone else changed these settings. They have been reloaded.";
  if (response.status === 403) return "Your role doesn't allow this change.";
  if (data.message) return data.message;
  if (data.field) return `Check ${data.field}.`;
  return data.error ? `The change was refused (${data.error}).` : "The change couldn't be saved.";
}

/**
 * The pool settings dialog: schedule, manual start or stop, operating limit,
 * scaling policy and, for Admins, the pool's ceiling. Every save names the
 * revision it was based on; a conflict reloads the current settings.
 */
export function openPoolSettings(dialog: HTMLDialogElement, poolId: string, session: EditorSession, onSaved: () => void) {
  const can = (capability: string) => session.capabilities.pool.includes(capability);
  const body = el("div");
  const status = el("p", { class: "notice", role: "status" });
  const retry = el("button", { class: "button secondary", type: "button" }, "Reload settings");
  retry.hidden = true;
  const heading = el("h2", { id: "settings-heading" }, `Pool settings · ${poolId}`);
  const close = el("button", { class: "button secondary", type: "button" }, "Close");
  close.addEventListener("click", () => dialog.close());
  const head = el("div", { class: "dialog-head" });
  head.append(heading, close);
  dialog.replaceChildren(head, status, retry, body);
  dialog.setAttribute("aria-labelledby", "settings-heading");

  let view: SettingsView | null = null;
  let saving = false;
  let needsReload = false;
  let scalingDraft: Record<string, string> | null = null;
  let conflictingScalingDraft: Record<string, string> | null = null;
  const path = (setting: string) => `/v1/pools/${encodeURIComponent(poolId)}/${setting}`;

  function syncControls() {
    body.inert = saving || needsReload;
    retry.hidden = saving || !needsReload;
  }

  async function applySettings(response: Response | null, message: string): Promise<boolean> {
    if (!response?.ok) return false;
    const data = await response.json().catch(() => null) as { settings?: SettingsView } | null;
    if (!data?.settings || !Number.isSafeInteger(data.settings.policyRevision) ||
        !Array.isArray(data.settings.history)) return false;
    if (view && scalingDraft && (view.scalingInvalid !== data.settings.scalingInvalid ||
        JSON.stringify(view.scaling) !== JSON.stringify(data.settings.scaling))) {
      conflictingScalingDraft = { ...conflictingScalingDraft, ...scalingDraft };
      scalingDraft = null;
    }
    view = data.settings;
    needsReload = false;
    status.textContent = message;
    render();
    return true;
  }

  async function load(message = "", failureMessage = "Could not load these settings. Try reloading.") {
    const response = await send(path("settings"), session, "GET").catch(() => null);
    if (await applySettings(response, message)) return;
    status.textContent = failureMessage;
    needsReload = true;
  }

  async function save(setting: string, payload: Record<string, unknown>, version: Record<string, unknown>) {
    if (saving || needsReload) return;
    saving = true;
    syncControls();
    status.textContent = "Saving…";
    try {
      const response = await send(path(setting), session, "PUT", { ...payload, ...version }).catch(() => null);
      if (!response) {
        status.textContent = "The manager didn't confirm the save. Reload settings before trying again.";
        needsReload = true;
        return;
      }
      if (response.status === 409) {
        status.textContent = "The save failed because these settings changed. Reloading…";
        await load("Your changes were not saved. The latest settings are shown. Review them before saving again.",
          "Your changes were not saved, and the latest settings could not be loaded. Try reloading.");
        return;
      }
      if (!response.ok) {
        status.textContent = await failure(response);
        return;
      }
      if (setting === "scaling-policy") {
        scalingDraft = null;
        conflictingScalingDraft = null;
      }
      // The successful PUT already returns the authoritative settings and revision.
      if (!await applySettings(response, "Saved.")) {
        await load("Saved.", "The change was saved, but fresh settings could not be loaded. Try reloading.");
      }
      onSaved();
    } finally {
      saving = false;
      syncControls();
    }
  }

  retry.addEventListener("click", async () => {
    if (saving) return;
    saving = true;
    syncControls();
    status.textContent = "Reloading settings…";
    try {
      await load();
    } finally {
      saving = false;
      syncControls();
    }
  });

  function section(title: string, ...children: HTMLElement[]): HTMLElement {
    const block = el("section", { class: "dialog-section" });
    block.append(el("h3", {}, title), ...children);
    return block;
  }

  function render() {
    if (!view) return;
    const current = view;
    const sections: HTMLElement[] = [];
    if (current.powerOff) sections.push(el("p", { class: "notice" }, "This pool is off. Saved settings apply when it is turned on."));
    sections.push(section("Availability", el("p", {}, describeAvailability(current, (at) => dateTime.format(new Date(at))))));
    if (!can("edit-schedule") && !can("edit-scaling-policy")) {
      sections.push(el("p", { class: "muted" }, "Your role can view these settings but not change them."));
    }
    // Schedules and manual starts and stops act through the scaling policy, so they wait for one.
    const needsPolicy = current.scaling === null;
    if (needsPolicy) {
      const message = current.scalingInvalid
        ? "The saved scaling policy is invalid. Save a valid policy to enable automatic scaling."
        : "No scaling policy is saved. Save one before the control loop can start runners.";
      sections.push(el("p", { class: "notice" }, message));
    }

    // Schedule.
    const schedule = current.schedule;
    const timeZone = el("input", { name: "timeZone", value: schedule?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone });
    const days = el("fieldset", { class: "weekdays" });
    days.append(el("legend", {}, "Working days"));
    const dayBoxes = weekdayNames.map((name, index) => {
      const box = el("input", { type: "checkbox", value: String(index + 1) });
      box.checked = schedule ? schedule.weekdays.includes(index + 1) : index < 5;
      const label = el("label", {}, name);
      label.prepend(box);
      days.append(label);
      return box;
    });
    const start = el("input", { type: "time", value: minutesToTime(schedule?.startMinute ?? 480) });
    const end = el("input", { type: "time", value: minutesToTime(schedule?.endMinute ?? 1080) });
    const opening = numberInput("openingTarget", schedule?.openingTarget ?? 1, 1);
    const scheduleForm = el("form", { class: "settings-form" });
    scheduleForm.append(field("Time zone", timeZone, "An IANA name such as Europe/Berlin."), days,
      field("Opens", start), field("Closes", end), field("Runners at opening", opening));
    if (can("edit-schedule") && !needsPolicy) {
      const saveSchedule = el("button", { class: "button primary", type: "submit" }, "Save schedule");
      scheduleForm.append(saveSchedule);
      if (schedule) {
        const off = el("button", { class: "button secondary", type: "button" }, "Turn schedule off");
        off.addEventListener("click", () => void save("schedule", { schedule: null }, { settingsVersion: current.settingsVersion }));
        scheduleForm.append(off);
      }
      scheduleForm.addEventListener("submit", (event) => {
        event.preventDefault();
        const result = scheduleFromFields({
          timeZone: timeZone.value, weekdays: dayBoxes.filter((box) => box.checked).map((box) => Number(box.value)),
          start: start.value, end: end.value, openingTarget: opening.value,
        });
        if ("error" in result) status.textContent = result.error;
        else void save("schedule", { schedule: result.value }, { settingsVersion: current.settingsVersion });
      });
    } else {
      for (const input of scheduleForm.querySelectorAll("input")) input.disabled = true;
    }
    sections.push(section(schedule ? "Schedule" : "Schedule (off: always open unless stopped)", scheduleForm));

    // Manual start and stop.
    if (can("set-manual-override") && !needsPolicy) {
      const count = numberInput("count", current.override?.count ?? "", 1, false);
      const startNow = el("button", { class: "button secondary", type: "button" }, "Start now");
      const stopNow = el("button", { class: "button secondary", type: "button" }, "Stop now");
      const clear = el("button", { class: "button secondary", type: "button" }, "Follow the schedule");
      startNow.addEventListener("click", () => {
        const runners = count.value.trim() ? wholeNumber(count) : null;
        if (count.value.trim() && runners === null) {
          status.textContent = "Enter a whole number of runners, or leave it blank.";
          return;
        }
        void save("override", { override: { kind: "open", count: runners } }, { settingsVersion: current.settingsVersion });
      });
      stopNow.addEventListener("click", () => void save("override", { override: { kind: "stop" } }, { settingsVersion: current.settingsVersion }));
      clear.addEventListener("click", () => void save("override", { override: null }, { settingsVersion: current.settingsVersion }));
      const controls = el("div", { class: "settings-actions" });
      controls.append(field("Runners while started (optional)", count), startNow, stopNow, clear);
      sections.push(section("Start or stop", controls));
    } else if (can("set-manual-override") && current.override?.kind === "stop") {
      const clear = el("button", { class: "button secondary", type: "button" }, "Clear stop override");
      clear.addEventListener("click", () => void save("override", { override: null }, { settingsVersion: current.settingsVersion }));
      sections.push(section("Start or stop", clear));
    }

    // Capacity.
    const limit = numberInput("operatingMaximum", current.operatingMaximum, 0);
    const limitForm = el("form", { class: "settings-form" });
    limitForm.append(field("Operating maximum", limit, `Admin ceiling: ${current.adminCeiling ?? "not set"}.`));
    if (can("set-operating-limit")) {
      limitForm.append(el("button", { class: "button primary", type: "submit" }, "Save limit"));
      limitForm.addEventListener("submit", (event) => {
        event.preventDefault();
        const value = wholeNumber(limit);
        if (value === null) status.textContent = "Enter the operating maximum as a whole number.";
        else void save("operating-limit", { operatingMaximum: value }, { revision: current.policyRevision });
      });
    } else limit.disabled = true;
    sections.push(section("Capacity", limitForm));

    // Scaling policy.
    const scaling = (current.scaling ?? {}) as Record<string, unknown>;
    const mode = el("select", { name: "mode" });
    for (const [value, label] of [["fixed", "Fixed"], ["activity", "Scale on job activity"]]) {
      const option = el("option", { value }, label);
      option.selected = (scaling.mode ?? "fixed") === value;
      mode.append(option);
    }
    const inputs = {
      fixedCount: numberInput("fixedCount", scaling.fixedCount ?? 1, 1),
      idleMin: numberInput("idleMin", scaling.idleMin ?? 1, 1),
      busyTarget: numberInput("busyTarget", scaling.busyTarget ?? 2, 1),
      poolIdleMinutes: numberInput("poolIdleMinutes", scaling.poolIdleMinutes ?? 60, 1),
      shutdownQuietMinutes: numberInput("shutdownQuietMinutes", scaling.shutdownQuietMinutes ?? 10, 0),
      runnerRefreshMinutes: numberInput("runnerRefreshMinutes", scaling.runnerRefreshMinutes ?? "", 1, false),
    };
    const policyForm = el("form", { class: "settings-form" });
    const scalingControls = { mode, ...inputs };
    const savedValues = Object.fromEntries(Object.entries(scalingControls).map(([name, input]) => [name, input.value]));
    for (const [name, input] of Object.entries(scalingControls)) {
      const drafted = scalingDraft?.[name];
      if (drafted !== undefined) input.value = drafted;
      input.addEventListener("input", () => {
        const edits = { ...scalingDraft };
        if (input.value === savedValues[name]) delete edits[name];
        else edits[name] = input.value;
        scalingDraft = Object.keys(edits).length ? edits : null;
      });
    }
    policyForm.append(
      field("Mode", mode),
      field("Runners (Fixed)", inputs.fixedCount),
      field("Minimum running while idle", inputs.idleMin),
      field("Target while jobs are running", inputs.busyTarget),
      field("Scale down after the pool is idle (minutes)", inputs.poolIdleMinutes),
      field("Quiet time before shutdown (minutes)", inputs.shutdownQuietMinutes),
      field("Refresh a runner after idle (minutes)", inputs.runnerRefreshMinutes, "Leave blank to keep warm caches."),
    );
    if (current.effectiveScaling && JSON.stringify(current.effectiveScaling) !== JSON.stringify(current.scaling)) {
      policyForm.append(el("p", { class: "muted" }, "Some saved values are above today's limits and apply clamped."));
    }
    if (can("edit-scaling-policy")) {
      const modeConflict = el("div");
      const discardIncompatible = el("button", { class: "button secondary", type: "button" }, "Discard edits for the other mode");
      function incompatibleFields() {
        const inactive = mode.value === "fixed" ? ["idleMin", "busyTarget", "poolIdleMinutes"] as const : ["fixedCount"] as const;
        return inactive.filter((name) => scalingDraft?.[name] !== undefined);
      }
      function showModeConflict() {
        modeConflict.hidden = incompatibleFields().length === 0;
      }
      discardIncompatible.addEventListener("click", () => {
        const edits = { ...scalingDraft };
        for (const name of incompatibleFields()) {
          inputs[name].value = savedValues[name]!;
          delete edits[name];
        }
        scalingDraft = Object.keys(edits).length ? edits : null;
        showModeConflict();
        status.textContent = "Review the remaining changes before saving.";
      });
      modeConflict.append(
        el("p", { class: "notice" }, "The selected mode can’t save some of your edits. Switch modes to keep them, or discard the edits for the other mode."),
        discardIncompatible,
      );
      policyForm.addEventListener("input", showModeConflict);
      showModeConflict();
      if (conflictingScalingDraft) {
        const conflict = el("div");
        const reapply = el("button", { class: "button secondary", type: "button" }, "Reapply my scaling edits");
        reapply.addEventListener("click", () => {
          scalingDraft = { ...conflictingScalingDraft, ...scalingDraft };
          conflictingScalingDraft = null;
          for (const [name, input] of Object.entries(scalingControls)) {
            const drafted = scalingDraft?.[name];
            if (drafted !== undefined) input.value = drafted;
          }
          conflict.hidden = true;
          showModeConflict();
          status.textContent = "Review your reapplied edits before saving.";
        });
        conflict.append(el("p", { class: "notice" }, "The saved scaling policy changed. Review the current values before reapplying your edits."), reapply);
        policyForm.append(conflict);
      }
      policyForm.append(modeConflict, el("button", { class: "button primary", type: "submit" }, "Save policy"));
      policyForm.addEventListener("submit", (event) => {
        event.preventDefault();
        if (incompatibleFields().length) {
          status.textContent = "Resolve your scaling mode edits before saving.";
          return;
        }
        const result = policyFromFields({
          mode: mode.value, fixedCount: inputs.fixedCount.value, idleMin: inputs.idleMin.value,
          busyTarget: inputs.busyTarget.value, poolIdleMinutes: inputs.poolIdleMinutes.value,
          shutdownQuietMinutes: inputs.shutdownQuietMinutes.value, runnerRefreshMinutes: inputs.runnerRefreshMinutes.value,
        });
        if ("error" in result) status.textContent = result.error;
        else void save("scaling-policy", { policy: result.value }, { revision: current.policyRevision });
      });
    } else {
      for (const input of policyForm.querySelectorAll("input, select")) (input as HTMLInputElement).disabled = true;
    }
    sections.push(section("Scaling", policyForm));

    // Admin ceiling.
    if (can("set-capacity-ceiling")) {
      const ceiling = numberInput("adminCeiling", current.adminCeiling, 0);
      const ceilingForm = el("form", { class: "settings-form" });
      ceilingForm.append(field("Admin ceiling", ceiling, "Lowering it keeps saved targets and applies them clamped."),
        el("button", { class: "button primary", type: "submit" }, "Save ceiling"));
      ceilingForm.addEventListener("submit", (event) => {
        event.preventDefault();
        const value = wholeNumber(ceiling);
        if (value === null) status.textContent = "Enter the ceiling as a whole number.";
        else void save("ceiling", { adminCeiling: value }, { revision: current.policyRevision });
      });
      sections.push(section("Admin", ceilingForm));
    }
    if (current.history.length) {
      const list = el("ul", { class: "settings-history" });
      for (const event of current.history.slice(0, 5)) {
        list.append(el("li", {}, `${dateTime.format(new Date(event.occurredAt))}: ${event.kind} changed by ${event.actor}`));
      }
      sections.push(section("Recent settings changes", list));
    }
    if (current.changedBy) {
      sections.push(el("p", { class: "muted" }, `Capacity policy last changed by ${current.changedBy}${current.changedAt ? ` on ${dateTime.format(new Date(current.changedAt))}` : ""}.`));
    }
    body.replaceChildren(...sections);
  }

  dialog.showModal();
  status.textContent = "Loading settings…";
  void load().then(syncControls);
}

/** The Admin's fleet capacity form: the Bunny application quota and the fleet ceiling. */
/** The latest load of each capacity container; an older load's response is dropped. */
const capacityLoads = new WeakMap<HTMLElement, number>();

/** Drop any capacity load still in flight for this container, such as on sign-out. */
export function cancelFleetCapacity(container: HTMLElement) {
  capacityLoads.set(container, (capacityLoads.get(container) ?? 0) + 1);
}

export async function renderFleetCapacity(container: HTMLElement, session: EditorSession, message = "", preserveDraft = false): Promise<boolean> {
  if (!session.capabilities.installation.includes("set-application-quota")) {
    container.hidden = true;
    return true;
  }
  const currentForm = container.querySelector("form");
  if (currentForm?.dataset.saving === "1") return true;
  const load = (capacityLoads.get(container) ?? 0) + 1;
  capacityLoads.set(container, load);
  const response = await send("/v1/policies/fleet", session, "GET").catch(() => null);
  // A newer load, a save or a sign-out superseded this one: leave the form as it is.
  if (capacityLoads.get(container) !== load) return true;
  const policy = response?.ok
    ? await response.json().catch(() => null) as { revision: number; applicationQuota: number | null; fleetCeiling: number | null; actorId: string | null } | null
    : null;
  // Reading the body takes time too: a save or sign-out meanwhile still wins.
  if (capacityLoads.get(container) !== load) return true;
  if (!policy || !Number.isSafeInteger(policy.revision) ||
      (policy.applicationQuota !== null && !Number.isSafeInteger(policy.applicationQuota)) ||
      (policy.fleetCeiling !== null && !Number.isSafeInteger(policy.fleetCeiling))) {
    const status = container.querySelector('[role="status"]') ?? el("p", { class: "notice", role: "status" });
    status.textContent = message ? `${message} Fleet capacity could not be loaded.` : "Fleet capacity could not be loaded.";
    if (!container.contains(status)) container.replaceChildren(el("h2", {}, "Fleet capacity"), status);
    if (!container.querySelector("[data-capacity-retry]")) {
      const retry = el("button", { class: "button secondary", type: "button", "data-capacity-retry": "" }, "Retry");
      retry.addEventListener("click", async () => {
        retry.disabled = true;
        await renderFleetCapacity(container, session, message, preserveDraft);
        retry.disabled = false;
      });
      container.append(retry);
    }
    container.hidden = false;
    return false;
  }
  // The retry button is outside the form. Its focus does not count as editing.
  if (preserveDraft && currentForm && !currentForm.inert &&
      (container.dataset.dirty === "1" || currentForm.contains(document.activeElement))) {
    const retry = container.querySelector("[data-capacity-retry]");
    if (retry) {
      retry.remove();
      const status = container.querySelector('[role="status"]');
      if (status) status.textContent = message;
    }
    return true;
  }
  const quota = numberInput("applicationQuota", policy.applicationQuota, 0);
  const ceiling = numberInput("fleetCeiling", policy.fleetCeiling, 0);
  const status = el("p", { class: "muted", role: "status" },
    message || (policy.actorId === "bunny-quota-error" ? "Bunny refused a runner at its application limit. Enter the quota to admit runners again." : ""));
  const form = el("form", { class: "settings-form" });
  form.append(field("Bunny application quota", quota, "From the Bunny dashboard. Counts every app in the account."),
    field("Fleet ceiling", ceiling), el("button", { class: "button primary", type: "submit" }, "Save fleet capacity"));
  form.addEventListener("input", () => { container.dataset.dirty = "1"; });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (form.inert || !container.contains(form)) return;
    const quotaValue = wholeNumber(quota);
    const ceilingValue = wholeNumber(ceiling);
    if (quotaValue === null || ceilingValue === null) {
      status.textContent = "Enter both the quota and the fleet ceiling as whole numbers.";
      return;
    }
    // A refresh that started before the save must not repaint the old values over its result.
    cancelFleetCapacity(container);
    form.inert = true;
    form.dataset.saving = "1";
    status.textContent = "Saving…";
    let needsReload = false;
    try {
      const saved = await send("/v1/policies/fleet", session, "PUT", {
        applicationQuota: quotaValue, fleetCeiling: ceilingValue, revision: policy.revision,
      }).catch(() => null);
      if (!container.contains(form)) return;
      needsReload = saved?.ok === true || saved?.status === 409;
      if (needsReload) {
        const message = saved?.ok ? "Saved." : "Fleet capacity changed before this save.";
        delete container.dataset.dirty;
        delete form.dataset.saving;
        await renderFleetCapacity(container, session, message);
      } else status.textContent = saved ? await failure(saved) : "The manager didn't answer.";
    } finally {
      delete form.dataset.saving;
      // This form's revision is obsolete after a save or conflict. Only a reload replaces it.
      form.inert = needsReload;
    }
  });
  const heading = el("h2", {}, "Fleet capacity");
  delete container.dataset.dirty;
  container.replaceChildren(heading, form, status);
  container.hidden = false;
  return true;
}
