import type { ApiKind, ApiMeter, ApiPurpose } from "../../providers/http.ts";
import type { BatchRunner, BatchStatement } from "./batch.ts";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const retention = 30 * day;
type Provider = "Buildkite" | "Bunny";

interface Bucket {
  at: number;
  provider: Provider;
  api: ApiKind;
  purpose: ApiPurpose;
  requests: number;
  limited: number;
  errors: number;
}

interface Quota {
  provider: Provider;
  api: ApiKind;
  scope: "organization" | "user" | "account" | "query";
  observedAt: number;
  limit: number | null;
  remaining: number | null;
  resetAt: number | null;
  complexity: number | null;
}

interface ErrorCause {
  provider: Provider;
  api: ApiKind;
  purpose: ApiPurpose;
  cause: string;
  lastAt: number;
}

export interface ApiUsageReport {
  from: number;
  to: number;
  width: number;
  quotas: Quota[];
  buckets: Bucket[];
  /** Error classes seen in the range, newest first. */
  errorCauses: ErrorCause[];
}

function count(headers: Headers, name: string) {
  const value = headers.get(name);
  return value && /^\d+$/.test(value) && Number.isSafeInteger(Number(value))
    ? Number(value)
    : null;
}

/** Per-process counts. Only the timer and shutdown touch storage. */
export function createApiUsage(store: BatchRunner, now = Date.now) {
  const writer = crypto.randomUUID();
  const minutes = new Map<string, Bucket & { lastLimitedAt: number | null }>();
  const quotas = new Map<string, Quota>();
  const causes = new Map<string, ErrorCause>();
  let dirty = false;
  let saving: Promise<void> | undefined;

  function client(provider: Provider): ApiMeter {
    return (purpose, api = "REST") =>
      (outcome, headers, cause) => {
        const time = now();
        const at = time - (time % minute);
        const key = `${at}:${provider}:${api}:${purpose}`;
        const row = minutes.get(key) ?? {
          provider,
          api,
          purpose,
          at,
          requests: 0,
          limited: 0,
          errors: 0,
          lastLimitedAt: null,
        };
        row.requests++;
        if (outcome === "rate-limited") {
          row.limited++;
          row.lastLimitedAt = time;
        } else if (outcome === "error") {
          row.errors++;
          if (cause)
            causes.set(`${provider}:${api}:${purpose}:${cause}`, {
              provider,
              api,
              purpose,
              cause,
              lastAt: time,
            });
        }
        minutes.set(key, row);
        dirty = true;
        if (!headers) return;

        const remember = (
          scope: Quota["scope"],
          limit: number | null,
          remaining: number | null,
          resetAt: number | null,
          complexity: number | null,
        ) => {
          quotas.set(`${provider}:${api}:${scope}`, {
            provider,
            api,
            scope,
            observedAt: time,
            limit,
            remaining,
            resetAt,
            complexity,
          });
        };
        for (const prefix of ["RateLimit", "RateLimit-User", "X-RateLimit"]) {
          const limit = count(headers, prefix + "-Limit");
          const remaining = count(headers, prefix + "-Remaining");
          const reset = count(headers, prefix + "-Reset");
          if (limit === null && remaining === null && reset === null) continue;
          // Buildkite reports seconds until reset. Some X-RateLimit APIs use Unix seconds.
          const resetAt =
            reset === null
              ? null
              : reset * 1000 +
                (prefix === "X-RateLimit" && reset >= 1e9 ? 0 : time);
          const scope =
            prefix === "RateLimit-User"
              ? "user"
              : provider === "Buildkite"
                ? "organization"
                : "account";
          remember(
            scope,
            limit,
            remaining,
            resetAt !== null && resetAt <= 8.64e15 ? resetAt : null,
            null,
          );
        }
        const cost =
          api === "GraphQL"
            ? count(headers, "RateLimit-Complexity-Actual")
            : null;
        if (cost !== null) remember("query", null, null, null, cost);
      };
  }

  async function save() {
    const time = now();
    const currentHour = time - (time % hour);
    const compactBefore = currentHour - day;
    const retainFrom = currentHour + hour - retention;
    // Cap the retry buffer if the control store is offline for an extended period.
    for (const [key, row] of minutes)
      if (row.at < time - hour) minutes.delete(key);
    const snapshot = [...minutes].map(([key, row]) => ({
      key,
      row,
      requests: row.requests,
    }));
    const savedCauses = [...causes];
    dirty = false;
    try {
      await store.runBatch([
        {
          sql: `INSERT INTO api_usage_minutes
          SELECT value->>'$.at', value->>'$.provider', value->>'$.api', value->>'$.purpose', $writer,
            value->>'$.requests', value->>'$.limited', value->>'$.errors', value->>'$.lastLimitedAt'
          FROM json_each($rows) WHERE true
          ON CONFLICT DO UPDATE SET requests = excluded.requests, limited = excluded.limited,
            errors = excluded.errors, last_limited_at = excluded.last_limited_at
          WHERE excluded.requests > requests`,
          args: {
            $writer: writer,
            $rows: JSON.stringify(snapshot.map(({ row }) => row)),
          },
        },
        {
          sql: `INSERT INTO api_quotas
          SELECT value->>'$.provider', value->>'$.api', value->>'$.scope', value->>'$.observedAt',
            value->>'$.limit', value->>'$.remaining', value->>'$.resetAt', value->>'$.complexity'
          FROM json_each($quotas) WHERE true
          ON CONFLICT DO UPDATE SET observed_at = excluded.observed_at, quota_limit = excluded.quota_limit,
            remaining = excluded.remaining, reset_at = excluded.reset_at, complexity = excluded.complexity
          WHERE excluded.observed_at >= observed_at`,
          args: { $quotas: JSON.stringify([...quotas.values()]) },
        },
        {
          sql: `INSERT INTO api_error_causes
          SELECT value->>'$.provider', value->>'$.api', value->>'$.purpose', value->>'$.cause', value->>'$.lastAt'
          FROM json_each($causes) WHERE true
          ON CONFLICT DO UPDATE SET last_at = excluded.last_at WHERE excluded.last_at > last_at`,
          args: {
            $causes: JSON.stringify(savedCauses.map(([, cause]) => cause)),
          },
        },
        {
          sql: "DELETE FROM api_error_causes WHERE last_at < $from",
          args: { $from: retainFrom },
        },
        {
          // Fold closed hours outside the 24h view and the 1h retry buffer.
          // Moving the rows in one transaction makes retries and concurrent flushes safe.
          sql: `INSERT INTO api_usage_hours
          SELECT minute / ${hour} * ${hour} AS start, provider, api, purpose,
            sum(requests), sum(limited), sum(errors)
          FROM api_usage_minutes WHERE minute >= $from AND minute < $before
          GROUP BY start, provider, api, purpose`,
          args: { $from: retainFrom, $before: compactBefore },
        },
        {
          sql: "DELETE FROM api_usage_minutes WHERE minute < $before",
          args: { $before: compactBefore },
        },
        {
          sql: "DELETE FROM api_usage_hours WHERE hour < $from",
          args: { $from: retainFrom },
        },
      ]);
      for (const { key, row, requests } of snapshot) {
        if (row.at + minute <= time && row.requests === requests)
          minutes.delete(key);
      }
      for (const [key, cause] of savedCauses)
        if (causes.get(key) === cause) causes.delete(key);
    } catch (error) {
      dirty = true;
      throw error;
    }
  }

  async function flush() {
    if (saving) await saving;
    if (dirty && !saving)
      saving = save().finally(() => {
        saving = undefined;
      });
    return saving;
  }
  return { client, flush };
}

