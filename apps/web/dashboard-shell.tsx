import { shellLabels } from "./dashboard-labels.ts";
import { PageHeader } from "./ui/page-header.tsx";
import { NativeDialog, NativeDialogHeader } from "./ui/dialog.tsx";
import { NativeSelect } from "./ui/select.tsx";
import { noticeClasses } from "./ui/alert.tsx";
import { cn } from "./ui/cn.ts";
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
    <label className="flex min-w-0 items-center justify-between gap-2.5 text-[length:var(--text-sm)] text-[var(--sidebar-muted)] max-sm:gap-0">
      <span className="max-sm:sr-only">{shellLabels.theme}</span>
      <NativeSelect
        variant="sidebar"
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
      </NativeSelect>
    </label>
  );
}

const shortcutGroup =
  "[&_h3]:mb-2 [&_h3]:text-[length:var(--text-sm)] [&_h3]:tracking-wide [&_h3]:text-[var(--muted)] [&_h3]:uppercase";

const shortcutList =
  "grid gap-1.5 text-[length:var(--text-sm)] [&>div]:flex [&>div]:items-center [&>div]:justify-between [&>div]:gap-4 [&>div]:border-b [&>div]:border-[var(--border)] [&>div]:py-1 [&>div:last-child]:border-0 [&_kbd]:inline-block [&_kbd]:rounded [&_kbd]:border [&_kbd]:border-[var(--field-border)] [&_kbd]:bg-[var(--surface)] [&_kbd]:px-1.5 [&_kbd]:py-0.5 [&_kbd]:font-mono [&_kbd]:text-[length:var(--text-xs)] [&_kbd]:font-semibold";

export function DashboardShell({ theme }: { theme: Theme }) {
  return (
    <>
      <a
        className="fixed top-0 left-4 z-50 -translate-y-[130%] bg-[var(--paper)] px-4 py-3 focus:translate-y-2"
        href="#main"
        onClick={(event) => {
          event.preventDefault();
          document.getElementById("main")?.focus();
        }}
      >
        Skip to dashboard
      </a>
      <header className="min-w-0 border-b border-[var(--border)] bg-[var(--sidebar)] text-[var(--sidebar-ink)] min-[68rem]:border-e min-[68rem]:border-b-0">
        <div className="sticky top-0 flex flex-wrap items-center gap-2 overflow-y-auto px-4 py-3 min-[68rem]:h-dvh min-[68rem]:flex-col min-[68rem]:flex-nowrap min-[68rem]:items-stretch min-[68rem]:gap-7 min-[68rem]:py-5">
          <a
            className="flex min-w-0 items-center gap-1 text-[length:var(--text-base)] font-bold tracking-tight text-inherit no-underline sm:gap-2.5 sm:px-2 sm:text-[length:var(--text-lg)] max-sm:[&_svg]:w-6"
            href="#/fleet"
          >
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
          <div
            id="dashboard-navigation"
            className="order-1 basis-full min-[68rem]:order-none min-[68rem]:basis-auto"
            hidden
          />
          <div className="ms-auto flex min-w-0 flex-wrap items-center gap-2.5 min-[68rem]:ms-0 min-[68rem]:mt-auto min-[68rem]:flex-col min-[68rem]:items-stretch min-[68rem]:border-t min-[68rem]:border-[var(--border)] min-[68rem]:px-2 min-[68rem]:pt-4">
            <div
              id="identity"
              className="flex min-w-0 items-center justify-between gap-2 text-[length:var(--text-xs)] wrap-anywhere"
              hidden
            >
              <span id="account-name"></span>
              <span
                className="rounded bg-[var(--sidebar-surface)] px-2 py-0.5 text-[length:var(--text-xs)] whitespace-nowrap"
                id="account-role"
              ></span>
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

      <main
        id="main"
        className="mx-auto w-full max-w-[96rem] min-w-0 px-[clamp(0.9rem,2.6vw,3rem)] pt-[1.65rem] pb-12 max-[28rem]:pt-[1.6rem]"
        tabIndex={-1}
      >
        <PageHeader
          className="mb-3 sm:mb-5"
          headingId="dashboard-page-heading"
          title="Fleet"
          actions={
            <div className="flex min-w-0 flex-wrap items-center gap-2.5">
              <div id="fleet-update" hidden />
              <IconButton
                id="shortcuts-trigger"
                icon="keyboard"
                label="Keyboard shortcuts"
                tooltip="Keyboard shortcuts (?)"
                size="toolbar"
                hasPopup="dialog"
                hidden
              />
              <IconButton
                id="refresh"
                icon="refresh"
                label="Refresh"
                tooltip="Refresh (r)"
                className="aria-disabled:opacity-65"
                size="toolbar"
                hidden
              />
            </div>
          }
        />
        <div
          id="notice"
          className={cn(noticeClasses, "mb-[var(--gap)]")}
          data-tone="loading"
          role="status"
        >
          {shellLabels.checkingSignIn}
        </div>
        <section
          id="sign-in"
          className="w-full max-w-[33rem] rounded-[var(--radius)] bg-[var(--paper)] p-5"
          aria-labelledby="sign-in-heading"
          hidden
        >
          <h2 className="mb-3" id="sign-in-heading">
            {shellLabels.signIn}
          </h2>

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
        <div id="details" hidden className="grid min-w-0 gap-4">
          <div id="detail-content" />
          <section id="runner-actions" hidden />
        </div>
      </main>

      <NativeDialog
        id="fleet-maintenance-dialog"
        className="max-w-[44rem]"
      ></NativeDialog>

      <NativeDialog
        id="shortcuts-dialog"
        className="max-w-[32rem]"
        aria-labelledby="shortcuts-heading"
      >
        <NativeDialogHeader>
          <h2 id="shortcuts-heading">{shellLabels.shortcuts}</h2>
          <form method="dialog">
            <IconButton
              type="submit"
              icon="close"
              label="Close"
              tooltip="Close"
              size="card"
            />
          </form>
        </NativeDialogHeader>
        <div className="grid gap-4 p-[var(--panel-space)]">
          <section className={shortcutGroup}>
            <h3>{shellLabels.actions}</h3>
            <dl className={shortcutList}>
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
          <section className={shortcutGroup}>
            <h3>{shellLabels.navigation}</h3>
            <dl className={shortcutList}>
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
      </NativeDialog>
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
