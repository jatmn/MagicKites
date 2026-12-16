import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { canManagePoolJobs, type JobsSession } from "./jobs-model.ts";
import { fetchJson, queries } from "./queries.ts";
import { send } from "./settings.ts";
import { Button } from "./ui/button.tsx";
import { Card, CardTitle } from "./ui/card.tsx";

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

interface Hold {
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

export function HeldJobs({
  jobs,
  session,
  busy,
  writesEnabled,
  decide,
}: {
  jobs: Hold[];
  session: JobsSession;
  busy: boolean;
  writesEnabled: boolean;
  decide(job: Hold, action: Decision): void;
}) {
  return (
    <div
      className="table-wrap"
      tabIndex={0}
      role="region"
      aria-label="Held GitHub jobs"
    >
      <table className="jobs-table">
        <thead>
          <tr>
            <th>Job</th>
            <th>Pool</th>
            <th>Trigger</th>
            <th>Policy and reason</th>
            <th>Decision</th>
          </tr>
        </thead>
        <tbody>
          {jobs.map((job) => (
            <tr key={job.id}>
              <td>
                <a
                  target="_blank"
                  rel="noopener noreferrer"
                  href={`https://github.com/${job.repository}/actions/runs/${job.runId}/job/${job.id}`}
                >
                  {job.repository} #{job.id}
                </a>
              </td>
              <td>{job.poolId}</td>
              <td>
                {job.event ?? "Unknown event"} · {job.actor ?? "Unknown actor"}{" "}
                · {job.association ?? "Unknown association"}
                {" · "}
                {job.fork === null
                  ? "Unknown head"
                  : job.fork
                    ? "Fork"
                    : "Base repository"}
              </td>
              <td>
                {job.policy} · {reasons[job.reason] ?? job.reason}
              </td>
              <td>
                {job.rejectedAt != null ? (
                  <>
                    Rejected by #{job.rejectedBy} ·{" "}
                    {new Date(job.rejectedAt).toLocaleString()}
                  </>
                ) : job.approvedAt != null ? (
                  <>
                    Approved by #{job.approvedBy} ·{" "}
                    {new Date(job.approvedAt).toLocaleString()}
                  </>
                ) : job.reason === "needs-approval" &&
                  writesEnabled &&
                  canManagePoolJobs(
                    session,
                    job.poolId,
                    "approve-github-job",
                  ) ? (
                  <div className="settings-actions">
                    <Button
                      disabled={busy}
                      onClick={() => decide(job, "approve")}
                    >
                      Approve
                    </Button>
                    <Button
                      disabled={busy}
                      onClick={() => decide(job, "reject")}
                    >
                      Reject
                    </Button>
                  </div>
                ) : (
                  "—"
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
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
  const url =
    path +
    "?pool=" +
    encodeURIComponent(poolId) +
    (before ? "&before=" + before : "");
  const query = useQuery(
    {
      queryKey: ["github-holds", session.githubUserId, session.pools, url],
      queryFn: ({ signal }) => fetchJson<Page>(url, signal),
      gcTime: 0,
      refetchInterval: 15_000,
    },
    queries,
  );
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
  if (query.isError) return <p role="alert">Couldn’t load GitHub job holds.</p>;
  const page = query.data;
  if (!page || (!page.jobs.length && !before && !message)) return null;
  return (
    <Card>
      <CardTitle>Held GitHub jobs</CardTitle>
      {message && <p role="status">{message}</p>}
      {page.jobs.length ? (
        <HeldJobs
          jobs={page.jobs}
          session={session}
          writesEnabled={page.writesEnabled}
          busy={busy}
          decide={decide}
        />
      ) : (
        <p>No held jobs on this page.</p>
      )}
      <div className="settings-actions">
        {before && <Button onClick={() => setBefore(null)}>Newest jobs</Button>}
        {page.next && (
          <Button onClick={() => setBefore(page.next)}>Older jobs</Button>
        )}
      </div>
    </Card>
  );
}