export const apiWindows = {
  "1h": [hour, minute],
  "24h": [day, hour],
  "30d": [retention, day],
} as const;

export async function readApiUsage(
  store: BatchRunner,
  now: number,
  range: keyof typeof apiWindows,
  admin: BatchStatement,
): Promise<ApiUsageReport> {
  const [duration, width] = apiWindows[range];
  // The long view spans 720 hour slots including the current partial hour.
  const resolution = range === "30d" ? hour : minute;
  const from = now - (now % resolution) + resolution - duration;
  const recent = `SELECT minute AS slot, provider, api, purpose, requests, limited, errors
    FROM api_usage_minutes WHERE minute >= $from AND minute <= $now`;
  const source =
    range === "30d"
      ? `${recent}
    UNION ALL SELECT hour, provider, api, purpose, requests, limited, errors
    FROM api_usage_hours WHERE hour >= $from AND hour <= $now`
      : recent;
  const [, quotas, buckets, errorCauses] = await store.runBatch([
    admin,
    {
      sql: `SELECT provider, api, scope, observed_at AS observedAt, quota_limit AS "limit",
      remaining, reset_at AS resetAt, complexity FROM api_quotas ORDER BY provider, api, scope`,
    },
    {
      sql: `SELECT $from + (slot - $from) / $width * $width AS at, provider, api, purpose,
      sum(requests) AS requests, sum(limited) AS limited, sum(errors) AS errors
      FROM (${source})
      GROUP BY at, provider, api, purpose ORDER BY at, provider, api, purpose`,
      args: { $from: from, $now: now, $width: width },
    },
    {
      sql: `SELECT provider, api, purpose, cause, last_at AS lastAt FROM api_error_causes
      WHERE last_at >= $from AND last_at <= $now ORDER BY last_at DESC, cause`,
      args: { $from: from, $now: now },
    },
  ]);
  return {
    from,
    to: now,
    width,
    quotas: quotas as unknown as Quota[],
    buckets: buckets as unknown as Bucket[],
    errorCauses: errorCauses as unknown as ErrorCause[],
  };
}

// Keep alert reads independent of the full history and in the existing fact batch.
export function apiPressure(now: number): BatchStatement {
  return {
    sql: `SELECT provider, api, scope FROM api_quotas
      WHERE quota_limit > 0 AND remaining * 5 <= quota_limit
        AND coalesce(reset_at, observed_at + 300000) > $now
      UNION ALL
      SELECT DISTINCT provider, api, 'limited' FROM api_usage_minutes
      WHERE minute >= $since - 60000 AND last_limited_at > $since`,
    args: { $now: now, $since: now - 5 * minute },
  };
}
