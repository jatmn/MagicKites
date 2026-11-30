import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { rememberDashboardDestination } from "./dashboard-navigation.ts";
import { DashboardPageSlots } from "./dashboard-pages.tsx";
import { Button } from "./ui/button.tsx";

function DashboardShell() {
  return <>
      <a className="skip-link" href="#main" onClick={(event) => {
        event.preventDefault();
        document.getElementById("main")?.focus();
      }}>Skip to dashboard</a>
      <header className="masthead">
        <div className="masthead-content">
          <div className="brand">
            <span className="brand-mark" aria-hidden="true"></span>
            <span>Buildkite Magic Containers</span>
          </div>
          <div id="identity" className="identity" hidden>
            <span id="account-name"></span>
            <span className="role" id="account-role"></span>
          </div>
        </div>
      </header>

      <main id="main" tabIndex={-1}>
        <div className="page-heading">
          <div>
            <h1 id="dashboard-page-heading" tabIndex={-1}>Fleet</h1>
            <p id="fleet-update" className="update" hidden></p>
          </div>
          <Button id="refresh" hidden>Refresh</Button>
        </div>
        <p id="notice" className="notice" role="status">Checking your session…</p>
        <section id="sign-in" className="sign-in panel" aria-labelledby="sign-in-heading" hidden>
          <h2 id="sign-in-heading">Sign in to view your fleet</h2>
          <p>Use a GitHub account with access to this installation.</p>
          <Button variant="default" asChild><a href="/auth/github/start"
            onClick={() => rememberDashboardDestination(window)}>Sign in with GitHub</a></Button>
        </section>

        <DashboardPageSlots />
      </main>

      <dialog id="settings" className="settings-dialog"></dialog>
      <dialog id="fleet-maintenance-dialog" className="settings-dialog"></dialog>
      <dialog id="pool-create" className="settings-dialog"></dialog>

      <dialog id="details" aria-labelledby="detail-heading">
        <div className="dialog-head">
          <h2 id="detail-heading">Runner container</h2>
          <form method="dialog">
            <Button type="submit" autoFocus>Close</Button>
          </form>
        </div>
        <div id="detail-content"></div>
        <section id="runner-actions" className="dialog-section" hidden></section>
      </dialog>
  </>;
}

export function mountDashboard() {
  const mount = document.getElementById("dashboard");
  if (!mount) throw new Error("Missing dashboard mount");
  flushSync(() => createRoot(mount).render(<DashboardShell />));
}
