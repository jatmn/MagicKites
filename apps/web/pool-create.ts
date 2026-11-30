import { el, field, send, type EditorSession } from "./settings.ts";

export function openPoolCreation(dialog: HTMLDialogElement, session: EditorSession, refresh: () => void) {
  const heading = el("h2", { id: "pool-create-heading" }, "Create pool");
  const head = el("div", { class: "dialog-head" });
  const close = el("button", { class: "button secondary", type: "button" }, "Cancel");
  close.addEventListener("click", () => dialog.close());
  head.append(heading, close);

  const input = (name: string, attributes: Record<string, string> = {}) =>
    el("input", { name, required: "", autocomplete: "off", ...attributes });
  const id = input("id", { maxlength: "63", placeholder: "ci-linux" });
  const clusterId = input("clusterId", { maxlength: "36" });
  const queueId = input("queueId", { maxlength: "36" });
  const queueKey = input("queueKey", { maxlength: "100" });
  const agentToken = input("agentToken", { type: "password", autocomplete: "new-password", maxlength: "512" });
  const namePattern = input("namePattern", { maxlength: "64", placeholder: "managed-linux-%02d" });
  const region = input("region", { maxlength: "32" });
  const registryId = input("registryId", { maxlength: "128" });
  const namespace = input("namespace");
  const imageName = input("imageName");
  const tag = input("tag");
  const digest = input("digest", { maxlength: "71", pattern: "sha256:[0-9a-f]{64}" });
  const adminCeiling = input("adminCeiling", { type: "number", min: "1", max: "1000", step: "1", value: "1" });

  const form = el("form", { class: "settings-form" });
  const submit = el("button", { type: "submit", class: "button primary" }, "Create pool");
  const status = el("p", { class: "notice", role: "status" });
  form.append(
    field("Pool ID", id, "Use lowercase letters, digits and hyphens."),
    field("Buildkite cluster UUID", clusterId),
    field("Buildkite queue UUID", queueId),
    field("Buildkite queue key", queueKey),
    field("Queue-scoped agent token", agentToken),
    field("Runner name pattern", namePattern, "Include a slot such as %02d."),
    field("Bunny region code", region),
    field("Bunny registry ID", registryId),
    field("Image namespace", namespace),
    field("Image name", imageName),
    field("Image tag", tag),
    field("Image digest", digest, "Use the Linux AMD64 sha256 digest."),
    field("Pool runner ceiling", adminCeiling),
    submit,
    status,
  );

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    close.disabled = true;
    dialog.setAttribute("closedby", "none");
    status.textContent = "Creating pool…";
    try {
      const response = await send("/v1/pools", session, "POST", {
        id: id.value.trim(),
        clusterId: clusterId.value.trim(),
        queueId: queueId.value.trim(),
        queueKey: queueKey.value.trim(),
        agentToken: agentToken.value.trim(),
        namePattern: namePattern.value.trim(),
        region: region.value.trim(),
        registryId: registryId.value.trim(),
        image: { namespace: namespace.value.trim(), name: imageName.value.trim(), tag: tag.value.trim(), digest: digest.value.trim() },
        adminCeiling: adminCeiling.valueAsNumber,
      });
      if (response.status === 201) {
        if (dialog.open && form.isConnected) dialog.close();
        refresh();
        return;
      }
      if (!dialog.open || !form.isConnected) return;
      const problem = await response.json().catch(() => null) as { error?: string; field?: string } | null;
      if (problem?.error === "pool-exists") status.textContent = "That pool ID is already in use.";
      else if (problem?.error === "name-pattern-overlaps") status.textContent = "This runner name pattern overlaps another pool.";
      else if (problem?.error === "name-pattern-app-conflict") status.textContent = "This runner name pattern matches a Bunny app. Choose a different pattern.";
      else if (problem?.error === "app-inventory-unavailable") status.textContent = "Bunny app names could not be checked. Try again.";
      else if (response.status === 403) status.textContent = "An installation Admin is required to create a pool.";
      else if (problem?.field) status.textContent = `Check the ${problem.field} field.`;
      else status.textContent = "The pool could not be created.";
    } catch {
      status.textContent = "The manager did not answer. Refresh the fleet before trying again.";
    } finally {
      submit.disabled = false;
      close.disabled = false;
      if (form.isConnected) dialog.removeAttribute("closedby");
    }
  });

  dialog.setAttribute("aria-labelledby", heading.id);
  dialog.replaceChildren(head, form);
  dialog.removeAttribute("closedby");
  const onCancel = (event: Event) => { if (form.isConnected && submit.disabled) event.preventDefault(); };
  dialog.addEventListener("cancel", onCancel);
  dialog.addEventListener("close", () => {
    agentToken.value = "";
    dialog.removeEventListener("cancel", onCancel);
  }, { once: true });
  dialog.showModal();
}
