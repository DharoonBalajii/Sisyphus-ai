import { useEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";

import { formatTimestamp } from "./format.js";
import type { WorkspaceLocation } from "./workspace-history.js";

const maximumSearchResults = 8;

export type WorkspaceSearchEntry = {
  readonly id: string;
  readonly kind: "Agent" | "Event" | "Project";
  readonly title: string;
  readonly detail: string;
  readonly location: WorkspaceLocation;
};

export type WorkspaceNotification = {
  readonly id: string;
  readonly label: string;
  readonly summary: string;
  readonly occurredAt: string;
};

export function WorkspaceSearch(input: {
  readonly entries: readonly WorkspaceSearchEntry[];
  readonly icon: ReactNode;
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly onOpen: (location: WorkspaceLocation) => void;
}) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const container = useRef<HTMLFormElement>(null);
  useDismiss(container, open, () => setOpen(false));
  const terms = query.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  const results =
    terms.length === 0
      ? []
      : input.entries
          .filter((entry) => {
            const text = `${entry.title} ${entry.detail}`.toLocaleLowerCase();
            return terms.every((term) => text.includes(term));
          })
          .slice(0, maximumSearchResults);

  function openResult(result: WorkspaceSearchEntry): void {
    setOpen(false);
    setQuery("");
    input.onOpen(result.location);
  }

  function openFirstResult(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const [first] = results;
    if (first !== undefined) openResult(first);
  }

  return (
    <form className="reference-topbar-menu" role="search" onSubmit={openFirstResult} ref={container}>
      <label className="reference-global-search">
        {input.icon}
        <input
          aria-label="Search workspace"
          autoComplete="off"
          onChange={(event) => { setQuery(event.currentTarget.value); setOpen(true); }}
          onFocus={() => setOpen(true)}
          placeholder="Search..."
          ref={input.inputRef}
          value={query}
        />
      </label>
      {open && terms.length > 0 ? (
        <div className="reference-topbar-popover reference-topbar-popover--search" role="group" aria-label="Search results">
          {results.length === 0 ? <p role="status">No projects, agents, or events match.</p> : results.map((result) => (
            <button key={result.id} type="button" onClick={() => openResult(result)}>
              <small>{result.kind}</small>
              <strong>{result.title}</strong>
              <span>{result.detail}</span>
            </button>
          ))}
        </div>
      ) : null}
    </form>
  );
}

export function WorkspaceNotifications(input: {
  readonly events: readonly WorkspaceNotification[];
  readonly icon: ReactNode;
  readonly onOpen: (event: WorkspaceNotification) => void;
}) {
  const [open, setOpen] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  useDismiss(container, open, () => setOpen(false));
  return (
    <div className="reference-topbar-menu" ref={container}>
      <button className="reference-icon-button" type="button" aria-label="Notifications" aria-expanded={open} onClick={() => setOpen((current) => !current)}>{input.icon}</button>
      {open ? (
        <div className="reference-topbar-popover" role="group" aria-label="Recent events">
          {input.events.length === 0 ? <p>No events are recorded yet.</p> : input.events.map((event) => (
            <button key={event.id} type="button" onClick={() => { setOpen(false); input.onOpen(event); }}>
              <small>{event.label}</small>
              <strong>{event.summary}</strong>
              <time dateTime={event.occurredAt}>{formatTimestamp(event.occurredAt)}</time>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function useDismiss(container: RefObject<HTMLElement | null>, open: boolean, onDismiss: () => void): void {
  const dismiss = useRef(onDismiss);
  useEffect(() => {
    dismiss.current = onDismiss;
  });
  useEffect(() => {
    if (!open) return;
    const leave = (event: Event) => {
      if (event.target instanceof Node && container.current?.contains(event.target) !== true) {
        dismiss.current();
      }
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") dismiss.current();
    };
    document.addEventListener("pointerdown", leave);
    document.addEventListener("focusin", leave);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", leave);
      document.removeEventListener("focusin", leave);
      document.removeEventListener("keydown", escape);
    };
  }, [container, open]);
}
