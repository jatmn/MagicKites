import type { AgentTokenWarningCode } from "../../packages/providers/buildkite.ts";

export const agentTokenPreflightHint =
  "On save, the manager checks the token against the Buildkite organization, cluster and queue. " +
  "If it’s unverified, confirm the first runner registers before scaling out.";

export type PoolTokenWarningCode = AgentTokenWarningCode | "scaling-policy-unconfirmed";

export interface PoolTokenWarningDetail {
  code?: string;
  message: string;
}

interface WarningClassification {
  label: string;
  tone: "attention" | "critical";
  nextStep?: string;
  unverified?: boolean;
}

const defaultNextStep = "Confirm the first runner registers in Fleet and review Activity before scaling out.";

const codeClassifications: Record<PoolTokenWarningCode, WarningClassification> = {
  "token-unverified": {
    label: "Token verification",
    tone: "attention",
    unverified: true,
    nextStep: "Start one runner and confirm it connects in Fleet before scaling out.",
  },
  "token-missing-run-jobs": {
    label: "Token permission",
    tone: "critical",
    nextStep: "Enable the Run jobs permission on this Buildkite agent token or rotate it.",
  },
  "queue-dispatch-paused": {
    label: "Queue dispatch",
    tone: "attention",
    nextStep: "Resume job dispatch for this queue in Buildkite when ready to run jobs.",
  },
  "token-ip-allow-list": {
    label: "IP allow list",
    tone: "attention",
    nextStep: "Verify the runner container’s outbound IP address is permitted by the token’s IP allow list.",
  },
  "scaling-policy-unconfirmed": {
    label: "Scaling policy",
    tone: "attention",
    nextStep: "Open the pool’s Settings and save a scaling policy so runners can start.",
  },
};

export function preflightWarningDetails(preflight?: {
  warnings?: string[];
  warningDetails?: PoolTokenWarningDetail[];
}): PoolTokenWarningDetail[] {
  if (preflight?.warningDetails?.length) return preflight.warningDetails;
  return (preflight?.warnings ?? []).map((message) => ({ message }));
}

function isPoolTokenWarningCode(code: string): code is PoolTokenWarningCode {
  return Object.hasOwn(codeClassifications, code);
}

export function classifyPoolTokenWarning(warning: string, code?: string): WarningClassification {
  if (code && isPoolTokenWarningCode(code)) {
    return codeClassifications[code];
  }
  if (/unverified|could not verify/i.test(warning)) return codeClassifications["token-unverified"];
  if (/run_jobs/i.test(warning)) return codeClassifications["token-missing-run-jobs"];
  if (/dispatch is paused/i.test(warning)) return codeClassifications["queue-dispatch-paused"];
  if (/ip allow list|ip restriction/i.test(warning)) return codeClassifications["token-ip-allow-list"];
  if (/scaling policy/i.test(warning)) return codeClassifications["scaling-policy-unconfirmed"];
  return { label: "Preflight notice", tone: "attention" };
}

export function PoolTokenWarnings({ warnings = [], warningDetails }: {
  warnings?: string[];
  warningDetails?: PoolTokenWarningDetail[];
}) {
  const entries: PoolTokenWarningDetail[] = warningDetails?.length
    ? warningDetails
    : warnings.map((message) => ({ message }));
  if (entries.length === 0) return null;
  const items = entries.map(({ message, code }) => ({ warning: message, ...classifyPoolTokenWarning(message, code) }));
  const hasCritical = items.some((item) => item.tone === "critical");
  const hasUnverified = items.some((item) => item.unverified);
  const summaryBadge = hasCritical
    ? { label: "Action required", className: "badge critical" }
    : hasUnverified
      ? { label: "Unverified token", className: "badge attention border border-current/25" }
      : { label: "Review required", className: "badge attention border border-current/25" };
  const steps = Array.from(new Set(items.map((item) => item.nextStep).filter((step): step is string => Boolean(step))));
  if (steps.length === 0) steps.push(defaultNextStep);

  return <div className="notice grid gap-3" data-tone="warning" role="status">
    <div className="flex flex-wrap items-center gap-2">
      <span className={summaryBadge.className}>{summaryBadge.label}</span>
      <strong>Saved with {entries.length === 1 ? "1 warning" : `${entries.length} warnings`}</strong>
    </div>
    <ul className="grid gap-2 list-none p-0 m-0">
      {items.map((item, index) => <li key={`${index}-${item.warning}`} className="grid gap-1 justify-items-start">
        <span className={`badge ${item.tone}${item.tone === "attention" ? " border border-current/25" : ""}`}>
          {item.label}
        </span>
        <span>{item.warning}</span>
      </li>)}
    </ul>
    <div className="grid gap-1 pt-2 border-t border-current/20 text-sm">
      <strong>Next steps</strong>
      <ol className="grid gap-1 list-decimal pl-5 m-0">
        {steps.map((step) => <li key={step}>{step}</li>)}
      </ol>
    </div>
  </div>;
}
