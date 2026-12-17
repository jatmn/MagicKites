import type { DataTableColumn } from "./ui/table.tsx";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { canManagePoolJobs, type JobsSession } from "./jobs-model.ts";
import { fetchJson, queries } from "./queries.ts";
import { send } from "./settings.ts";
import { Button } from "./ui/button.tsx";
import {
  DataTable,
  EmptyState,
  StatusBadge,
  TechnicalDetails,
} from "./ui/index.ts";

const path = "/v1/jobs/github-policy";
const reasons: Record<string, string> = {
  "github-waiting": "Waiting for GitHub to release the job",
  rejected: "Rejected by a manager",
  stale: "Waiting for GitHub to confirm the job is still queued",
  checking: "Checking the workflow trigger",
  unverified: "Could not verify the workflow trigger",
  "blocked-fork": "Fork or unknown head repository",
  "blocked-actor": "Actor is not a verified contributor",
  "needs-approval":
    "Manager approval required for a fork or unverified contributor",
  "strict-labels": "Strict FIFO requires an unambiguous per-job label",
  overlap: "Overlapping held job or reserved FIFO label",
};

export interface Hold {
  id: number;
  runId: number;
  poolId: string;
  repository: string;
  revision: number;
  receipt: number;
  event: string | null;
  actor: string | null;
  association: string | null;
  fork: number | null;
  policy: string;
  reason: string;
  approvedAt?: number | null;
  approvedBy?: number | null;
  rejectedAt?: number | null;
  rejectedBy?: number | null;
}
type Decision = "approve" | "reject";
interface Page {
  jobs: Hold[];
  next: number | null;
  writesEnabled: boolean;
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
        <a target="_blank" rel="noopener noreferrer" href={heldJobUrl(job)}>
          {job.repository} #{job.id}
        </a>
      ),
    },
    { id: "pool", header: "Pool", cell: (job) => job.poolId },
    {
      id: "status",
      header: "Status",
      cell: (job) =>
        job.rejectedAt != null ? (
          <StatusBadge tone="critical">Rejected</StatusBadge>
        ) : job.approvedAt != null ? (
          <StatusBadge tone="good">Approved</StatusBadge>
        ) : (
          <StatusBadge tone="attention">
            {job.reason === "needs-approval" ? "Awaiting approval" : "Held"}
          </StatusBadge>
        ),
    },
    {
      id: "reason",
      header: "Reason",
      cell: (job) => reasons[job.reason] ?? "Review GitHub checks",
    },
    {
      id: "trigger",
      header: "Trigger",
      cell: (job) => (
        <TechnicalDetails
          label={job.actor ?? "Review trigger"}
          items={[
            { label: "Event", value: job.event ?? "Not reported" },
            { label: "Actor", value: job.actor ?? "Not reported" },
            {
              label: "Association",
              value: job.association ?? "Not reported",
            },
            {
              label: "Source",
              value:
                job.fork === null
                  ? "Not reported"
                  : job.fork
                    ? "Fork"
                    : "Base repository",
            },
            { label: "Policy", value: job.policy },
            ...(job.rejectedAt != null
              ? [
                  { label: "Rejected by", value: job.rejectedBy },
                  {
                    label: "Rejected",
                    value: new Date(job.rejectedAt).toLocaleString(),
                  },
                ]
              : []),
            ...(job.approvedAt != null
              ? [
                  { label: "Approved by", value: job.approvedBy },
                  {
                    label: "Approved",
                    value: new Date(job.approvedAt).toLocaleString(),
                  },
                ]
              : []),
          ]}
        />
      ),
    },
    {
      id: "decision",
      header: "Decision",
      cell: (job) =>
        pendingApproval(job) &&
        writesEnabled &&
        canManagePoolJobs(session, job.poolId, "approve-github-job") ? (
          <div className="flex gap-2">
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
          </div>
        ) : (
          "—"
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
      caption="Held GitHub jobs"
      empty={{ message: "No held jobs on this page." }}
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
export function heldJobUrl(job: Hold) {
  return `https://github.com/${job.repository}/actions/runs/${job.runId}/job/${job.id}`;
}

export function useHeldJobs(
  access: { githubUserId: number; pools: "*" | readonly string[] },
  poolId: string,
  enabled: boolean,
  before: number | null = null,
) {
  const url =
    path +
    "?pool=" +
    encodeURIComponent(poolId) +
    (before ? "&before=" + before : "");
  return useQuery(
    {
      queryKey: ["github-holds", access.githubUserId, access.pools, url],
      queryFn: ({ signal }) => fetchJson<Page>(url, signal),
      enabled,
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
  const query = useHeldJobs(session, poolId, true, before);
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
