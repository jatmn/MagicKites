import {
  defaultRunnerSizeSettings,
  type RunnerSizeSettings,
} from "../../packages/control/store/runner-resources.ts";

// One installation-wide catalog from Admin → Settings → Runner sizes, shared
// by the size choices and every size display. Built-in sizes apply until it loads.
let catalog: RunnerSizeSettings = defaultRunnerSizeSettings;
const listeners = new Set<() => void>();

export function runnerSizeCatalog(): RunnerSizeSettings {
  return catalog;
}

export function setRunnerSizeCatalog(next: RunnerSizeSettings) {
  if (
    JSON.stringify(next.namedSizes) === JSON.stringify(catalog.namedSizes) &&
    JSON.stringify(next.hiddenPresets) === JSON.stringify(catalog.hiddenPresets)
  )
    return;
  catalog = { namedSizes: next.namedSizes, hiddenPresets: next.hiddenPresets };
  for (const listener of listeners) listener();
}

export function subscribeRunnerSizeCatalog(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
