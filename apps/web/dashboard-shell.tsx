import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { useState } from "react";
import {
  navigationShortcuts,
  rememberDashboardDestination,
} from "./dashboard-navigation.ts";
import { DashboardPageSlots } from "./dashboard-pages.tsx";
import { ActionButton, IconButton } from "./ui/icon-button.tsx";
import { Toaster } from "./ui/toast.tsx";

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
  return (
    <label className="theme-control">
      Theme
      <select
        value={theme}
        onChange={(event) => {
          const next = event.target.value as Theme;
          applyTheme(next);
          setTheme(next);
          try {
            localStorage.setItem(themeKey, next);
          } catch {
            // Keep the selection for this page when storage is unavailable.
          }
        }}
      >
        <option value="system">System</option>
        <option value="light">Light</option>
        <option value="dark">Dark</option>
      </select>
    </label>
  );
}

export function DashboardShell({ theme }: { theme: Theme }) {
  return (
    <>
      <a
        className="skip-link"
        href="#main"
        onClick={(event) => {
          event.preventDefault();
          document.getElementById("main")?.focus();
        }}
      >
        Skip to dashboard
      </a>
      <header className="masthead">
        <div className="masthead-content">
          <a className="brand" href="#/fleet">
            <svg
              width="32"
              height="36"
              viewBox="0 0 32 36"
              fill="none"
              aria-hidden="true"
            >
              <path fill="var(--brand-primary)" d="M2 10 23 1l7 13-17 14z" />
              <path fill="var(--brand-light)" d="M2 10 23 1l-5 11z" />
              <path fill="var(--brand-deep)" d="m13 28 5-16 12 2z" />
              <path
                d="M13 27q-1 6-7 6"
                stroke="var(--brand-primary)"
                strokeWidth="2"
                strokeLinecap="round"
              />
            </svg>
            MagicKites
          </a>
          <div id="dashboard-navigation" hidden />
          <div className="header-controls">
            <div id="identity" className="identity" hidden>
              <span id="account-name"></span>
              <span className="role" id="account-role"></span>
              <IconButton
                id="sign-out"
                icon="sign-out"
                label="Sign out"
                tooltip="Sign out"
                tone="ghost"
                size="toolbar"
              />
            </div>
            <ThemeControl initial={theme} />
          </div>
        </div>
      </header>

      <main id="main" tabIndex={-1}>
        <div className="page-heading">
          <h1 id="dashboard-page-heading" tabIndex={-1}>
            Fleet
          </h1>
          <div className="refresh-controls">
            <div id="fleet-update" className="update" hidden></div>
            <IconButton
              id="shortcuts-trigger"
              icon="keyboard"
              label="Keyboard shortcuts"
              tooltip="Keyboard shortcuts (?)"
              tone="ghost"
              size="toolbar"
              hasPopup="dialog"
              hidden
            />
            <IconButton
              id="refresh"
              icon="refresh"
              label="Refresh"
              tooltip="Refresh (r)"
              size="toolbar"
              hidden
            />
          </div>
        </div>
        <div id="command-strip" hidden />
        <p id="notice" className="notice" data-tone="loading" role="status">
          Checking your sign-in…
        </p>
        <section
          id="sign-in"
          className="sign-in panel"
          aria-labelledby="sign-in-heading"
          hidden
        >
          <h2 id="sign-in-heading">Sign in to view your fleet</h2>
          <p>Use a GitHub account with access to this installation.</p>
          <ActionButton
            icon="sign-in"
            variant="default"
            href="/auth/github/start"
            external={false}
            onClick={() => rememberDashboardDestination(window)}
          >
            Sign in with GitHub
          </ActionButton>
        </section>

        <DashboardPageSlots />
      </main>

      <dialog id="settings" className="settings-dialog"></dialog>
      <dialog
        id="fleet-maintenance-dialog"
        className="settings-dialog"
      ></dialog>
      <dialog id="pool-create" className="settings-dialog"></dialog>

      <dialog id="details" aria-labelledby="detail-heading">
        <div className="dialog-head">
          <h2 id="detail-heading">Runner details</h2>
          <form method="dialog">
            <IconButton
              type="submit"
              icon="close"
              label="Close"
              tooltip="Close"
              size="card"
              autoFocus
            />
          </form>
        </div>
        <div id="detail-content"></div>
        <section
          id="runner-actions"
          className="dialog-section"
          hidden
        ></section>
      </dialog>

      <dialog
        id="shortcuts-dialog"
        className="shortcuts-dialog"
        aria-labelledby="shortcuts-heading"
      >
        <div className="dialog-head">
          <h2 id="shortcuts-heading">Keyboard shortcuts</h2>
          <form method="dialog">
            <IconButton
              type="submit"
              icon="close"
              label="Close"
              tooltip="Close"
              size="card"
              autoFocus
            />
          </form>
        </div>
        <div className="shortcuts-body">
          <section className="shortcuts-group">
            <h3>Actions</h3>
            <dl className="shortcuts-list">
              <div>
                <dt>
                  <kbd>/</kbd>
                </dt>
                <dd>Focus search on active page</dd>
              </div>
              <div>
                <dt>
                  <kbd>r</kbd>
                </dt>
                <dd>Refresh now</dd>
              </div>
              <div>
                <dt>
                  <kbd>?</kbd>
                </dt>
                <dd>Show keyboard shortcuts</dd>
              </div>
            </dl>
          </section>
          <section className="shortcuts-group">
            <h3>Navigation</h3>
            <dl className="shortcuts-list">
              {navigationShortcuts.map(({ key, label }) => (
                <div key={key}>
                  <dt>
                    <kbd>g</kbd> then <kbd>{key}</kbd>
                  </dt>
                  <dd>Go to {label}</dd>
                </div>
              ))}
            </dl>
          </section>
        </div>
      </dialog>
      <Toaster />
    </>
  );
}

export function mountDashboard() {
  const mount = document.getElementById("dashboard");
  if (!mount) throw new Error("Missing dashboard mount");
  const theme = readTheme();
  applyTheme(theme);
  flushSync(() => createRoot(mount).render(<DashboardShell theme={theme} />));
}
