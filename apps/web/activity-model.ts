/** Activity and alert entries as the manager sends them, and their wording. */

export interface AlertView {
  kind: string;
  severity: "critical" | "warning";
  message: string;
  poolId?: string;
}

export interface ActivityView {
  at: number;
  kind: "operation" | "settings" | "capacity" | "budget" | "release";
  poolId: string | null;
  actor: string;
  action: string;
  detail?: unknown;
  operation?: {
    id: string; phase: string; reason: string; target: unknown; errorCode: string | null;
    finished: boolean; uncertain: boolean; lastOutcome: string | null;
  };
}

function who(actor: string): string {
  if (actor.startsWith("github:")) return `GitHub user ${actor.slice(7)}`;
  if (actor === "system:control-loop") return "the control loop";
  if (actor === "system:operation-engine") return "the engine";
  return actor.replace(/^system:/, "");
}

/** One line for an activity entry: what happened, where, its progress and who started it. */
export function describeActivity(entry: ActivityView): string {
  const where = entry.poolId ? `pool ${entry.poolId}` : "the fleet";
  if (entry.kind === "operation" && entry.operation) {
    const { phase, finished, errorCode, lastOutcome, uncertain, target } = entry.operation;
    const runners = typeof target === "object" && target !== null && "runners" in target ? ` to ${(target as { runners: number }).runners}` : "";
    const code = finished ? errorCode : lastOutcome;
    const registrationError = code?.startsWith("registration-unknown-")
      ? `Buildkite could not be read (${code.slice("registration-unknown-".length)})`
      : code === "registration-timeout" ? "Buildkite registration did not verify within 15 minutes" : null;
    const state = !finished ? `in progress (${phase})${registrationError ? `: ${registrationError}` : ""}`
      : phase === "done" ? "done"
      : `${phase.replace("_", " ")}${errorCode ? `: ${registrationError ?? errorCode}` : ""}`;
    return `${entry.action}${runners} on ${where}, ${state}${uncertain ? ", still being confirmed" : ""}, started by ${who(entry.actor)}.`;
  }
  if (entry.kind === "release") {
    const { version, previousVersion } = (entry.detail ?? {}) as { version?: string; previousVersion?: string | null };
    return `Release for ${where} changed${previousVersion ? ` from ${previousVersion}` : ""} to ${version ?? "another release"} by ${who(entry.actor)}.`;
  }
  if (entry.kind === "capacity") return `Capacity limits or scaling changed for ${where} by ${who(entry.actor)}.`;
  if (entry.kind === "settings") return `${entry.action === "schedule" ? "Schedule" : "Start or stop"} changed on ${where} by ${who(entry.actor)}.`;
  const budget: Record<string, string> = {
    "policy-changed": "Budget changed", "hold-latched": "Budget hold latched", "hold-released": "Budget hold released",
  };
  return `${budget[entry.action] ?? entry.action} for ${where} by ${who(entry.actor)}.`;
}
