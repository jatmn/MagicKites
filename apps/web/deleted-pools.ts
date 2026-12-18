import { useSyncExternalStore } from "react";

// The fleet response lists the deleted (archived) pools the signed-in user may see.
// History keeps their IDs, so views that would link to one show its name instead.
let deletedPools: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

export function setDeletedPools(poolIds: readonly string[]): void {
  if (
    poolIds.length === deletedPools.size &&
    poolIds.every((id) => deletedPools.has(id))
  )
    return;
  deletedPools = new Set(poolIds);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const snapshot = () => deletedPools;

/** The deleted pools; the component re-renders when the fleet reports a change. */
export function useDeletedPools(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
