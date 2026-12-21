import { StatusBadge } from "./ui/badge.tsx";
import { noticeClasses } from "./ui/alert.tsx";
import { cn } from "./ui/cn.ts";
import type { AgentTokenWarningCode } from "../../packages/providers/buildkite.ts";

export const agentTokenPreflightHint =
  "When you save, MagicKites checks the token against your Buildkite organization, cluster and queue. " +
  "If it couldn't be checked, confirm the first runner connects before scaling up.";

export type PoolTokenWarningCode =
  AgentTokenWarningCode | "scaling-policy-unconfirmed";

export interface PoolTokenWarningDetail {
  code?: string;
  message: string;
}

interface WarningClassification {
  label: string;
  tone: "attention" | "critical";
  savedMessage?: string;
  nextStep?: string;
  unverified?: boolean;
}

const defaultNextStep =
  "Confirm the first runner connects to Buildkite in Fleet and review Activity before scaling up.";

const codeClassifications: Record<PoolTokenWarningCode, WarningClassification> =
  {
    "token-unverified": {
      label: "Token check",
      tone: "attention",
      unverified: true,
      nextStep:
        "Start one runner and confirm it connects to Buildkite before scaling up.",
    },
    "token-missing-run-jobs": {
      label: "Token permissions",
      tone: "critical",
      nextStep:
        "Turn on the Run jobs permission on this Buildkite agent token, or replace it.",
    },
    "queue-dispatch-paused": {
      label: "Paused at save",
      tone: "attention",
      savedMessage: "Job dispatch was paused when you saved this queue.",
      nextStep:
        "If dispatch is still paused, unpause the queue in Buildkite when you're ready to run jobs.",
    },
    "token-ip-allow-list": {
      label: "Allowed IP addresses",
      tone: "attention",
      nextStep:
        "Check that the runner's outbound IP address is allowed by the token's IP list.",
    },
    "scaling-policy-unconfirmed": {
      label: "Scaling settings",
      tone: "attention",
      nextStep:
        "Open the pool's Settings and save scaling settings so runners can start.",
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

export function classifyPoolTokenWarning(
  warning: string,
  code?: string,
): WarningClassification {
  if (code && isPoolTokenWarningCode(code)) {
    return codeClassifications[code];
  }
  if (/unverified|could not verify/i.test(warning))
    return codeClassifications["token-unverified"];
  if (/run_jobs/i.test(warning))
    return codeClassifications["token-missing-run-jobs"];
  if (/dispatch is paused/i.test(warning))
    return codeClassifications["queue-dispatch-paused"];
  if (/ip allow list|ip restriction/i.test(warning))
    return codeClassifications["token-ip-allow-list"];
  if (/scaling policy/i.test(warning))
    return codeClassifications["scaling-policy-unconfirmed"];
  return { label: "Check before you scale", tone: "attention" };
}

export function PoolTokenWarnings({
  warnings = [],
  warningDetails,
  savedQueueKey,
}: {
  savedQueueKey?: string;
  warnings?: string[];
  warningDetails?: PoolTokenWarningDetail[];
}) {
  const entries: PoolTokenWarningDetail[] = warningDetails?.length
    ? warningDetails
    : warnings.map((message) => ({ message }));
  if (entries.length === 0) return null;
  const items = entries.map(({ message, code }) => {
    const classification = classifyPoolTokenWarning(message, code);
    // A refresh does not repeat preflight. Quote legacy notices so any
    // additional provider details stay intact.
    const warning =
      classification.savedMessage && !isPoolTokenWarningCode(code ?? "")
        ? `At save time, the check reported “${message}”`
        : (classification.savedMessage ?? message);
    return { ...classification, warning };
  });
  const hasCritical = items.some((item) => item.tone === "critical");
  const hasUnverified = items.some((item) => item.unverified);
  const summary = hasCritical
    ? "Action required"
    : hasUnverified
      ? "Token not checked"
      : "Review required";
  const steps = Array.from(
    new Set(
      items
        .map((item) => item.nextStep)
        .filter((step): step is string => Boolean(step)),
    ),
  );
  if (steps.length === 0) steps.push(defaultNextStep);

  return (
    <div
      className={cn(noticeClasses, "grid gap-3")}
      data-tone="warning"
      role="status"
    >
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge tone={hasCritical ? "critical" : "attention"}>
          {summary}
        </StatusBadge>
        <strong className="wrap-anywhere">
          Saved with{" "}
          {entries.length === 1 ? "1 warning" : `${entries.length} warnings`}
          {savedQueueKey && ` for ${savedQueueKey}`}
        </strong>
      </div>
      <ul className="m-0 grid list-none gap-2 p-0">
        {items.map((item, index) => (
          <li
            key={`${index}-${item.warning}`}
            className="grid justify-items-start gap-1"
          >
            <StatusBadge tone={item.tone}>{item.label}</StatusBadge>
            <span>{item.warning}</span>
          </li>
        ))}
      </ul>
      <div className="grid gap-1 border-t border-[var(--warn-border)] pt-2 text-sm">
        <strong>Next steps</strong>
        <ol className="m-0 grid list-decimal gap-1 pl-5">
          {steps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
      </div>
    </div>
  );
}
