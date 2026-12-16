import type { KeyboardEvent } from "react";

export interface TabItem<T extends string = string> {
  readonly id: T;
  readonly label: string;
}

export interface TabBarProps<T extends string = string> {
  tabs: readonly TabItem<T>[];
  activeTab: T;
  onSelectTab: (tab: T) => void;
  hrefFor: (tab: T) => string;
  idPrefix: string;
  ariaLabel: string;
  className?: string;
  tabClassName?: string;
  panelIdFor?: (tab: T) => string;
}

/** Accessible URL-hash-backed tab bar with roving tabIndex and arrow-key navigation. */
export function TabBar<T extends string>({
  tabs,
  activeTab,
  onSelectTab,
  hrefFor,
  idPrefix,
  ariaLabel,
  className = "ui-tabs",
  tabClassName = "ui-tab",
  panelIdFor,
}: TabBarProps<T>) {
  function onKeyDown(event: KeyboardEvent<HTMLAnchorElement>, index: number) {
    if (tabs.length === 0) return;
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft")
      nextIndex = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = tabs.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const next = tabs[nextIndex]!.id;
    onSelectTab(next);
    if (typeof document !== "undefined")
      document.getElementById(`${idPrefix}-tab-${next}`)?.focus();
  }

  return (
    <div className={className} role="tablist" aria-label={ariaLabel}>
      {tabs.map(({ id, label }, index) => {
        const selected = activeTab === id;
        return (
          <a
            key={id}
            id={`${idPrefix}-tab-${id}`}
            role="tab"
            className={tabClassName}
            href={hrefFor(id)}
            aria-selected={selected}
            aria-controls={
              panelIdFor ? panelIdFor(id) : `${idPrefix}-panel-${id}`
            }
            tabIndex={selected ? 0 : -1}
            onKeyDown={(event) => onKeyDown(event, index)}
            onClick={(event) => {
              if (
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey ||
                event.button !== 0
              )
                return;
              event.preventDefault();
              onSelectTab(id);
            }}
          >
            {label}
          </a>
        );
      })}
    </div>
  );
}
