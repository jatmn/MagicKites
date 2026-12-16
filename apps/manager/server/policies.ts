import type { AuthenticatedPrincipal } from "../auth/github.ts";
import type { Capability, GitHubGrants } from "../auth/grants.ts";
import {
  parseScalingPolicy,
  parseStoredScalingPolicy,
  PolicyFieldError,
  type ScalingPolicy,
} from "../../../packages/control/activity/policy.ts";
import {
  evaluateSchedule,
  parseSchedule,
  preserveAvailabilityWhenDisabling,
  resolveAvailability,
  ScheduleFieldError,
} from "../../../packages/control/schedule/schedule.ts";
import {
  GuardFailedError,
  type BatchRunner,
} from "../../../packages/control/store/batch.ts";
import {
  readPoolPolicy,
  readPoolPolicyWithEvents,
  setPoolAvailability,
  setPoolCapacity,
  type PoolPolicy,
} from "../../../packages/control/store/policy.ts";

const policyPath =
  /^\/v1\/pools\/([a-z0-9][a-z0-9-]{0,62})\/(settings|schedule|override|operating-limit|scaling-policy|ceiling)$/;
const settingCapability: Record<string, Capability> = {
  schedule: "edit-schedule",
  override: "set-manual-override",
  "operating-limit": "set-operating-limit",
  "scaling-policy": "edit-scaling-policy",
  ceiling: "set-capacity-ceiling",
};

type PoolEvents = NonNullable<
  Awaited<ReturnType<typeof readPoolPolicyWithEvents>>
>["events"];

export interface PolicyRoutesOptions {
  readPrincipal(request: Request): Promise<AuthenticatedPrincipal | null>;
  grants: GitHubGrants;
  store: BatchRunner;
  now?: () => number;
  /** Called after an accepted change, so the control loop applies it at once. */
  onChanged?: () => void;
}

class RequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly field?: string,
    readonly detail?: string,
  ) {
    super(code);
  }
}

function reply(data: unknown, status = 200): Response {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

function record(value: unknown, field?: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new RequestError(400, "invalid-field", field);
  return value as Record<string, unknown>;
}

function count(
  input: Record<string, unknown>,
  field: string,
  min: number,
  max: number,
): number {
  const value = input[field];
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new RequestError(
      400,
      "invalid-field",
      field,
      `Enter a whole number between ${min} and ${max}.`,
    );
  }
  return value;
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  if (
    !request.headers
      .get("Content-Type")
      ?.toLowerCase()
      .startsWith("application/json")
  ) {
    throw new RequestError(415, "json-required");
  }
  try {
    return record(await request.json());
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(400, "invalid-body");
  }
}

/** An override still in force, or null once it has expired. */
function activeOverride(
  policy: PoolPolicy,
  now: number,
): PoolPolicy["override"] {
  const { override } = policy;
  return override && (override.until === null || now < override.until)
    ? override
    : null;
}

/** A short fingerprint of the schedule and override, which their editors must name. */
function settingsVersion(policy: PoolPolicy): string {
  const text = JSON.stringify([
    policy.scheduleJson,
    policy.override,
    policy.fleetStop,
  ]);
  return new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 16);
}

/** The settings view: stored values, effective limits and the schedule preview. */
function present(policy: PoolPolicy, now: number, events: PoolEvents = []) {
  const schedule = policy.scheduleJson
    ? parseSchedule(JSON.parse(policy.scheduleJson))
    : null;
  const state = schedule ? evaluateSchedule(schedule, now) : null;
  const ceiling = policy.adminCeiling ?? 0;
  const operatingMaximum = Math.min(
    policy.operatingMaximum ?? ceiling,
    ceiling,
  );
  let scaling: ScalingPolicy | null = null;
  if (policy.scalingJson !== null) {
    try {
      scaling = parseStoredScalingPolicy(policy.scalingJson);
    } catch {
      // Keep the settings editable so an operator can replace the invalid value.
    }
  }
  // Saved targets above today's limits are kept and shown with the values they take now.
  const clamp = (value: unknown) =>
    typeof value === "number" ? Math.min(value, operatingMaximum) : value;
  const override = activeOverride(policy, now);
  const availability = resolveAvailability(state, override, now);
  return {
    poolId: policy.poolId,
    routingBackend: policy.routingBackend,
    revision: policy.revision,
    settingsVersion: settingsVersion(policy),
    policyRevision: policy.policyRevision,
    powerOff: policy.powerOff,
    ...(policy.imageVariant ? { imageVariant: policy.imageVariant } : {}),
    schedule,
    override,
    availability,
    // The target the pool actually runs at once today's limits apply.
    effectiveTarget:
      availability.open && typeof availability.target === "number"
        ? Math.min(availability.target, operatingMaximum)
        : null,
    nextTransition: state?.nextTransition ?? null,
    adminCeiling: policy.adminCeiling,
    operatingMaximum: policy.operatingMaximum,
    effectiveOperatingMaximum: operatingMaximum,
    scaling,
    ...(scaling === null && policy.scalingJson !== null
      ? { scalingInvalid: true }
      : {}),
    effectiveScaling: scaling && {
      ...scaling,
      ...("fixedCount" in scaling
        ? { fixedCount: clamp(scaling.fixedCount) }
        : {}),
      ...("idleMin" in scaling ? { idleMin: clamp(scaling.idleMin) } : {}),
      ...("busyTarget" in scaling
        ? { busyTarget: clamp(scaling.busyTarget) }
        : {}),
    },
    changedBy: policy.changedBy,
    changedAt: policy.changedAt,
    history: events,
  };
}

