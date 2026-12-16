import { parseArgs } from "node:util";
import { queueKeyPattern } from "../packages/providers/buildkite.ts";
import {
  ProviderError,
  providerErrorKind,
  readProviderJson,
  type ProviderFetch,
} from "../packages/providers/http.ts";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
// Match the runner's custom tag delimiters and reserved keys. Only preview exact values.
const exactTag = /^[A-Za-z0-9_.-]+=[^=,*\p{Cc}]+$/u;
const reservedTag =
  /^(?:queue|bunny-app-id|bunny-pod-id|bunny-region|runner-release)=/i;
const pageSize = 100;
const maxSlots = 100;
type Options = {
  queue: string;
  queueId: string;
  slots: number;
  tags: readonly string[];
};

function record(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ProviderError("invalid-response");
  return value as Record<string, unknown>;
}

function validate({ queue, queueId, slots, tags }: Options) {
  if (
    !queueKeyPattern.test(queue) ||
    !uuid.test(queueId) ||
    !Number.isSafeInteger(slots) ||
    slots < 0 ||
    slots > maxSlots ||
    tags.some((tag) => !exactTag.test(tag) || reservedTag.test(tag))
  ) {
    throw new ProviderError("invalid-request");
  }
}

/** Model available slots on one page. A page is never evidence for scale-in. */
export function preview(page: unknown, options: Options) {
  validate(options);
  const data = record(page);
  const queue = record(data.cluster_queue);
  const more = record(data.page_info).has_next_page;
  if (
    typeof queue.id !== "string" ||
    queue.id.toLowerCase() !== options.queueId.toLowerCase() ||
    typeof queue.dispatch_paused !== "boolean" ||
    typeof more !== "boolean" ||
    !Array.isArray(data.jobs) ||
    data.jobs.length > pageSize
  )
    throw new ProviderError("invalid-response");

  const rules = new Set(["queue=" + options.queue, ...options.tags]);
  const jobs = new Map<string, boolean>();
  for (const item of data.jobs) {
    const job = record(item);
    if (
      typeof job.id !== "string" ||
      !uuid.test(job.id) ||
      !Array.isArray(job.agent_query_rules) ||
      !job.agent_query_rules.every(
        (rule) => typeof rule === "string" && rule.length > 0,
      )
    ) {
      throw new ProviderError("invalid-response");
    }
    const id = job.id.toLowerCase();
    const matches = job.agent_query_rules.every((rule) => rules.has(rule));
    // A conflicting repeat cannot make an ineligible job eligible.
    jobs.set(id, matches && jobs.get(id) !== false);
  }
  const eligible = [...jobs.values()].filter(Boolean).length;
  return {
    mode: "preview",
    paused: queue.dispatch_paused,
    morePages: more,
    observed: jobs.size,
    eligible,
    unmatched: jobs.size - eligible,
    proposedSlots: queue.dispatch_paused
      ? 0
      : Math.min(eligible, options.slots),
  };
}

export async function readScheduled(
  stack: string,
  options: Options,
  token: string,
  request: ProviderFetch = globalThis.fetch,
) {
  validate(options);
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(stack) || !/^[!-~]+$/.test(token))
    throw new ProviderError("invalid-request");
  const url = new URL(
    "https://agent.buildkite.com/v3/stacks/" + stack + "/scheduled-jobs",
  );
  url.searchParams.set("queue_key", options.queue);
  url.searchParams.set("limit", String(pageSize));
  const page = await readProviderJson({
    url,
    headers: { Authorization: "Token " + token },
    fetch: request,
    retry: false,
    successStatus: 200,
  });
  return preview(page, options);
}

export interface StacksPreviewIo {
  out?: (message: string) => void;
  warn?: (message: string) => void;
  err?: (message: string) => void;
  readFile?: (path: string) => Promise<unknown>;
}

const liveWarning =
  "A live preview can mark the Buildkite queue Connected even when no runners are available.";

export async function runStacksPreview(
  args: string[],
  environment: Record<string, string | undefined> = process.env,
  io: StacksPreviewIo = {},
  request: ProviderFetch = globalThis.fetch,
): Promise<number> {
  const out = io.out ?? console.log;
  const warn = io.warn ?? console.warn;
  const err = io.err ?? console.error;
  const readFile = io.readFile ?? ((path: string) => Bun.file(path).json());
  const wantsJson = args.includes("--json");
  try {
    const { values } = parseArgs({
      args,
      options: {
        queue: { type: "string" },
        "queue-id": { type: "string" },
        slots: { type: "string" },
        tag: { type: "string", multiple: true },
        stack: { type: "string" },
        file: { type: "string" },
        json: { type: "boolean", default: false },
      },
    });
    const options = {
      queue: values.queue ?? "",
      queueId: values["queue-id"] ?? "",
      slots: Number(values.slots || NaN),
      tags: values.tag ?? [],
    };
    if (!!values.stack === !!values.file)
      throw new ProviderError("invalid-request");
    const warnings = values.stack ? [liveWarning] : [];
    if (values.stack && !values.json) warn(liveWarning);
    const result = values.file
      ? preview(await readFile(values.file), options)
      : await readScheduled(
          values.stack!,
          options,
          environment.BUILDKITE_STACK_AGENT_TOKEN ?? "",
          request,
        );
    out(
      JSON.stringify(
        values.json
          ? { ok: true, exitCode: 0, warnings, preview: result }
          : result,
        null,
        2,
      ),
    );
    return 0;
  } catch (error) {
    const kind = providerErrorKind(error);
    const message =
      "Stacks preview failed (" + kind + "). See tools/README.md.";
    if (wantsJson) {
      out(
        JSON.stringify(
          { ok: false, exitCode: 1, error: kind, message },
          null,
          2,
        ),
      );
    } else {
      err(message);
    }
    return 1;
  }
}

if (import.meta.main)
  process.exitCode = await runStacksPreview(process.argv.slice(2), process.env);
