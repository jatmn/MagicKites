import type { DataTableColumn } from "./ui/table.tsx";
import type { HeldBlocker } from "../../packages/control/store/github-approvals.ts";
import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { count } from "./fleet-model.ts";
import { LocalTime } from "./fleet-view.tsx";
import {
  canManagePoolJobs,
  githubJobLink,
  safeExternalJobUrl,
  type GitHubTriggerView,
  type HeldJobView,
  type JobsSession,
} from "./jobs-model.ts";
import { fetchJson, queries } from "./queries.ts";
import { send } from "./settings.ts";
import { Button } from "./ui/button.tsx";
import {
  DataTable,
  EmptyState,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
  StatusBadge,
  TechnicalDetails,
  type StatusTone,
  type TechnicalDetailItem,
} from "./ui/index.ts";

const path = "/v1/jobs/github-policy";
export const reasons: Record<string, string> = {
  "github-waiting": "Waiting for GitHub to release the job",
  rejected: "Rejected by a manager",
  stale: "Waiting for GitHub to confirm the job is still queued",
  checking: "Checking the workflow trigger",
  unverified: "Could not verify the workflow trigger",
  "blocked-fork": "Fork or unknown head repository",
  "blocked-actor": "Actor is not a verified contributor",
  "needs-approval":
    "Manager approval required for a fork or unverified contributor",
  "strict-labels": "Label check failed for this pool",
  overlap: "Another queued job in this repository could take its runner",
  allowed: "Queued",
  unrouted: "No pool matches its labels",
};
const labelHolds: Record<string, string> = {
  "reserved-label": "Best-effort pools hold jobs requesting a reserved label",
  "unique-label": "Strict FIFO needs exactly one unique magickites-job- label",
  "label-limit": "Too many labels for one runner registration",
};

export type Hold = HeldJobView;
type Decision = "approve" | "reject";
interface Page {
  jobs: Hold[];
  next: number | null;
  writesEnabled: boolean;
}

/**
 * Blocked jobs need a policy or trigger change. Overlap holds clear when the
 * blocking jobs leave the queue; label holds need a label or pool change.
 */
export function holdStatus(job: Pick<Hold, "reason">): {
  label: string;
  tone: StatusTone;
} {
  switch (job.reason) {
    case "rejected":
      return { label: "Rejected", tone: "critical" };
    case "needs-approval":
      return { label: "Awaiting approval", tone: "attention" };
    case "blocked-fork":
    case "blocked-actor":
    case "unverified":
      return { label: "Blocked", tone: "critical" };
    default:
      return { label: "Held", tone: "attention" };
  }
}

function blockerText(blocker: HeldBlocker) {
  return `${blocker.labels.join(", ")} · ${reasons[blocker.reason] ?? blocker.reason}`;
}

/** The concrete cause of a hold, naming the label, actor or head repository. */
export function holdCause(job: Hold): string {
  const reserved = job.labels.filter((label) =>
    label.toLowerCase().startsWith("magickites-job-"),
  );
  switch (job.reason) {
    case "overlap": {
      const first = job.blockers[0];
      if (!first) return reasons.overlap ?? job.reason;
      const more =
        job.blockerCount > 1 ? ` and ${count(job.blockerCount - 1)} more` : "";
      return `Held behind job #${first.id}${more} (${blockerText(first)})`;
    }
    case "strict-labels":
      return [
        (job.labelHold && labelHolds[job.labelHold]) ?? reasons[job.reason],
        reserved.length ? reserved.join(", ") : null,
      ]
        .filter(Boolean)
        .join(": ");
    case "blocked-fork":
      return job.fork
        ? `Head repository ${job.headRepository ?? "unknown"} is a fork`
        : "Head repository could not be verified";
    case "blocked-actor":
      return `${job.actor ?? "Unknown actor"} (${job.association ?? "no association"}) is not a verified contributor`;
    default:
      return reasons[job.reason] ?? "Review GitHub checks";
  }
}

export function triggerText(trigger: {
  actor: string | null;
  event: string | null;
}) {
  return `${trigger.actor ?? "Unknown actor"} · ${trigger.event ?? "unknown event"}`;
}

