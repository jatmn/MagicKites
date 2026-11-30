import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { useState } from "react";
import { rememberDashboardDestination } from "./dashboard-navigation.ts";
import { DashboardPageSlots } from "./dashboard-pages.tsx";
import { Button } from "./ui/button.tsx";

type Theme = "system" | "light" | "dark";
const themeKey = "magickites.theme";

function readTheme(): Theme {
  try {
    const saved = localStorage.getItem(themeKey);
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    // The system theme still works if storage is unavailable.
  }
  return "system";
}

function applyTheme(theme: Theme) {
  if (theme === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
}

function ThemeControl({ initial }: { initial: Theme }) {
  const [theme, setTheme] = useState(initial);
  return <label className="theme-control">Theme
    <select value={theme} onChange={(event) => {
      const next = event.target.value as Theme;
      applyTheme(next);
      setTheme(next);
      try { localStorage.setItem(themeKey, next); } catch {
        // Keep the selection for this page when storage is unavailable.
      }
    }}>
      <option value="system">System</option>
      <option value="light">Light</option>
      <option value="dark">Dark</option>
    </select>
  </label>;
}

function DashboardShell({ theme }: { theme: Theme }) {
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
          <div className="header-controls">
            <div id="identity" className="identity" hidden>
              <span id="account-name"></span>
              <span className="role" id="account-role"></span>
            </div>
            <ThemeControl initial={theme} />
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
        <p id="notice" className="notice" data-tone="loading" role="status">Checking your session…</p>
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
  const theme = readTheme();
  applyTheme(theme);
  flushSync(() => createRoot(mount).render(<DashboardShell theme={theme} />));
}
