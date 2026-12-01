/** Activity and alert entries as the manager sends them, and their wording. */

import { describePolicyIssues } from "../../packages/control/activity/policy.ts";
import type { InventoryFailure } from "../../packages/control/store/operations.ts";

export interface AlertView {
  kind: string;
  severity: "critical" | "warning";
  message: string;
  poolId?: string;
}

export interface ActivityView {
  at: number;
  kind: "operation" | "settings" | "capacity" | "budget" | "release" | "control-loop";
  poolId: string | null;
  actor: string;
  action: string;
  detail?: unknown;
  operation?: {
    id: string; phase: string; reason: string; target: unknown; errorCode: string | null;
    finished: boolean; uncertain: boolean; lastOutcome: string | null;
    refusedRunner?: string;
    inventoryFailure?: InventoryFailure;
  };
}

export function describeInventoryFailure({ kind, retries, status, providerCode }: InventoryFailure): string {
  const details = [kind, status === undefined ? undefined : `HTTP ${status}`, providerCode].filter(Boolean);
  return `Could not read Bunny app inventory (${details.join(", ")}), ${retries} failed ${retries === 1 ? "attempt" : "attempts"}.`;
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
    const { phase, finished, errorCode, lastOutcome, uncertain, target, inventoryFailure, refusedRunner } = entry.operation;
    const runners = typeof target === "object" && target !== null && "runners" in target ? ` to ${(target as { runners: number }).runners}` : "";
    const code = finished ? errorCode : lastOutcome;
    const registrationError = code?.startsWith("registration-unknown-")
      ? `Buildkite could not be read (${code.slice("registration-unknown-".length)})`
      : code === "registration-timeout" ? "Buildkite registration did not verify within 15 minutes" : null;
    const writeRefusal = code && /^(pause-agent|resume-agent|delete-app)-refused-([a-z-]+?)(?:-http-(\d+))?$/.exec(code);
    const refusal = writeRefusal
      ? `${writeRefusal[1] === "delete-app" ? "Bunny refused to delete the app" : writeRefusal[1] === "pause-agent"
        ? "Buildkite refused to pause the agent" : "Buildkite refused to resume the agent"}${refusedRunner ? ` for ${refusedRunner}` : ""} (${writeRefusal[2]}${writeRefusal[3] ? `, HTTP ${writeRefusal[3]}` : ""})`
      : null;
    const latest = registrationError ?? refusal ?? lastOutcome;
    const state = !finished ? `in progress (${phase})${latest ? `: ${latest}` : ""}`
      : phase === "done" ? "done"
      : `${phase.replace("_", " ")}${errorCode ? `: ${registrationError ?? refusal ?? errorCode}` : ""}`;
    const confirmation = uncertain
      ? `, still being confirmed${finished && lastOutcome && lastOutcome !== errorCode ? ` (${lastOutcome})` : ""}`
      : "";
    const activity = `${entry.action}${runners} on ${where}, ${state}${confirmation}, started by ${who(entry.actor)}.`;
    if (inventoryFailure) return `${activity} ${describeInventoryFailure(inventoryFailure)}`;
    if (lastOutcome === "delete-ownership-unconfirmed") {
      return `${activity} Could not confirm the pool still owns the Bunny app. The manager withheld the delete.`;
    }
    return activity;
  }
  if (entry.kind === "control-loop" && entry.action === "runner-app-missing") {
    const { runnerName } = (entry.detail ?? {}) as { runnerName?: string };
    return `The manager removed ${runnerName ? `runner ${runnerName}` : "a runner"} from ${where} after Bunny reported its app missing.`;
  }
  if (entry.kind === "control-loop" && Array.isArray(entry.detail)) return describePolicyIssues(entry.detail, where);
  if (entry.kind === "release") {
    const { version, previousVersion } = (entry.detail ?? {}) as { version?: string; previousVersion?: string | null };
    return `Release for ${where} changed${previousVersion ? ` from ${previousVersion}` : ""} to ${version ?? "another release"} by ${who(entry.actor)}.`;
  }
  if (entry.kind === "capacity") return `Capacity limits or scaling changed for ${where} by ${who(entry.actor)}.`;
  if (entry.kind === "settings" && (entry.action === "power-off" || entry.action === "power-on")) {
    return `Pool ${entry.poolId} was turned ${entry.action === "power-off" ? "off" : "on"} by ${who(entry.actor)}.`;
  }
  if (entry.kind === "settings") return `${entry.action === "schedule" ? "Schedule" : "Start or stop"} changed on ${where} by ${who(entry.actor)}.`;
  const budget: Record<string, string> = {
    "policy-changed": "Budget changed", "hold-latched": "Budget hold latched", "hold-released": "Budget hold released",
  };
  return `${budget[entry.action] ?? entry.action} for ${where} by ${who(entry.actor)}.`;
}
