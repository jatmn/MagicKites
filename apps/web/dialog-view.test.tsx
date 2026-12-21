import { expect, mock, test } from "bun:test";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DialogHeading,
  isBackdropClick,
  isDialogDirty,
  isDialogDismissBlocked,
  openDialog,
  type DialogRect,
  type DialogRoot,
} from "./dialog-view.tsx";
import { PoolTokenWarnings } from "./pool-token-warnings.tsx";
import { Button } from "./ui/button.tsx";
import { IconButton } from "./ui/icon-button.tsx";

const dialogRect: DialogRect = {
  left: 100,
  top: 80,
  right: 500,
  bottom: 380,
  width: 400,
  height: 300,
};

function find(
  node: ReactNode,
  match: (element: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = find(child, match);
      if (found) return found;
    }
    return undefined;
  }
  if (!isValidElement<Record<string, unknown>>(node)) return undefined;
  if (match(node)) return node;
  if (typeof node.type === "function")
    return find(
      (node.type as (props: unknown) => ReactNode)(node.props),
      match,
    );
  return find(node.props.children as ReactNode, match);
}

interface FakeFocusable {
  isConnected: boolean;
  focusCalls: number;
  focus(): void;
}

function fakeFocusable(isConnected = true): FakeFocusable {
  return {
    isConnected,
    focusCalls: 0,
    focus() {
      this.focusCalls += 1;
    },
  };
}

