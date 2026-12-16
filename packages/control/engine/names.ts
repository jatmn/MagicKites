// One slot placeholder, %d or a zero-padded %0Nd, inside a Bunny app name.
const patternShape = /^([a-z0-9][a-z0-9-]*)?%(0[1-9])?d([a-z0-9-]*)$/;
const appName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function validNamePattern(pattern: string): boolean {
  const match = patternShape.exec(pattern);
  return (
    match !== null &&
    !!match[1] &&
    appName.test(runnerName(pattern, 1)) &&
    appName.test(runnerName(pattern, 999))
  );
}

/** The literal text before the slot. Every runner app in the pool starts with it. */
export function namePrefix(pattern: string): string {
  return pattern.slice(0, pattern.indexOf("%"));
}

export function runnerName(pattern: string, slot: number): string {
  const match = patternShape.exec(pattern);
  if (!match || !Number.isSafeInteger(slot) || slot < 1)
    throw new RangeError("Invalid runner name pattern or slot");
  const width = match[2] ? Number(match[2].slice(1)) : 0;
  return `${match[1] ?? ""}${String(slot).padStart(width, "0")}${match[3]}`;
}

/** Whether a name can be generated for a slot by this pattern. */
export function matchesRunnerName(pattern: string, name: string): boolean {
  const match = patternShape.exec(pattern);
  if (!match) return false;
  const prefix = match[1] ?? "";
  const suffix = match[3]!;
  if (!name.startsWith(prefix) || !name.endsWith(suffix)) return false;
  const digits = name.slice(prefix.length, name.length - suffix.length);
  if (!/^[0-9]+$/.test(digits)) return false;
  const slot = Number(digits);
  return (
    Number.isSafeInteger(slot) && slot > 0 && runnerName(pattern, slot) === name
  );
}

/** The lowest slot no live runner uses. */
export function freeSlot(used: Iterable<number>): number {
  const taken = new Set(used);
  let slot = 1;
  while (taken.has(slot)) slot++;
  return slot;
}