/** Link the pull request when GitHub linked one, otherwise the Actions job. */
export function GitHubJobLink({
  pullUrl,
  url,
}: {
  pullUrl: string | null | undefined;
  url: string | null | undefined;
}) {
  const link = githubJobLink(pullUrl, url);
  return link ? (
    <a href={link.href} target="_blank" rel="noopener noreferrer">
      {link.label}
    </a>
  ) : null;
}

function source(fork: boolean | number | null) {
  return fork === null ? "Not reported" : fork ? "Fork" : "Base repository";
}

export function triggerEvidence(
  trigger: GitHubTriggerView | Hold,
): TechnicalDetailItem[] {
  return [
    { label: "Event", value: trigger.event ?? "Not reported" },
    { label: "Actor", value: trigger.actor ?? "Not reported" },
    { label: "Association", value: trigger.association ?? "Not reported" },
    {
      label: "Head repository",
      value: trigger.headRepository ?? "Not reported",
    },
    { label: "Source", value: source(trigger.fork) },
  ];
}

function holdEvidence(job: Hold): TechnicalDetailItem[] {
  return [
    { label: "Pool", value: job.poolId },
    { label: "Fork policy", value: job.policy },
    { label: "Result", value: reasons[job.reason] ?? job.reason },
    ...triggerEvidence(job),
    { label: "Labels", value: job.labels.join(", ") },
    ...(job.labelHold
      ? [{ label: "Label check", value: labelHolds[job.labelHold] }]
      : []),
    ...(job.approvedAt != null
      ? [
          { label: "Approved by", value: job.approvedBy },
          { label: "Approved", value: <LocalTime value={job.approvedAt} /> },
        ]
      : []),
    ...(job.rejectedAt != null
      ? [
          { label: "Rejected by", value: job.rejectedBy },
          { label: "Rejected", value: <LocalTime value={job.rejectedAt} /> },
        ]
      : []),
    { label: "Job ID", value: job.id },
    { label: "Run ID", value: job.runId },
  ];
}

function blockerColumns(): DataTableColumn<HeldBlocker>[] {
  return [
    {
      id: "job",
      header: "Job",
      cell: (blocker) => (
        <span className="flex flex-wrap gap-x-2">
          <a href={blocker.url} target="_blank" rel="noopener noreferrer">
            {`${blocker.name ?? "Job"} #${blocker.id}`}
          </a>
          {blocker.pullUrl && (
            <GitHubJobLink pullUrl={blocker.pullUrl} url={null} />
          )}
        </span>
      ),
    },
    {
      id: "labels",
      header: "Overlapping labels",
      cell: (blocker) => blocker.labels.join(", "),
    },
    {
      id: "status",
      header: "Status",
      cell: (blocker) => reasons[blocker.reason] ?? blocker.reason,
    },
  ];
}

function dependentColumns(): DataTableColumn<Hold>[] {
  return [
    {
      id: "job",
      header: "Job",
      cell: (job) => (
        <a href={job.url} target="_blank" rel="noopener noreferrer">
          {`${job.name ?? job.repository} #${job.id}`}
        </a>
      ),
    },
    {
      id: "labels",
      header: "Labels",
      cell: (job) => job.labels.join(", "),
    },
  ];
}

/** Holds listing the job among their blockers, so a blocked job shows what it holds up. */
export function heldBehind(holds: readonly Hold[], id: string | number) {
  return holds.filter((job) =>
    job.blockers.some((blocker) => String(blocker.id) === String(id)),
  );
}

type DetailProps = {
  title: string;
  status: { label: string; tone: StatusTone };
  cause?: string | undefined;
  pullUrl?: string | null | undefined;
  url: string | null;
  runUrl?: string | null | undefined;
  evidence: TechnicalDetailItem[];
  blockers?: HeldBlocker[] | undefined;
  blockerCount?: number | undefined;
  dependents?: readonly Hold[] | undefined;
  actions?: ReactNode;
};

