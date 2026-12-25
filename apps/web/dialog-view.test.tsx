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

function fakeFocusable(onFocus = () => {}) {
  return {
    isConnected: true,
    focusCalls: 0,
    focus() {
      this.focusCalls += 1;
      onFocus();
    },
  };
}

/** Open a dialog on fake elements that record what openDialog does to them. */
function openFakeDialog(
  activeElement: ReturnType<typeof fakeFocusable> | null = null,
  events: string[] = [],
  onDismiss?: () => void,
) {
  const listeners = new Map<string, Set<EventListener>>();
  const attributes = new Map<string, string>();
  // Whether a selector finds a disabled Close button or a dirty descendant.
  const matches = { busy: false, dirty: false };
  let isActive: (() => boolean) | undefined;

  const ownerDocument = {
    body: { tagName: "BODY" },
    documentElement: { tagName: "HTML" },
    activeElement,
  };

  const fake = {
    open: false,
    ownerDocument,
    setAttribute: (name: string, value: string) =>
      void attributes.set(name, value),
    getAttribute: (name: string) => attributes.get(name) ?? null,
    removeAttribute: (name: string) => void attributes.delete(name),
    contains: (node: unknown) => node === fake,
    querySelector(selector: string) {
      const found = selector.includes("data-dirty")
        ? matches.dirty
        : matches.busy &&
          selector.includes(
            '[data-slot="native-dialog-header"] button:disabled',
          );
      return found ? {} : null;
    },
    getBoundingClientRect: () => dialogRect,
    addEventListener(type: string, listener: EventListener) {
      const set = listeners.get(type) ?? new Set<EventListener>();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener(type: string, listener: EventListener) {
      listeners.get(type)?.delete(listener);
    },
    showModal() {
      fake.open = true;
      events.push("showModal");
      // Opening a modal moves browser focus away from the trigger element.
      ownerDocument.activeElement = null;
    },
    close() {
      fake.open = false;
      events.push("close");
    },
  };
  const dialog = fake as unknown as HTMLDialogElement;
  const controls = openDialog(
    dialog,
    "pool-heading",
    (active) => {
      isActive = active;
      return <p>Content</p>;
    },
    onDismiss,
    {
      createDialogRoot: () => ({
        render() {},
        unmount: () => void events.push("unmount"),
      }),
      sync: (fn: () => void) => fn(),
    },
  );
  const attribute = (name: string, value: string) => (on: boolean) => {
    if (on) dialog.setAttribute(name, value);
    else dialog.removeAttribute(name);
  };

  return {
    ...controls,
    dialog,
    ownerDocument,
    attributes,
    isActive: () => isActive?.(),
    /** Each way to block dismissal. */
    blockers: [
      attribute("closedby", "none"),
      attribute("data-busy", "true"),
      (on: boolean) => void (matches.busy = on),
    ],
    markDirty: attribute("data-dirty", "true"),
    markChildDirty: (on: boolean) => void (matches.dirty = on),
    dispatch(type: string, event: Record<string, unknown> = {}) {
      const payload = { target: dialog, ...event };
      for (const listener of [...(listeners.get(type) ?? [])])
        listener(payload as unknown as Event);
    },
    listenerCount: (type: string) => listeners.get(type)?.size ?? 0,
    calls: (name: string) => events.filter((event) => event === name).length,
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
  for (const [clientX, clientY, outside, click] of [
    // Strictly outside all four edges.
    [99, 200, true],
    [501, 200, true],
    [250, 79, true],
    [250, 381, true],
    // Inside and on exact borders.
    [250, 200, false],
    [100, 80, false],
    [500, 380, false],
    // Synthetic/keyboard clicks and a non-primary button.
    [0, 0, false],
    [20, 20, false, { detail: 0 }],
    [20, 20, false, { button: 2 }],
  ] as const)
    expect(
      isBackdropClick(dialogRect, {
        clientX,
        clientY,
        detail: 1,
        button: 0,
        ...click,
      }),
      `${clientX},${clientY} ${JSON.stringify(click)}`,
    ).toBe(outside);
  // A zero-sized dialog rect.
  expect(
    isBackdropClick(
      { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
      { clientX: 20, clientY: 20, detail: 1 },
    ),
  ).toBe(false);
});

const listenedEvents = [
  "cancel",
  "close",
  "pointerdown",
  "click",
  "input",
  "change",
  "reset",
];

test("openDialog captures focus, restores it after close on connected triggers, and cleans up listeners", () => {
  const events: string[] = [];
  const trigger = fakeFocusable(() => events.push("focus"));
  const opened = openFakeDialog(trigger, events, () =>
    events.push("onDismiss"),
  );

  expect(opened.attributes.get("aria-labelledby")).toBe("pool-heading");
  expect(opened.calls("showModal")).toBe(1);
  for (const type of listenedEvents)
    expect(opened.listenerCount(type), type).toBe(1);
  expect(opened.isActive()).toBe(true);

  opened.dismiss();
  opened.dismiss();

  expect(trigger.focusCalls).toBe(1);
  expect(opened.isActive()).toBe(false);
  for (const type of listenedEvents)
    expect(opened.listenerCount(type), type).toBe(0);
  // Focus restoration must run after dialog.close() and onDismiss() so the page is no longer inert.
  expect(events).toEqual([
    "showModal",
    "close",
    "unmount",
    "onDismiss",
    "focus",
  ]);
});

test("openDialog skips focus restoration for disconnected triggers or suspended dismissals, and refreshes focus on resume", () => {
  const disconnected = fakeFocusable();
  const first = openFakeDialog(disconnected);
  disconnected.isConnected = false;
  first.dismiss();
  expect(disconnected.focusCalls).toBe(0);

  const original = fakeFocusable();
  const second = openFakeDialog(original);
  second.suspend();
  // Queued native close while suspended must not unmount or restore focus.
  second.dispatch("close");
  expect(second.calls("unmount")).toBe(0);
  expect(original.focusCalls).toBe(0);

  // Resuming captures the newly focused page heading as the return focus target.
  const heading = fakeFocusable();
  second.ownerDocument.activeElement = heading;
  second.resume();
  second.dismiss();
  expect(heading.focusCalls).toBe(1);
  expect(original.focusCalls).toBe(0);

  // Dismissing while suspended (e.g. clearing route drafts on sign-out) must not hijack focus.
  const thirdTrigger = fakeFocusable();
  const third = openFakeDialog(thirdTrigger);
  third.suspend();
  third.dismiss();
  expect(thirdTrigger.focusCalls).toBe(0);
});

test("openDialog dismisses on real backdrop clicks unless dragging from inside, synthetic, or blocked", () => {
  const trigger = fakeFocusable();
  const opened = openFakeDialog(trigger);
  const { dialog, dispatch } = opened;
  const pointer = (type: string, detail: number, event: object = {}) =>
    dispatch(type, { clientX: 20, clientY: 20, button: 0, detail, ...event });
  // A genuine press has detail 0 on pointerdown per the Pointer Events spec.
  const pressBackdrop = () => {
    pointer("pointerdown", 0);
    pointer("click", 1);
  };
  const expectOpen = () => expect(opened.calls("unmount")).toBe(0);

  // Dragging from inside the dialog (or selecting a <select> option) and releasing outside must not dismiss.
  pointer("pointerdown", 0, { target: {}, clientX: 200, clientY: 200 });
  pointer("click", 1);
  expectOpen();

  // Synthetic click with detail === 0 or (0, 0) must not dismiss.
  pointer("click", 0);
  pointer("click", 1, { clientX: 0, clientY: 0 });
  expectOpen();

  // Blocked by closedby="none", data-busy="true", or disabled Close/Cancel button.
  for (const block of opened.blockers) {
    block(true);
    expect(isDialogDismissBlocked(dialog)).toBe(true);
    pressBackdrop();
    expectOpen();
    block(false);
  }

  // Dirty form input blocks backdrop-click dismissal so unsaved edits are never silently discarded.
  dispatch("input", { target: { tagName: "INPUT" } });
  pressBackdrop();
  expectOpen();

  // Resetting the form clears the dirty guard so clean dialogs can dismiss on backdrop click again.
  dispatch("reset", {});

  // Button-driven drafts marked via data-dirty="true" on the dialog or a descendant also block backdrop-click dismissal.
  for (const draft of [opened.markDirty, opened.markChildDirty]) {
    draft(true);
    expect(isDialogDirty(dialog)).toBe(true);
    pressBackdrop();
    expectOpen();
    draft(false);
    expect(isDialogDirty(dialog)).toBe(false);
  }

  pressBackdrop();
  expect(opened.calls("unmount")).toBe(1);
  expect(opened.calls("close")).toBe(1);
  expect(trigger.focusCalls).toBe(1);
  expect(opened.listenerCount("click")).toBe(0);
  expect(opened.listenerCount("pointerdown")).toBe(0);
});

test("openDialog blocks native Escape cancel events when busy or dismiss is blocked, and allows them when unblocked", () => {
  const opened = openFakeDialog();
  const cancelPrevented = () => {
    const preventDefault = mock(() => {});
    opened.dispatch("cancel", { preventDefault });
    return preventDefault.mock.calls.length > 0;
  };

  expect(cancelPrevented()).toBe(false);
  for (const block of opened.blockers) {
    block(true);
    expect(cancelPrevented()).toBe(true);
    block(false);
  }

  // Dirty drafts guard backdrop clicks only; explicit Escape cancel still works while not busy.
  opened.markChildDirty(true);
  expect(cancelPrevented()).toBe(false);
  opened.markChildDirty(false);

  opened.suspend();
  expect(cancelPrevented()).toBe(true);
  opened.resume();
  expect(cancelPrevented()).toBe(false);

  opened.dismiss();
  expect(opened.listenerCount("cancel")).toBe(0);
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
