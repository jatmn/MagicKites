/** Hash sorted IDs so the confirmation binds to the runner set regardless of order. */
export async function runnerSetDigest(runnerIds: readonly string[]): Promise<string> {
  const encoded = new TextEncoder().encode(JSON.stringify([...runnerIds].sort()));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoded));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