/**
 * Pool settings editors: schedule, manual override, operating limit,
 * scaling policy and the Admin ceiling. Each route checks the current grant
 * for the pool, CSRF on writes, and the revision the editor read.
 */
export function createPolicyRoutes(options: PolicyRoutesOptions) {
  const now = options.now ?? Date.now;

  async function authorize(
    request: Request,
    poolId: string,
    capability: Capability,
  ) {
    const user = await options.readPrincipal(request);
    if (!user) throw new RequestError(401, "authentication-required");
    // A pool outside the grant is reported as missing, as on the read routes.
    if (!options.grants.allows(user, "view-policy", { kind: "pool", poolId }))
      throw new RequestError(404, "not-found");
    if (!options.grants.allows(user, capability, { kind: "pool", poolId }))
      throw new RequestError(403, "forbidden");
    return user;
  }

  async function finish(
    revision: number | null,
    poolId: string,
  ): Promise<Response> {
    if (revision === null) {
      const latest = await readPoolPolicy(options.store, poolId);
      return reply(
        {
          error: "revision-conflict",
          settings: latest && present(latest, now()),
        },
        409,
      );
    }
    options.onChanged?.();
    const latest = await readPoolPolicyWithEvents(options.store, poolId);
    return reply({
      settings: latest && present(latest.policy, now(), latest.events),
    });
  }

  async function handle(
    request: Request,
    poolId: string,
    setting: string,
  ): Promise<Response> {
    if (setting === "settings") {
      if (request.method !== "GET")
        throw new RequestError(405, "method-not-allowed");
      await authorize(request, poolId, "view-policy");
      const loaded = await readPoolPolicyWithEvents(options.store, poolId);
      if (!loaded) throw new RequestError(404, "not-found");
      return reply({ settings: present(loaded.policy, now(), loaded.events) });
    }
    if (request.method !== "PUT")
      throw new RequestError(405, "method-not-allowed");
    const needed = settingCapability[setting];
    if (!needed) throw new RequestError(404, "not-found");
    const user = await authorize(request, poolId, needed);
    const policy = await readPoolPolicy(options.store, poolId);
    if (!policy) throw new RequestError(404, "not-found");
    const body = await readJson(request);
    const time = now();
    // Schedule and override edits name the settings they changed; capacity edits name the policy revision.
    const availabilityEdit = setting === "schedule" || setting === "override";
    if (availabilityEdit && body.settingsVersion !== settingsVersion(policy)) {
      if (typeof body.settingsVersion !== "string")
        throw new RequestError(400, "invalid-field", "settingsVersion");
      return reply(
        { error: "revision-conflict", settings: present(policy, time) },
        409,
      );
    }
    const revision = availabilityEdit
      ? 0
      : count(body, "revision", 0, Number.MAX_SAFE_INTEGER - 1);
    const expected = {
      scheduleJson: policy.scheduleJson,
      override: policy.override,
      fleetStop: policy.fleetStop,
    };
    const ceiling = policy.adminCeiling ?? 0;
    const operatingMaximum = Math.min(
      policy.operatingMaximum ?? ceiling,
      ceiling,
    );

    // The control loop applies schedules and manual starts and stops only through a scaling policy,
    // so without one they would be saved and shown but change nothing.
    const turnsOn =
      (setting === "schedule" && body.schedule !== null) ||
      (setting === "override" && body.override !== null);
    if (turnsOn && !policy.scalingJson)
      throw new RequestError(422, "scaling-policy-required");

    switch (setting) {
      case "schedule": {
        let scheduleJson: string | null = null;
        // Only an override still in force carries over; an expired one is dropped.
        let override = activeOverride(policy, time);
        if (body.schedule === null) {
          // Turning the schedule off keeps the pool as it is now until someone changes it.
          if (policy.scheduleJson) {
            const state = evaluateSchedule(
              parseSchedule(JSON.parse(policy.scheduleJson)),
              time,
            );
            const availability = resolveAvailability(state, override, time);
            override = {
              count: null,
              ...preserveAvailabilityWhenDisabling(availability),
            };
          }
        } else {
          try {
            const schedule = parseSchedule(body.schedule);
            if (schedule.openingTarget > operatingMaximum) {
              throw new RequestError(
                422,
                "exceeds-operating-maximum",
                "openingTarget",
                `Enter at most ${operatingMaximum}, the pool's maximum runners right now.`,
              );
            }
            scheduleJson = JSON.stringify(schedule);
            // A persistent stop remains in force until explicitly changed.
            if (override && !policy.fleetStop) {
              override = {
                ...override,
                until: evaluateSchedule(schedule, time).nextTransition.at,
              };
            }
          } catch (error) {
            if (error instanceof ScheduleFieldError)
              throw new RequestError(
                400,
                "invalid-field",
                error.field,
                error.message,
              );
            throw error;
          }
        }
        const saved = await setPoolAvailability(options.store, {
          poolId,
          expected,
          scheduleJson,
          override,
          kind: "schedule",
          actorId: String(user.githubUserId),
          now: time,
        });
        return finish(saved ? 1 : null, poolId);
      }
      case "override": {
        let override: PoolPolicy["override"] = null;
        if (body.override !== null) {
          const input = record(body.override, "override");
          if (input.kind !== "open" && input.kind !== "stop")
            throw new RequestError(400, "invalid-field", "kind");
          const target =
            input.kind === "open" &&
            input.count !== undefined &&
            input.count !== null
              ? count(input, "count", 1, operatingMaximum)
              : null;
          // With a schedule, a manual start or stop lasts until its next boundary.
          const until = policy.scheduleJson
            ? evaluateSchedule(
                parseSchedule(JSON.parse(policy.scheduleJson)),
                time,
              ).nextTransition.at
            : null;
          override = { kind: input.kind, count: target, until };
        }
        const saved = await setPoolAvailability(options.store, {
          poolId,
          expected,
          scheduleJson: policy.scheduleJson,
          override,
          kind: "override",
          actorId: String(user.githubUserId),
          now: time,
        });
        return finish(saved ? 1 : null, poolId);
      }
      case "operating-limit": {
        const value = count(body, "operatingMaximum", 0, ceiling);
        const saved = await setPoolCapacity(options.store, {
          poolId,
          expectedRevision: revision,
          operatingMaximum: value,
          actorId: String(user.githubUserId),
          now: time,
        });
        return finish(saved, poolId);
      }
      case "scaling-policy": {
        try {
          const parsed = parseScalingPolicy(body.policy, operatingMaximum);
          const saved = await setPoolCapacity(options.store, {
            poolId,
            expectedRevision: revision,
            scalingJson: JSON.stringify(parsed),
            actorId: String(user.githubUserId),
            now: time,
          });
          return finish(saved, poolId);
        } catch (error) {
          if (
            error instanceof GuardFailedError &&
            error.guard === "queue-in-use"
          ) {
            throw new RequestError(
              422,
              error.guard,
              "mode",
              "Queue scaling requires a dedicated queue. Another pool uses this queue.",
            );
          }
          if (error instanceof PolicyFieldError)
            throw new RequestError(
              400,
              "invalid-field",
              error.field,
              error.message,
            );
          throw error;
        }
      }
      case "ceiling": {
        // A lower ceiling is accepted even below saved targets; they are clamped when evaluated.
        const value = count(body, "adminCeiling", 0, 1_000);
        const saved = await setPoolCapacity(options.store, {
          poolId,
          expectedRevision: revision,
          adminCeiling: value,
          actorId: String(user.githubUserId),
          now: time,
        });
        return finish(saved, poolId);
      }
    }
    throw new RequestError(404, "not-found");
  }

  return async function route(request: Request): Promise<Response> {
    const match = policyPath.exec(new URL(request.url).pathname);
    try {
      if (!match) throw new RequestError(404, "not-found");
      return await handle(request, match[1]!, match[2]!);
    } catch (error) {
      if (error instanceof RequestError) {
        return reply(
          {
            error: error.code,
            ...(error.field ? { field: error.field } : {}),
            ...(error.detail ? { message: error.detail } : {}),
          },
          error.status,
        );
      }
      return reply({ error: "policy-unavailable" }, 503);
    }
  };
}
