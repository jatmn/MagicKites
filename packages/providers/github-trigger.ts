import { ProviderError, readProviderJson, type ProviderFetch } from "./http.ts";

interface Author {
  user?: { login?: string };
  author_association?: string;
}
interface Pull extends Author {
  number?: number;
  head?: { repo?: { id?: number } };
  base?: { repo?: { id?: number } };
}
export interface TriggerRun {
  id: number;
  run_attempt: number;
  event: string;
  actor?: { login?: string };
  triggering_actor?: { login?: string };
  repository?: { id?: number };
  head_repository?: { id?: number };
  pull_requests?: Pull[];
  comment?: Author;
  review?: Author;
}

export function login(user?: { login?: string }) {
  return typeof user?.login === "string" && /^[\w-]+(?:\[bot\])?$/.test(user.login) ? user.login : null;
}

function association(author?: Author) {
  return typeof author?.author_association === "string" && /^[A-Z_]+$/.test(author.author_association)
    ? author.author_association : null;
}

/** Reruns still execute the original actor's event. A workflow_job sender or a
 * later review on the same PR is never evidence of who authored that event. */
export async function triggerEvidence(run: TriggerRun, repository: number, url: string, fetch: ProviderFetch,
  headers: Record<string, string>, pullHeaders: () => Promise<Record<string, string>>, signal: AbortSignal) {
  if (run.repository && run.repository.id !== repository) throw new ProviderError("invalid-response");
  const head = run.head_repository?.id;
  const linked = run.pull_requests?.length === 1 ? run.pull_requests[0] : undefined;
  let actor = login(run.actor);
  let relation: string | null = null;
  let fork: boolean | null = null;
  const fromHead = (id?: number) => Number.isSafeInteger(id) && id! > 0 ? id !== repository : null;
  if (["push", "workflow_dispatch", "schedule"].includes(run.event)) {
    fork = head === undefined ? false : fromHead(head);
  } else if (run.event === "pull_request" || run.event === "pull_request_target") {
    let pull = linked;
    if (pull && (!login(pull.user) || !association(pull)) && Number.isSafeInteger(pull.number) && pull.number! > 0) {
      try {
        const details = await readProviderJson({ fetch, signal, headers: await pullHeaders(), retry: false,
          url: new URL(url + "/pulls/" + pull.number) }) as Pull;
        if (details?.number === pull.number && details.base?.repo?.id === repository) pull = details;
      } catch {
        // Missing optional Pull requests permission cannot establish authorship.
      }
    }
    if (pull?.base?.repo?.id !== undefined && pull.base.repo.id !== repository) pull = undefined;
    actor = login(pull?.user);
    relation = actor ? association(pull) : null;
    fork = fromHead(pull?.head?.repo?.id) ?? (run.event === "pull_request" ? fromHead(head) : null);
    if (fromHead(head) || fromHead(linked?.head?.repo?.id)) fork = true;
  } else if (["issue_comment", "pull_request_review", "pull_request_review_comment"].includes(run.event)) {
    const author = run.event === "pull_request_review" ? run.review : run.comment;
    // The runs API normally identifies the original actor but omits the
    // comment ID. Never guess an association by scanning nearby comments.
    if (author) {
      actor = login(author.user);
      relation = actor ? association(author) : null;
    }
    fork = fromHead(linked?.head?.repo?.id);
    if (fromHead(head)) fork = true;
  } else {
    // Unknown event types may execute someone else's code.
    actor = null;
  }

  if (actor && !relation) {
    try {
      await readProviderJson({ fetch, signal, headers, retry: false, successStatus: 204, discardBody: true,
        url: new URL(url + "/collaborators/" + encodeURIComponent(actor)) });
      relation = "COLLABORATOR";
    } catch {
      // No affirmative repository association. Treat as a non-contributor.
    }
  }
  return { actor, association: relation, fork };
}
