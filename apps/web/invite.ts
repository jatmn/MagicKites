const prefix = "#invite=";

export function inviteUrl(origin: string, token: string) {
  return new URL("/" + prefix + token, origin).href;
}

export function isInvite(hash: string) {
  return hash.startsWith(prefix);
}

interface InviteBrowser {
  location: Pick<Location, "hash" | "replace">;
  history: Pick<History, "replaceState">;
  fetch(url: string, init: RequestInit): Promise<Response>;
}

export async function startInvite(browser: InviteBrowser, signal: AbortSignal) {
  const hash = browser.location.hash;
  if (!isInvite(hash)) return;
  browser.history.replaceState(null, "", "/");
  const token = hash.slice(prefix.length);
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error("Invalid invite");
  const response = await browser.fetch("/auth/github/start", {
    method: "POST",
    mode: "same-origin",
    referrerPolicy: "same-origin",
    redirect: "error",
    headers: { "Content-Type": "text/plain" },
    body: token,
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  if (!response.ok) throw new Error("Invite sign-in failed");
  const { location } = await response.json();
  const url = new URL(location);
  if (
    url.origin !== "https://github.com" ||
    url.pathname !== "/login/oauth/authorize"
  ) {
    throw new Error("Invalid sign-in destination");
  }
  if (!signal.aborted) browser.location.replace(url.href);
}
