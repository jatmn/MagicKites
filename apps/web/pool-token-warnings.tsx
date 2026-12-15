export const agentTokenPreflightHint =
  "On save, the manager checks the token against the Buildkite organization, cluster and queue. " +
  "If it’s unverified, confirm the first runner registers before scaling out.";

interface WarningClassification {
  label: string;
  tone: "attention" | "critical";
  nextStep?: string;
  unverified?: boolean;
}

const defaultNextStep = "Confirm the first runner registers in Fleet and review Activity before scaling out.";

export function classifyPoolTokenWarning(warning: string): WarningClassification {
  if (/unverified|could not verify/i.test(warning)) {
    return {
      label: "Token verification",
      tone: "attention",
      unverified: true,
      nextStep: "Start one runner and confirm it connects in Fleet before scaling out.",
    };
  }
  if (/run_jobs/i.test(warning)) {
    return {
      label: "Token permission",
      tone: "critical",
      nextStep: "Enable the Run jobs permission on this Buildkite agent token or rotate it.",
    };
  }
  if (/dispatch is paused/i.test(warning)) {
    return {
      label: "Queue dispatch",
      tone: "attention",
      nextStep: "Resume job dispatch for this queue in Buildkite when ready to run jobs.",
    };
  }
  if (/ip allow list|ip restriction/i.test(warning)) {
    return {
      label: "IP allow list",
      tone: "attention",
      nextStep: "Verify the runner container’s outbound IP address is permitted by the token’s IP allow list.",
    };
  }
  if (/scaling policy/i.test(warning)) {
    return {
      label: "Scaling policy",
      tone: "attention",
      nextStep: "Open the pool’s Settings and save a scaling policy so runners can start.",
    };
  }
  return { label: "Preflight notice", tone: "attention" };
}

export function PoolTokenWarnings({ warnings }: { warnings: string[] }) {
  if (warnings.length === 0) return null;
  const items = warnings.map((warning) => ({ warning, ...classifyPoolTokenWarning(warning) }));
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
      <strong>Saved with {warnings.length === 1 ? "1 warning" : `${warnings.length} warnings`}</strong>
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
