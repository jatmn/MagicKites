import { mountDashboard } from "./dashboard-shell.tsx";

mountDashboard();
try {
  await import("./main.tsx");
} catch {
  const notice = document.getElementById("notice");
  if (notice) {
    notice.dataset.tone = "error";
    notice.textContent = "Dashboard unavailable. Reload the page to retry.";
  }
}
