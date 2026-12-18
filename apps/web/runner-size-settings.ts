import { useSyncExternalStore } from "react";
import type {
  PodResourceCeiling,
  RunnerSizeSettings,
} from "../../packages/control/store/runner-resources.ts";
import { fetchJson } from "./queries.ts";
import {
  runnerSizeCatalog,
  setRunnerSizeCatalog,
  subscribeRunnerSizeCatalog,
} from "./runner-size-catalog.ts";

/** What `GET /v1/settings/runner-sizes` returns. */
export interface RunnerSizeSettingsView extends RunnerSizeSettings {
  revision: number;
  podCeiling: PodResourceCeiling;
}

export const runnerSizesPath = "/v1/settings/runner-sizes";

/** The current catalog; the component re-renders when it loads or an admin saves. */
export function useRunnerSizeCatalog(): RunnerSizeSettings {
  return useSyncExternalStore(
    subscribeRunnerSizeCatalog,
    runnerSizeCatalog,
    runnerSizeCatalog,
  );
}

/** Read the catalog into the shared store. Built-in sizes stay in use while it is unavailable. */
export async function loadRunnerSizeCatalog(
  signal?: AbortSignal,
): Promise<RunnerSizeSettingsView> {
  const view = await fetchJson<RunnerSizeSettingsView>(runnerSizesPath, signal);
  setRunnerSizeCatalog(view);
  return view;
}