function fakeDialog(
  options: {
    activeElement?: FakeFocusable | null;
    rect?: DialogRect;
    busySelectorMatch?: boolean;
    dirtySelectorMatch?: boolean;
  } = {},
) {
  const listeners = new Map<string, Set<EventListener>>();
  const attributes = new Map<string, string>();
  const events: string[] = [];
  let rendered: ReactNode = null;
  let unmountCalls = 0;
  let closeCalls = 0;
  let showModalCalls = 0;
  let busySelectorMatch = options.busySelectorMatch ?? false;
  let dirtySelectorMatch = options.dirtySelectorMatch ?? false;

  const body = { tagName: "BODY" };
  const ownerDocument = {
    body,
    documentElement: { tagName: "HTML" },
    activeElement: options.activeElement ?? null,
  };

  const dialog = {
    open: false,
    ownerDocument,
    setAttribute(name: string, value: string) {
      attributes.set(name, value);
    },
    getAttribute(name: string) {
      return attributes.get(name) ?? null;
    },
    removeAttribute(name: string) {
      attributes.delete(name);
    },
    contains(node: unknown) {
      return node === dialog;
    },
    querySelector(selector: string) {
      if (selector.includes("data-dirty"))
        return dirtySelectorMatch ? {} : null;
      return busySelectorMatch &&
        selector.includes('[data-slot="native-dialog-header"] button:disabled')
        ? {}
        : null;
    },
    getBoundingClientRect() {
      return options.rect ?? dialogRect;
    },
    addEventListener(type: string, listener: EventListener) {
      const set = listeners.get(type) ?? new Set<EventListener>();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener(type: string, listener: EventListener) {
      listeners.get(type)?.delete(listener);
    },
    showModal() {
      showModalCalls += 1;
      dialog.open = true;
      events.push("showModal");
      // Opening a modal moves browser focus away from the trigger element.
      ownerDocument.activeElement = null;
    },
    close() {
      closeCalls += 1;
      dialog.open = false;
      events.push("close");
    },
  };

  const root: DialogRoot = {
    render(node: ReactNode) {
      rendered = node;
    },
    unmount() {
      unmountCalls += 1;
      events.push("unmount");
    },
  };

  function dispatch(type: string, event: Record<string, unknown> = {}) {
    const payload = { target: dialog, ...event };
    for (const listener of [...(listeners.get(type) ?? [])]) {
      listener(payload as unknown as Event);
    }
  }

  return {
    dialog: dialog as unknown as HTMLDialogElement,
    ownerDocument,
    attributes,
    events,
    dispatch,
    setBusySelectorMatch(value: boolean) {
      busySelectorMatch = value;
    },
    setDirtySelectorMatch(value: boolean) {
      dirtySelectorMatch = value;
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
    get rendered() {
      return rendered;
    },
    get unmountCalls() {
      return unmountCalls;
    },
    get closeCalls() {
      return closeCalls;
    },
    get showModalCalls() {
      return showModalCalls;
    },
    options: {
      createDialogRoot: () => root,
      sync: (fn: () => void) => fn(),
    },
  };
}

test("DialogHeading renders Close or Cancel with dismiss marker, disabled state, and close handler", () => {
  const onClose = mock(() => {});
  const closeTree = (
    <DialogHeading id="settings-heading" close={onClose}>
      Pool settings
    </DialogHeading>
  );
  const closeHtml = renderToStaticMarkup(closeTree);
  expect(closeHtml).toContain('<h2 id="settings-heading">Pool settings</h2>');
  expect(closeHtml).toContain('data-slot="native-dialog-header"');
  expect(closeHtml).toContain('data-dialog-dismiss=""');
  expect(closeHtml).toContain('aria-label="Close"');
  expect(closeHtml).toContain('title="Close"');

  const button = find(
    closeTree,
    ({ type }) => type === IconButton || type === Button,
  );
  (button!.props.onClick as () => void)();
  expect(onClose).toHaveBeenCalledTimes(1);

  const cancelHtml = renderToStaticMarkup(
    <DialogHeading id="create-heading" close={() => {}} disabled cancel>
      Create pool
    </DialogHeading>,
  );
  expect(cancelHtml).toContain('id="create-heading">Create pool</h2>');
  expect(cancelHtml).toMatch(
    /<button[^>]*aria-label="Cancel"[^>]*title="Cancel"[^>]*data-dialog-dismiss=""[^>]*disabled=""/,
  );
});

test("isBackdropClick distinguishes genuine outside pointer clicks from interior, border, and synthetic clicks", () => {
  // Strictly outside all four edges.
  expect(
    isBackdropClick(dialogRect, {
      clientX: 99,
      clientY: 200,
      detail: 1,
      button: 0,
    }),
  ).toBe(true);
  expect(
    isBackdropClick(dialogRect, {
      clientX: 501,
      clientY: 200,
      detail: 1,
      button: 0,
    }),
  ).toBe(true);
  expect(
    isBackdropClick(dialogRect, {
      clientX: 250,
      clientY: 79,
      detail: 1,
      button: 0,
    }),
  ).toBe(true);
  expect(
    isBackdropClick(dialogRect, {
      clientX: 250,
      clientY: 381,
      detail: 1,
      button: 0,
    }),
  ).toBe(true);

  // Inside and on exact borders.
  expect(
    isBackdropClick(dialogRect, {
      clientX: 250,
      clientY: 200,
      detail: 1,
      button: 0,
    }),
  ).toBe(false);
  expect(
    isBackdropClick(dialogRect, {
      clientX: 100,
      clientY: 80,
      detail: 1,
      button: 0,
    }),
  ).toBe(false);
  expect(
    isBackdropClick(dialogRect, {
      clientX: 500,
      clientY: 380,
      detail: 1,
      button: 0,
    }),
  ).toBe(false);

  // Synthetic/keyboard clicks, non-primary button, and zero-sized dialog rects.
  expect(
    isBackdropClick(dialogRect, {
      clientX: 0,
      clientY: 0,
      detail: 1,
      button: 0,
    }),
  ).toBe(false);
  expect(
    isBackdropClick(dialogRect, {
      clientX: 20,
      clientY: 20,
      detail: 0,
      button: 0,
    }),
  ).toBe(false);
  expect(
    isBackdropClick(dialogRect, {
      clientX: 20,
      clientY: 20,
      detail: 1,
      button: 2,
    }),
  ).toBe(false);
  expect(
    isBackdropClick(
      { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
      { clientX: 20, clientY: 20, detail: 1 },
    ),
  ).toBe(false);
});

test("openDialog captures focus, restores it after close on connected triggers, and cleans up listeners", () => {
  const trigger = fakeFocusable(true);
  const harness = fakeDialog({ activeElement: trigger });
  const origFocus = trigger.focus.bind(trigger);
  trigger.focus = () => {
    harness.events.push("focus");
    origFocus();
  };
  let isActive: (() => boolean) | undefined;
  let onDismissCalls = 0;

  const controls = openDialog(
    harness.dialog,
    "pool-heading",
    (active) => {
      isActive = active;
      return <p>Content</p>;
    },
    () => {
      onDismissCalls += 1;
      harness.events.push("onDismiss");
    },
    harness.options,
  );

  expect(harness.attributes.get("aria-labelledby")).toBe("pool-heading");
  expect(harness.showModalCalls).toBe(1);
  expect(harness.listenerCount("cancel")).toBe(1);
  expect(harness.listenerCount("close")).toBe(1);
  expect(harness.listenerCount("pointerdown")).toBe(1);
  expect(harness.listenerCount("click")).toBe(1);
  expect(harness.listenerCount("input")).toBe(1);
  expect(harness.listenerCount("change")).toBe(1);
  expect(harness.listenerCount("reset")).toBe(1);
  expect(isActive?.()).toBe(true);

  controls.dismiss();
  controls.dismiss();

  expect(harness.closeCalls).toBe(1);
  expect(harness.unmountCalls).toBe(1);
  expect(onDismissCalls).toBe(1);
  expect(trigger.focusCalls).toBe(1);
  expect(isActive?.()).toBe(false);
  expect(harness.listenerCount("cancel")).toBe(0);
  expect(harness.listenerCount("close")).toBe(0);
  expect(harness.listenerCount("pointerdown")).toBe(0);
  expect(harness.listenerCount("click")).toBe(0);
  expect(harness.listenerCount("input")).toBe(0);
  expect(harness.listenerCount("change")).toBe(0);
  expect(harness.listenerCount("reset")).toBe(0);
  // Focus restoration must run after dialog.close() and onDismiss() so the page is no longer inert.
  expect(harness.events).toEqual([
    "showModal",
    "close",
    "unmount",
    "onDismiss",
    "focus",
  ]);
});

test("openDialog skips focus restoration for disconnected triggers or suspended dismissals, and refreshes focus on resume", () => {
  const disconnected = fakeFocusable(true);
  const first = fakeDialog({ activeElement: disconnected });
  const firstControls = openDialog(
    first.dialog,
    "first",
    () => null,
    undefined,
    first.options,
  );
  disconnected.isConnected = false;
  firstControls.dismiss();
  expect(disconnected.focusCalls).toBe(0);

  const original = fakeFocusable(true);
  const second = fakeDialog({ activeElement: original });
  const secondControls = openDialog(
    second.dialog,
    "second",
    () => null,
    undefined,
    second.options,
  );
  secondControls.suspend();
  // Queued native close while suspended must not unmount or restore focus.
  second.dispatch("close");
  expect(second.unmountCalls).toBe(0);
  expect(original.focusCalls).toBe(0);

  // Resuming captures the newly focused page heading as the return focus target.
  const heading = fakeFocusable(true);
  second.ownerDocument.activeElement = heading;
  secondControls.resume();
  secondControls.dismiss();
  expect(heading.focusCalls).toBe(1);
  expect(original.focusCalls).toBe(0);

  // Dismissing while suspended (e.g. clearing route drafts on sign-out) must not hijack focus.
  const thirdTrigger = fakeFocusable(true);
  const third = fakeDialog({ activeElement: thirdTrigger });
  const thirdControls = openDialog(
    third.dialog,
    "third",
    () => null,
    undefined,
    third.options,
  );
  thirdControls.suspend();
  thirdControls.dismiss();
  expect(thirdTrigger.focusCalls).toBe(0);
});

test("openDialog dismisses on real backdrop clicks unless dragging from inside, synthetic, or blocked", () => {
  const trigger = fakeFocusable(true);
  const harness = fakeDialog({ activeElement: trigger });
  const child = {};
  openDialog(
    harness.dialog,
    "backdrop-test",
    () => null,
    undefined,
    harness.options,
  );

  // Dragging from inside the dialog (or selecting a <select> option) and releasing outside must not dismiss.
  harness.dispatch("pointerdown", {
    target: child,
    clientX: 200,
    clientY: 200,
    detail: 0,
    button: 0,
  });
  harness.dispatch("click", {
    target: harness.dialog,
    clientX: 20,
    clientY: 20,
    detail: 1,
    button: 0,
  });
  expect(harness.unmountCalls).toBe(0);

  // Synthetic click with detail === 0 or (0, 0) must not dismiss.
  harness.dispatch("click", {
    target: harness.dialog,
    clientX: 20,
    clientY: 20,
    detail: 0,
    button: 0,
  });
  harness.dispatch("click", {
    target: harness.dialog,
    clientX: 0,
    clientY: 0,
    detail: 1,
    button: 0,
  });
  expect(harness.unmountCalls).toBe(0);

  // Blocked by closedby="none", data-busy="true", or disabled Close/Cancel button.
  harness.dialog.setAttribute("closedby", "none");
  expect(isDialogDismissBlocked(harness.dialog)).toBe(true);
  harness.dispatch("pointerdown", {
    target: harness.dialog,
    clientX: 20,
    clientY: 20,
    detail: 0,
    button: 0,
  });
  harness.dispatch("click", {
    target: harness.dialog,
    clientX: 20,
    clientY: 20,
    detail: 1,
    button: 0,
  });
  expect(harness.unmountCalls).toBe(0);
  harness.dialog.removeAttribute("closedby");

  harness.dialog.setAttribute("data-busy", "true");
  expect(isDialogDismissBlocked(harness.dialog)).toBe(true);
  harness.dispatch("pointerdown", {
    target: harness.dialog,
    clientX: 20,
    clientY: 20,
    detail: 0,
    button: 0,
  });
  harness.dispatch("click", {
    target: harness.dialog,
    clientX: 20,
    clientY: 20,
    detail: 1,
    button: 0,
  });
  expect(harness.unmountCalls).toBe(0);
  harness.dialog.removeAttribute("data-busy");

  harness.setBusySelectorMatch(true);
  expect(isDialogDismissBlocked(harness.dialog)).toBe(true);
  harness.dispatch("pointerdown", {
    target: harness.dialog,
    clientX: 20,
    clientY: 20,
    detail: 0,
    button: 0,
  });
  harness.dispatch("click", {
    target: harness.dialog,
    clientX: 20,
    clientY: 20,
    detail: 1,
    button: 0,
  });
  expect(harness.unmountCalls).toBe(0);
  harness.setBusySelectorMatch(false);

  // Dirty form input blocks backdrop-click dismissal so unsaved edits are never silently discarded.
  harness.dispatch("input", { target: { tagName: "INPUT" } });
  harness.dispatch("pointerdown", {
    target: harness.dialog,
    clientX: 20,
    clientY: 20,
    detail: 0,
    button: 0,
  });
  harness.dispatch("click", {
    target: harness.dialog,
    clientX: 20,
    clientY: 20,
    detail: 1,
    button: 0,
  });
  expect(harness.unmountCalls).toBe(0);

  // Resetting the form clears the dirty guard so clean dialogs can dismiss on backdrop click again.
  harness.dispatch("reset", {});

  // Button-driven drafts marked via data-dirty="true" on the dialog or a descendant also block backdrop-click dismissal.
  harness.dialog.setAttribute("data-dirty", "true");
  expect(isDialogDirty(harness.dialog)).toBe(true);
  harness.dispatch("pointerdown", {
    target: harness.dialog,
    clientX: 20,
    clientY: 20,
    detail: 0,
    button: 0,
  });
  harness.dispatch("click", {
    target: harness.dialog,
    clientX: 20,
    clientY: 20,
    detail: 1,
    button: 0,
  });
  expect(harness.unmountCalls).toBe(0);
  harness.dialog.removeAttribute("data-dirty");
  expect(isDialogDirty(harness.dialog)).toBe(false);

  harness.setDirtySelectorMatch(true);
  expect(isDialogDirty(harness.dialog)).toBe(true);
  harness.dispatch("pointerdown", {
    target: harness.dialog,
    clientX: 20,
    clientY: 20,
    detail: 0,
    button: 0,
  });
  harness.dispatch("click", {
    target: harness.dialog,
    clientX: 20,
    clientY: 20,
    detail: 1,
    button: 0,
  });
  expect(harness.unmountCalls).toBe(0);
  harness.setDirtySelectorMatch(false);
  expect(isDialogDirty(harness.dialog)).toBe(false);

  // Genuine backdrop pointerdown (detail === 0 per Pointer Events spec) + click (detail === 1) dismisses cleanly.
  harness.dispatch("pointerdown", {
    target: harness.dialog,
    clientX: 20,
    clientY: 20,
    detail: 0,
    button: 0,
  });
  harness.dispatch("click", {
    target: harness.dialog,
    clientX: 20,
    clientY: 20,
    detail: 1,
    button: 0,
  });
  expect(harness.unmountCalls).toBe(1);
  expect(harness.closeCalls).toBe(1);
  expect(trigger.focusCalls).toBe(1);
  expect(harness.listenerCount("click")).toBe(0);
  expect(harness.listenerCount("pointerdown")).toBe(0);
});

test("openDialog blocks native Escape cancel events when busy or dismiss is blocked, and allows them when unblocked", () => {
  const harness = fakeDialog();
  const controls = openDialog(
    harness.dialog,
    "cancel-test",
    () => null,
    undefined,
    harness.options,
  );

  const fireCancel = () => {
    let prevented = false;
    harness.dispatch("cancel", {
      preventDefault() {
        prevented = true;
      },
    });
    return prevented;
  };

  expect(fireCancel()).toBe(false);

  harness.dialog.setAttribute("closedby", "none");
  expect(fireCancel()).toBe(true);
  harness.dialog.removeAttribute("closedby");

  harness.dialog.setAttribute("data-busy", "true");
  expect(fireCancel()).toBe(true);
  harness.dialog.removeAttribute("data-busy");

  harness.setBusySelectorMatch(true);
  expect(fireCancel()).toBe(true);
  harness.setBusySelectorMatch(false);

  // Dirty drafts guard backdrop clicks only; explicit Escape cancel still works while not busy.
  harness.setDirtySelectorMatch(true);
  expect(fireCancel()).toBe(false);
  harness.setDirtySelectorMatch(false);

  controls.suspend();
  expect(fireCancel()).toBe(true);
  controls.resume();
  expect(fireCancel()).toBe(false);

  controls.dismiss();
  expect(harness.listenerCount("cancel")).toBe(0);
});

test("PoolTokenWarnings renders structured badges, preserves verbatim warnings, and deduplicates next steps", () => {
  expect(renderToStaticMarkup(<PoolTokenWarnings warnings={[]} />)).toBe("");

  const unverified = renderToStaticMarkup(
    <PoolTokenWarnings
      warnings={[
        "Agent token is unverified. The first runner registration is the real check.",
        "The manager could not verify the agent token’s restrictions with Buildkite.",
        "Job dispatch is paused for the selected Buildkite queue.",
      ]}
    />,
  );
  expect(unverified).toContain("Token not checked");
  expect(unverified).toContain("Saved with 3 warnings");
  expect(unverified).toContain("Token check");
  expect(unverified).toContain("Paused at save");
  expect(unverified).toContain(
    "Agent token is unverified. The first runner registration is the real check.",
  );
  expect(unverified).toContain(
    "At save time, the check reported “Job dispatch is paused for the selected Buildkite queue.”",
  );
  expect(
    unverified.match(
      /Start one runner and confirm it connects to Buildkite before scaling up\./g,
    ),
  ).toHaveLength(1);
  expect(unverified).toContain(
    "If dispatch is still paused, unpause the queue in Buildkite when you&#x27;re ready to run jobs.",
  );

  const critical = renderToStaticMarkup(
    <PoolTokenWarnings
      warnings={[
        "The Buildkite agent token lacks the run_jobs permission.",
        "The runner container’s egress must be inside the Buildkite agent token’s IP allow list.",
      ]}
    />,
  );
  expect(critical).toContain("Action required");
  expect(critical).toContain('data-slot="status-badge" data-tone="critical"');
  expect(critical).toContain("Token permissions");
  expect(critical).toContain("Allowed IP addresses");
  expect(critical).toContain(
    "Turn on the Run jobs permission on this Buildkite agent token, or replace it.",
  );
});
