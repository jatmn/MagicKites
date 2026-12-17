import {
  ProviderError,
  readProviderJson,
  readProviderResponse,
  type ProviderFetch,
} from "./http.ts";

interface Author {
  user?: { login?: string };
  author_association?: string;
}
interface Pull extends Author {
  number?: number;
  head?: { repo?: { id?: number } | null; sha?: string; ref?: string };
  base?: { repo?: { id?: number } };
}
export interface TriggerRun {
  id: number;
  run_attempt: number;
  event: string;
  actor?: { login?: string };
  triggering_actor?: { login?: string };
  repository?: { id?: number };
  head_repository?: {
    id?: number;
    full_name?: string;
    owner?: { login?: string };
  };
  head_sha?: string;
  head_branch?: string;
  pull_requests?: Pull[];
  comment?: Author;
  review?: Author;
}

export function login(user?: { login?: string }) {
  return typeof user?.login === "string" &&
    /^[\w-]+(?:\[bot\])?$/.test(user.login)
    ? user.login
    : null;
}

/** Show a job's pull request only when GitHub links exactly one in the run's repository. */
export function linkedPull(run: TriggerRun) {
  const linked =
    run.pull_requests?.length === 1 ? run.pull_requests[0] : undefined;
  const number = linked?.number;
  return typeof number === "number" &&
    Number.isSafeInteger(number) &&
    number > 0 &&
    linked?.base?.repo?.id !== undefined &&
    linked.base.repo.id === run.repository?.id
    ? number
    : null;
}

/** The head repository name is display evidence only. Policy uses its ID. */
export function headRepository(run: TriggerRun) {
  const name = run.head_repository?.full_name;
  return typeof name === "string" &&
    /^[\w.-]+\/[\w.-]+$/.test(name) &&
    name.length <= 200
    ? name
    : null;
}

function association(author?: Author) {
  return typeof author?.author_association === "string" &&
    /^[A-Z_]+$/.test(author.author_association)
    ? author.author_association
    : null;
}

/** Reruns still execute the original actor's event. A workflow_job sender or a
 * later review on the same PR is never evidence of who authored that event.
 * `issue` is the job's reserved `magickites-issue-<N>` label, if it has exactly one. */
