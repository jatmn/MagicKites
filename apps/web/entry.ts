import { mountDashboard } from "./dashboard-shell.tsx";
import { startDashboard } from "./main.tsx";

mountDashboard();
try {
  startDashboard();
} catch {
  const notice = document.getElementById("notice");
  if (notice) {
    notice.dataset.tone = "error";
    notice.textContent = "Dashboard unavailable. Reload the page to retry.";
  }
}
