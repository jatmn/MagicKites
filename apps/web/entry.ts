import { noticeClasses } from "./ui/alert.tsx";
import { buttonClasses } from "./ui/button.tsx";
import { mountDashboard } from "./dashboard-shell.tsx";
import { startDashboard } from "./main.tsx";

function createReloadButton() {
  const button = document.createElement("button");
  button.type = "button";
  button.className = buttonClasses();
  button.textContent = "Reload";
  button.addEventListener("click", () => window.location.reload());
  return button;
}

function showStartupError() {
  const existing = document.getElementById("notice");
  const target = existing ?? document.createElement("p");
  if (!existing) target.className = noticeClasses;
  target.hidden = false;
  target.dataset.tone = "error";
  target.setAttribute("role", "alert");
  target.replaceChildren(
    "Dashboard unavailable. Reload the page to retry. ",
    createReloadButton(),
  );
  if (!existing) {
    const container = document.getElementById("dashboard") ?? document.body;
    container?.replaceChildren(target);
  }
}

try {
  mountDashboard();
  startDashboard();
} catch (error) {
  console.error("Dashboard failed to start.", error);
  showStartupError();
}
