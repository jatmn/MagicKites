import { useEffect, useState } from "react";
import { fetchResponse } from "./queries.ts";
import { send, type EditorSession } from "./settings.ts";
import { Button } from "./ui/button.tsx";
import { Card, CardTitle } from "./ui/card.tsx";

const path = "/v1/settings/github-app";
interface Directory {
  configured: boolean;
  revision: number;
  installations: { id: number; login: string; type: "User" | "Organization"; suspendedAt: number | null }[];
  repositories: { id: number; installationId: number; fullName: string; enabled: number; private: number }[];
}

export function Repositories({ data, busy, toggle }: {
  data: Directory; busy: boolean; toggle(id: number, enabled: boolean): void;
}) {
  const byInstallation = new Map<number, Directory["repositories"]>();
  for (const repo of data.repositories) {
    const rows = byInstallation.get(repo.installationId) ?? [];
    rows.push(repo);
    byInstallation.set(repo.installationId, rows);
  }
  if (!data.installations.length) return <p>Install the App on a personal account or organization, then refresh.</p>;
  return <>{data.installations.map(installation => {
    const rows = byInstallation.get(installation.id) ?? [];
    const suspended = installation.suspendedAt !== null;
    return <details key={installation.id}>
      <summary>{installation.login} · {installation.type === "User" ? "Personal" : "Organization"} · {suspended
        ? "Suspended" : rows.filter(row => row.enabled).length + " of " + rows.length + " enabled"}</summary>
      {!rows.length && <p>No repositories available.</p>}
      {rows.map(row => <div key={row.id} className="settings-actions">
        <label>
          <input type="checkbox" checked={!!row.enabled} disabled={busy || suspended}
            onChange={event => toggle(row.id, event.target.checked)} />
          {" "}{row.fullName} · {row.private ? "Private" : "Public"}
        </label>
      </div>)}
    </details>;
  })}</>;
}

export default function GitHubApp({ session }: { session: EditorSession }) {
  const [data, setData] = useState<Directory>();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  async function update(change?: object, signal?: AbortSignal) {
    setBusy(true);
    setMessage("");
    try {
      const response = change
        ? await send(path, session, "POST", { ...change, revision: data?.revision })
        : await fetchResponse(path, signal);
      const result = await response.json();
      if (!response.ok) {
        if ([401, 403].includes(response.status)) setData(undefined);
        setMessage(result.message ?? "Couldn’t load GitHub App settings.");
        return false;
      }
      setData(result);
      if (change) setMessage("GitHub App settings updated.");
      return true;
    } catch {
      if (!signal?.aborted) setMessage("Couldn’t confirm the settings. Reload to check the current selection.");
      return false;
    } finally {
      if (!signal?.aborted) setBusy(false);
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    void update(undefined, controller.signal);
    return () => controller.abort();
  }, []);

  return <Card>
    <CardTitle>GitHub App</CardTitle>
    <p>Choose which repositories MagicKites can use. New repositories start disabled.</p>
    {data && <details key={String(data.configured)} open={!data.configured}>
      <summary>{data.configured ? "Replace App credentials" : "Connect a GitHub App"}</summary>
      <p>Use <code>{location.origin}/github/events</code> as the App’s JSON webhook URL.</p>
      {data.configured && <p>Replacing credentials disables every repository until you enable it again.</p>}
      <form autoComplete="off" className="settings-actions" onSubmit={async event => {
        event.preventDefault();
        const form = event.currentTarget;
        const values = new FormData(form);
        const key = values.get("privateKey");
        if (!(key instanceof File) || !key.size || key.size > 16384) {
          setMessage("Select a PEM private key up to 16 KiB.");
          return;
        }
        let privateKey: string;
        try { privateKey = await key.text(); } catch { setMessage("Couldn’t read the private key."); return; }
        const saved = await update({
          action: "configure", appId: values.get("appId"), privateKey, webhookSecret: values.get("webhookSecret"),
        });
        if (saved) form.reset();
      }}>
        <label className="field">App ID<input name="appId" inputMode="numeric" pattern="[1-9][0-9]*" required /></label>
        <label className="field">Private key (.pem)<input name="privateKey" type="file" required /></label>
        <label className="field">Webhook secret<input name="webhookSecret" type="password" autoComplete="new-password" required /></label>
        <Button type="submit" variant="default" disabled={busy}>Save App</Button>
      </form>
    </details>}
    {data?.configured && <Repositories data={data} busy={busy}
      toggle={(id, enabled) => void update({ action: "repository", id, enabled })} />}
    <div className="settings-actions">
      {data?.configured && <Button disabled={busy} onClick={() => void update({ action: "refresh" })}>Refresh from GitHub</Button>}
      <Button disabled={busy} onClick={() => void update()}>Reload settings</Button>
      <p role="status">{busy ? "Loading GitHub App settings…" : message}</p>
    </div>
  </Card>;
}
