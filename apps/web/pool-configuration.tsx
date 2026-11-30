import { useEffect, useRef, useState, type FormEvent } from "react";
import type { AgentTokenPreflight } from "../../packages/providers/buildkite.ts";
import { DialogHeading, openDialog } from "./dialog-view.tsx";
import { readJson } from "./queries.ts";
import { send, type EditorSession } from "./settings.ts";
import { PoolTokenWarnings } from "./pool-token-warnings.tsx";
import { Button } from "./ui/button.tsx";

interface Configuration {
  revision: number;
  namePattern: string;
  region: string;
  clusterId: string;
  queueId: string;
  queueKey: string;
}

const heading = "pool-configuration-heading";

function RunnerConfiguration({ poolId, session, onSaved, active, dismiss }: {
  poolId: string; session: EditorSession; onSaved: () => void; active: () => boolean; dismiss: () => void;
}) {
  const [current, setCurrent] = useState<Configuration>();
  const [status, setStatus] = useState("Loading configuration…");
  const [pending, setPending] = useState(false);
  const [savedWarnings, setSavedWarnings] = useState<string[]>([]);
  const [confirmed, setConfirmed] = useState(false);
  const saving = useRef(false);
  const can = (capability: string) => session.capabilities.pool.includes(capability);
  const path = `/v1/pools/${encodeURIComponent(poolId)}/configuration`;

  useEffect(() => {
    void readJson<{ configuration: Configuration }>(path).then(({ configuration }) => {
      if (!active()) return;
      setCurrent(configuration);
      setStatus("");
    }, () => { if (active()) setStatus("Runner configuration is unavailable."); });
  }, [active, path]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!current || saving.current) return;
    const fields = new FormData(event.currentTarget);
    const value = (name: string) => String(fields.get(name) ?? "").trim();
    const name = value("namePattern");
    const region = value("region");
    const token = value("agentToken");
    const queue = { clusterId: value("clusterId"), queueId: value("queueId"), queueKey: value("queueKey") };
    const change: Record<string, unknown> = {};
    if (can("set-runner-name-pattern") && name !== current.namePattern) change.namePattern = name;
    if (can("set-pool-region") && region !== current.region) change.region = region;
    if (can("change-pool-queue") && Object.entries(queue).some(([name, value]) => value !== current[name as keyof typeof queue])) {
      change.queue = queue;
    }
    if (can("change-agent-token") && (change.queue || token)) {
      if (!token || !confirmed) {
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
    setStatus("Saving configuration…");
    try {
      const response = await send(path, session, "PUT", { ...change, revision: current.revision });
      if (!active()) return;
      if (response.ok) {
        const result = await response.json().catch(() => null) as { agentTokenPreflight?: AgentTokenPreflight } | null;
        if (!active()) return;
        const warnings = result?.agentTokenPreflight?.warnings;
        if (warnings?.length) setSavedWarnings(warnings);
        else dismiss();
        onSaved();
        return;
      }
      const problem = await response.json().catch(() => null) as { error?: string; field?: string; message?: string } | null;
      if (!active()) return;
      setStatus(problem?.message ?? (problem?.error === "revision-conflict" ? "The pool changed. Reopen this form before trying again."
        : problem?.error === "pool-not-empty" || problem?.error === "operation-active" ? "Wait for the pool to drain and for existing operations to finish."
        : problem?.error === "prefix-overlap" ? "The runner name pattern overlaps another pool."
        : problem?.error === "name-pattern-app-conflict" ? "This runner name pattern matches a Bunny app. Choose a different pattern."
        : problem?.error === "app-inventory-unavailable" ? "Bunny app names could not be checked. Try again."
        : problem?.field ? `Check the ${problem.field} field.` : "The configuration could not be saved."));
    } catch {
      if (active()) setStatus("The manager did not answer. Reopen the configuration to check whether it saved.");
    } finally {
      saving.current = false;
      if (active()) setPending(false);
    }
  }

  function input(label: string, name: keyof Omit<Configuration, "revision">, allowed: boolean, resetConfirm = false) {
    return <label className="field">{label}
      <input name={name} defaultValue={current?.[name]} disabled={!allowed} required autoComplete="off"
        onInput={resetConfirm ? () => setConfirmed(false) : undefined} />
    </label>;
  }

  if (savedWarnings.length) return <>
    <DialogHeading id={heading} close={dismiss}>Runner configuration saved</DialogHeading>
    <PoolTokenWarnings warnings={savedWarnings} />
  </>;

  return <>
    <DialogHeading id={heading} close={dismiss}>Runner configuration · {poolId}</DialogHeading>
    <p className="notice" role="status">{status}</p>
    {current && <form className="settings-form" onSubmit={(event) => void save(event)}>
      <p className="notice" data-tone="warning">Stop the pool and wait for all runners and operations to finish before saving.</p>
      <fieldset className="form-group">
        <legend>Runner placement</legend>
        <div className="form-grid">
          {input("Runner name pattern", "namePattern", can("set-runner-name-pattern"))}
          {input("Bunny region code", "region", can("set-pool-region"))}
        </div>
      </fieldset>
      <fieldset className="form-group">
        <legend>Buildkite queue</legend>
        <div className="form-grid">
          {input("Buildkite cluster UUID", "clusterId", can("change-pool-queue"), true)}
          {input("Buildkite queue UUID", "queueId", can("change-pool-queue"), true)}
          {input("Buildkite queue key", "queueKey", can("change-pool-queue"), true)}
          {can("change-agent-token") && <label className="field">New queue-scoped agent token
            <input name="agentToken" type="password" autoComplete="new-password" maxLength={512}
              aria-describedby="runner-configuration-token-hint" onInput={() => setConfirmed(false)} />
            <span className="muted field-hint" id="runner-configuration-token-hint">Leave blank to keep the current token. Required when changing the queue.</span>
          </label>}
        </div>
        {can("change-agent-token") && <label className="field-check">
          <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
          I selected the new token for this queue.
        </label>}
      </fieldset>
      <div className="form-footer"><Button type="submit" variant="default" disabled={pending}>Save configuration</Button></div>
    </form>}
  </>;
}

export function openPoolConfiguration(dialog: HTMLDialogElement, poolId: string, session: EditorSession, onSaved: () => void, onDismiss: () => void) {
  return openDialog(dialog, heading, (active, dismiss) =>
    <RunnerConfiguration poolId={poolId} session={session} onSaved={onSaved} active={active} dismiss={dismiss} />, onDismiss);
}
