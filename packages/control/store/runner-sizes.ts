import { guard, GuardFailedError, type BatchRunner } from "./batch.ts";
import {
  defaultRunnerSizeSettings,
  RUNNER_SIZE_PRESETS,
  type NamedRunnerSize,
  type RunnerPresetId,
  type RunnerSizeSettings,
} from "./runner-resources.ts";

export interface StoredRunnerSizeSettings extends RunnerSizeSettings {
  revision: number;
}

const presetIds = new Set<string>(RUNNER_SIZE_PRESETS.map(({ id }) => id));

function parseDocument(text: unknown): RunnerSizeSettings {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(text));
  } catch {
    return defaultRunnerSizeSettings;
  }
  const document = (parsed ?? {}) as Record<string, unknown>;
  const namedSizes = Array.isArray(document.namedSizes)
    ? document.namedSizes.filter(
        (entry): entry is NamedRunnerSize =>
          typeof entry?.name === "string" &&
          Number.isSafeInteger(entry.cpuMillis) &&
          Number.isSafeInteger(entry.memoryMiB),
      )
    : [];
  const hiddenPresets = Array.isArray(document.hiddenPresets)
    ? document.hiddenPresets.filter((id): id is RunnerPresetId =>
        presetIds.has(id),
      )
    : [];
  return {
    namedSizes: namedSizes.map(({ name, cpuMillis, memoryMiB }) => ({
      name,
      cpuMillis,
      memoryMiB,
    })),
    hiddenPresets,
  };
}

export async function readRunnerSizeSettings(
  store: BatchRunner,
): Promise<StoredRunnerSizeSettings> {
  const [rows] = await store.runBatch([
    {
      sql: "SELECT revision, document FROM runner_size_settings WHERE id = 1",
    },
  ]);
  const row = rows?.[0];
  if (!row) return { revision: 0, ...defaultRunnerSizeSettings };
  return { revision: Number(row.revision), ...parseDocument(row.document) };
}

/** Save a validated document when the revision still matches. Returns the new revision, or null on a conflict. */
export async function saveRunnerSizeSettings(
  store: BatchRunner,
  expectedRevision: number,
  settings: RunnerSizeSettings,
): Promise<number | null> {
  try {
    const results = await store.runBatch([
      guard(
        "runner-size-revision",
        "(SELECT revision FROM runner_size_settings WHERE id = 1) = $revision",
        { $revision: expectedRevision },
      ),
      {
        sql: `UPDATE runner_size_settings SET revision = revision + 1, document = $document
              WHERE id = 1 RETURNING revision`,
        args: {
          $document: JSON.stringify({
            namedSizes: settings.namedSizes,
            hiddenPresets: settings.hiddenPresets,
          }),
        },
      },
    ]);
    return Number(results.at(-1)?.[0]?.revision);
  } catch (error) {
    if (
      error instanceof GuardFailedError &&
      error.guard === "runner-size-revision"
    )
      return null;
    throw error;
  }
}