/** A GitHub job's status, links, policy evidence and blocker chain. */
export function GitHubJobDetails(props: DetailProps) {
  return (
    <Sheet>
      <SheetTrigger asChild>
        <Button size="sm" aria-label={`Details for ${props.title}`}>
          Details
        </Button>
      </SheetTrigger>
      <SheetContent>
        <JobDetailsBody {...props} />
      </SheetContent>
    </Sheet>
  );
}

export function JobDetailsBody({
  title,
  status,
  cause,
  pullUrl,
  url,
  runUrl,
  evidence,
  blockers,
  blockerCount = blockers?.length ?? 0,
  dependents,
  actions,
}: DetailProps) {
  const pull = githubJobLink(pullUrl, null);
  const job = safeExternalJobUrl(url, "github");
  const run = safeExternalJobUrl(runUrl, "github");
  return (
    <>
      <SheetHeader>
        <SheetTitle>{title}</SheetTitle>
        <SheetDescription>{cause ?? status.label}</SheetDescription>
      </SheetHeader>
      <div className="flex flex-wrap items-center gap-3">
        <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
        {pull && (
          <a href={pull.href} target="_blank" rel="noopener noreferrer">
            {pull.label}
          </a>
        )}
        {job && (
          <a href={job} target="_blank" rel="noopener noreferrer">
            Actions job
          </a>
        )}
        {run && (
          <a href={run} target="_blank" rel="noopener noreferrer">
            Cancel in GitHub
          </a>
        )}
      </div>
      <TechnicalDetails label="Policy evidence" defaultOpen items={evidence} />
      {blockers && (
        <TechnicalDetails
          label={`Blocked by ${count(blockerCount)} queued ${blockerCount === 1 ? "job" : "jobs"}`}
          defaultOpen={blockers.length > 0}
        >
          <DataTable
            caption="Blocking jobs"
            rows={blockers}
            rowKey={(blocker) => String(blocker.id)}
            empty={{ message: "No queued job holds this one." }}
            columns={blockerColumns()}
          />
        </TechnicalDetails>
      )}
      {dependents && dependents.length > 0 && (
        <TechnicalDetails
          label={`Holding ${count(dependents.length)} ${dependents.length === 1 ? "job" : "jobs"}`}
          defaultOpen
        >
          <DataTable
            caption="Jobs held behind this one"
            rows={[...dependents]}
            rowKey={(dependent) => String(dependent.id)}
            columns={dependentColumns()}
          />
        </TechnicalDetails>
      )}
      {actions && <SheetFooter>{actions}</SheetFooter>}
    </>
  );
}

/** The detail view of a held job, including the jobs it holds up. */
export function holdDetails(
  job: Hold,
  holds: readonly Hold[] = [],
  actions?: ReactNode,
): DetailProps {
  return {
    title: `${job.repository} #${job.id}`,
    status: holdStatus(job),
    cause: holdCause(job),
    pullUrl: job.pullUrl,
    url: job.url,
    runUrl: `https://github.com/${job.repository}/actions/runs/${job.runId}`,
    evidence: holdEvidence(job),
    blockers: job.reason === "overlap" ? job.blockers : undefined,
    blockerCount: job.blockerCount,
    dependents: heldBehind(holds, job.id),
    actions,
  };
}

function holdColumns({
  session,
  busy,
  writesEnabled,
  decide,
}: HeldProps): DataTableColumn<Hold>[] {
  return [
    {
      id: "job",
      header: "Job",
      cell: (job) => (
        <span className="flex flex-wrap gap-x-2">
          <a href={job.url} target="_blank" rel="noopener noreferrer">
            {`${job.repository} #${job.id}`}
          </a>
          {job.pullUrl && <GitHubJobLink pullUrl={job.pullUrl} url={null} />}
        </span>
      ),
    },
    { id: "pool", header: "Pool", cell: (job) => job.poolId },
    {
      id: "status",
      header: "Status",
      cell: (job) => {
        const status = holdStatus(job);
        return <StatusBadge tone={status.tone}>{status.label}</StatusBadge>;
      },
    },
    { id: "reason", header: "Reason", cell: holdCause },
    { id: "trigger", header: "Trigger", cell: triggerText },
    {
      id: "decision",
      header: "Decision",
      cell: (job) => (
        <div className="flex flex-wrap gap-2">
          {pendingApproval(job) &&
            writesEnabled &&
            canManagePoolJobs(session, job.poolId, "approve-github-job") && (
              <>
                <Button
                  size="sm"
                  variant="default"
                  disabled={busy}
                  onClick={() => decide(job, "approve")}
                >
                  Approve
                </Button>
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={busy}
                  onClick={() => decide(job, "reject")}
                >
                  Reject
                </Button>
              </>
            )}
          <GitHubJobDetails {...holdDetails(job)} />
        </div>
      ),
    },
  ];
}