export async function triggerEvidence(
  run: TriggerRun,
  repository: number,
  url: string,
  fetch: ProviderFetch,
  headers: Record<string, string>,
  pullHeaders: () => Promise<Record<string, string>>,
  signal: AbortSignal,
  issue: number | null = null,
) {
  if (run.repository && run.repository.id !== repository)
    throw new ProviderError("invalid-response");
  const head = run.head_repository?.id;
  const linked =
    run.pull_requests?.length === 1 ? run.pull_requests[0] : undefined;
  let actor = login(run.actor);
  let relation: string | null = null;
  let fork: boolean | null = null;
  let pullNumber: number | null = null;
  const fromHead = (id?: number) =>
    Number.isSafeInteger(id) && id! > 0 ? id !== repository : null;
  if (["push", "workflow_dispatch", "schedule"].includes(run.event)) {
    fork = head === undefined ? false : fromHead(head);
  } else if (
    run.event === "pull_request" ||
    run.event === "pull_request_target"
  ) {
    const linkedHead = linked?.head?.repo?.id;
    const agrees = (pull: Pull) =>
      pull.base?.repo?.id === repository &&
      fromHead(pull.head?.repo?.id) !== null &&
      (head === undefined || pull.head?.repo?.id === head) &&
      (linkedHead === undefined || pull.head?.repo?.id === linkedHead);
    let pull = linked && agrees(linked) ? linked : undefined;
    const number = linked?.number;
    const lookupNumber =
      Number.isSafeInteger(number) &&
      number! > 0 &&
      (!login(pull?.user) || !association(pull)) &&
      (linked?.base?.repo?.id === undefined ||
        linked.base.repo.id === repository) &&
      (head === undefined || linkedHead === undefined || head === linkedHead);
    // Fork runs can omit the link. A branch name or a run actor alone
    // cannot identify the author. Require an exact commit and repository match.
    const sha = run.head_sha;
    const lookupHead =
      run.event === "pull_request" &&
      !run.pull_requests?.length &&
      fromHead(head) !== null &&
      typeof sha === "string" &&
      /^[0-9a-f]{40}$/.test(sha);
    if (lookupNumber || lookupHead) {
      // The base repository's commit API can omit open PRs from forks.
      // Ask for two results to detect ambiguity without walking the full list.
      const owner = login(run.head_repository?.owner);
      const path = lookupNumber
        ? "/pulls/" + number
        : owner && run.head_branch
          ? "/pulls?" +
            new URLSearchParams({
              head: owner + ":" + run.head_branch,
              state: "all",
              per_page: "2",
            })
          : "/commits/" + sha + "/pulls?per_page=2";
      try {
        const result = await readProviderResponse({
          fetch,
          signal,
          headers: await pullHeaders(),
          retry: false,
          url: new URL(url + path),
        });
        if (lookupNumber) {
          const details = result.data as Pull;
          pull =
            details?.number === number && agrees(details) ? details : undefined;
        } else if (Array.isArray(result.data) && !result.headers.has("link")) {
          // A fork can reuse the branch for a later PR with a different head.
          const matches = (result.data as Pull[]).filter(
            (candidate) =>
              candidate &&
              agrees(candidate) &&
              candidate.head?.sha === sha &&
              (!run.head_branch || candidate.head?.ref === run.head_branch),
          );
          if (matches.length === 1) pull = matches[0];
        }
      } catch (error) {
        // A missing PR or an invalid optional permission leaves the author
        // unverified. Other failures, including rate limits, must be retried.
        if (!(
          error instanceof ProviderError &&
          (error.status === 404 || error.status === 422)
        ))
          throw error;
      }
    }
    actor = login(pull?.user);
    relation = actor ? association(pull) : null;
    const resolved = pull?.number;
    if (
      typeof resolved === "number" &&
      Number.isSafeInteger(resolved) &&
      resolved > 0
    )
      pullNumber = resolved;
    fork =
      fromHead(pull?.head?.repo?.id) ??
      (run.event === "pull_request" ? fromHead(head) : null);
    if (fromHead(head) || fromHead(linked?.head?.repo?.id)) fork = true;
  } else if (
    [
      "issue_comment",
      "pull_request_review",
      "pull_request_review_comment",
    ].includes(run.event)
  ) {
    const author =
      run.event === "pull_request_review" ? run.review : run.comment;
    // The runs API normally identifies the original actor but omits the
    // comment ID. Never guess an association by scanning nearby comments.
    if (author) {
      actor = login(author.user);
      relation = actor ? association(author) : null;
    }
    const runFork = fromHead(head);
    const linkedForks =
      run.pull_requests?.map((pull) => fromHead(pull?.head?.repo?.id)) ?? [];
    // An issue_comment workflow always comes from the default branch, so its
    // runs-on labels are the maintainer's. Other events can be fork-controlled.
    if (
      run.event === "issue_comment" &&
      issue !== null &&
      Number.isSafeInteger(issue) &&
      issue > 0 &&
      runFork !== true &&
      !linkedForks.includes(true)
    ) {
      let target: boolean | null = null;
      try {
        const { data } = await readProviderResponse({
          fetch,
          signal,
          headers: await pullHeaders(),
          retry: false,
          url: new URL(url + "/pulls/" + issue),
        });
        const pull = data as Pull | null;
        if (pull?.number === issue && pull.base?.repo?.id === repository) {
          pullNumber = issue;
          // A deleted fork leaves the head repository null.
          target =
            pull.head?.repo === null ? true : fromHead(pull.head?.repo?.id);
        }
      } catch (error) {
        // A plain issue has no pull request. Retry other failures.
        if (!(
          error instanceof ProviderError &&
          (error.status === 404 || error.status === 422)
        ))
          throw error;
      }
      linkedForks.push(target);
    }
    // Comment runs can use the default branch even when the target PR is a
    // fork. Require linked or labeled PR head evidence to classify the run
    // as non-fork.
    if (runFork === true || linkedForks.includes(true)) fork = true;
    else if (linkedForks.length > 0 && !linkedForks.includes(null))
      fork = false;
  } else {
    // Unknown event types may execute someone else's code.
    actor = null;
  }

  if (actor && !relation) {
    try {
      await readProviderJson({
        fetch,
        signal,
        headers,
        retry: false,
        successStatus: 204,
        discardBody: true,
        url: new URL(url + "/collaborators/" + encodeURIComponent(actor)),
      });
      relation = "COLLABORATOR";
    } catch (error) {
      // Only a 404 establishes non-membership. Let the durable lookup
      // schedule retry temporary errors before committing event evidence.
      if (!(error instanceof ProviderError && error.status === 404))
        throw error;
    }
  }
  return { actor, association: relation, fork, pull: pullNumber };
}