type HeldProps = {
  jobs: Hold[];
  session: JobsSession;
  busy: boolean;
  writesEnabled: boolean;
  decide(job: Hold, action: Decision): void;
};
export function HeldJobs(props: HeldProps) {
  const { jobs } = props;
  return (
    <DataTable
      rows={jobs}
      rowKey={(job) => String(job.id)}
      caption="GitHub jobs awaiting approval"
      empty={{ message: "No jobs await a decision on this page." }}
      columns={holdColumns(props)}
    />
  );
}

export function pendingApproval(job: Hold) {
  return (
    job.reason === "needs-approval" &&
    job.approvedAt == null &&
    job.rejectedAt == null
  );
}

function useApprovals(
  access: { githubUserId: number; pools: "*" | readonly string[] },
  poolId: string,
  before: number | null,
) {
  const url =
    path +
    "?reason=needs-approval&pool=" +
    encodeURIComponent(poolId) +
    (before ? "&before=" + before : "");
  return useQuery(
    {
      queryKey: ["github-holds", access.githubUserId, access.pools, url],
      queryFn: ({ signal }) => fetchJson<Page>(url, signal),
      gcTime: 0,
      refetchInterval: 15_000,
    },
    queries,
  );
}

export function GitHubHolds({
  session,
  poolId,
  onDecision,
}: {
  session: JobsSession & { githubUserId: number };
  poolId: string;
  onDecision(): void;
}) {
  const [before, setBefore] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const query = useApprovals(session, poolId, before);
  async function decide(job: Hold, action: Decision) {
    if (
      !window.confirm(
        action === "reject"
          ? "Permanently reject this job on MagicKites?"
          : "Allow this job to run on your infrastructure? Review its code and workflow before approving.",
      )
    )
      return;
    setBusy(true);
    try {
      const response = await send(
        path,
        {
          csrfToken: session.csrfToken,
          capabilities: {
            pool: [...session.capabilities.pool],
            installation: [...session.capabilities.installation],
          },
        },
        "POST",
        {
          id: job.id,
          poolId: job.poolId,
          receipt: job.receipt,
          revision: job.revision,
          action,
        },
      );
      if (response.ok) onDecision();
      setMessage(
        response.ok
          ? "Decision recorded for job #" + job.id
          : "Decision failed. Check your access and the current job.",
      );
    } catch {
      setMessage("Couldn’t confirm the decision. Check the current job.");
    } finally {
      await query.refetch();
      setBusy(false);
    }
  }

  if (query.isError)
    return (
      <EmptyState
        tone="error"
        message="Couldn’t read GitHub holds. Check app access."
        actionLabel="Retry"
        onAction={() => void query.refetch()}
      />
    );
  const page = query.data;
  if (!page) return <EmptyState message="Loading approvals…" />;
  return (
    <>
      {message && <EmptyState message={message} />}
      <HeldJobs
        jobs={page.jobs}
        session={session}
        writesEnabled={page.writesEnabled}
        busy={busy}
        decide={decide}
      />
      <div className="flex flex-wrap gap-2">
        {before && <Button onClick={() => setBefore(null)}>Newest jobs</Button>}
        {page.next && (
          <Button onClick={() => setBefore(page.next)}>Older jobs</Button>
        )}
      </div>
    </>
  );
}
