"use client";

import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { ROLE_LABEL } from "@/lib/permissions";
import { EMPTY_SEARCH, matchNavItems, moveActive, SEARCH_DEBOUNCE_MS, searchStatus, type CommandNavItem, type SearchResponse } from "@/lib/search";
import { cn } from "@/lib/cn";

type Option =
  | { kind: "nav"; key: string; label: string; detail: string | null; href: string }
  | { kind: "person"; key: string; label: string; detail: string; href: string }
  | { kind: "page"; key: string; label: string; detail: string; href: string; url: string | null };

type Group = { id: string; heading: string; options: Option[] };

/** The server's answer for one search text; `failed` when it could not be loaded. */
type Results = { term: string; data: SearchResponse; failed: boolean };

export type CommandDialogProps = {
  open: boolean;
  onClose: () => void;
  /** Called when a result is opened, after the dialog closes and before navigating. */
  onNavigate?: () => void;
  /** The navigation links the user can see (navLinks() from src/lib/nav.ts). */
  items: CommandNavItem[];
  /** APP_BASE_URL: Copy link copies `${appBaseUrl}${publicPath}`. */
  appBaseUrl: string;
};

/** Quick search (Ctrl+K). Mounted only while open, so every opening starts empty. */
export function CommandDialog(props: CommandDialogProps) {
  if (!props.open) return null;
  return <QuickSearch {...props} />;
}

function QuickSearch({ onClose, onNavigate, items, appBaseUrl }: CommandDialogProps) {
  const id = useId();
  const router = useRouter();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Results | null>(null);
  const [active, setActive] = useState(0);
  const [copied, setCopied] = useState<{ key: string; ok: boolean } | null>(null);

  // Open as a modal: remember what had focus, then focus the input. The guard keeps the first
  // element when React runs the effect twice in development (Strict Mode), by which time the
  // input already has focus.
  useEffect(() => {
    if (!opener.current && document.activeElement instanceof HTMLElement) opener.current = document.activeElement;
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    inputRef.current?.focus();
  }, []);

  const term = query.trim();
  const remote = term.length >= 2;

  // People and booking pages: 200 ms after the last keystroke; a newer term aborts this one.
  useEffect(() => {
    if (!remote) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      let next: Results;
      try {
        const res = await fetch(`/api/search?q=${encodeURIComponent(term)}`, {
          signal: controller.signal,
          cache: "no-store",
          headers: { accept: "application/json" },
        });
        next = res.ok ? { term, data: (await res.json()) as SearchResponse, failed: false } : { term, data: EMPTY_SEARCH, failed: true };
      } catch {
        // Aborted by a newer term (ignored below), or the network failed.
        next = { term, data: EMPTY_SEARCH, failed: true };
      }
      if (!controller.signal.aborted) setResults(next);
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [term, remote]);

  // Only results for the current text are shown; stale responses are ignored.
  const current = remote && results?.term === term ? results : null;
  const data = current?.data ?? EMPTY_SEARCH;
  const loading = remote && !current;
  const failed = current?.failed ?? false;
  const groups: Group[] = [
    {
      id: "nav",
      heading: "Go to",
      options: matchNavItems(items, query).map((n) => ({ kind: "nav" as const, key: `nav-${n.id}`, label: n.label, detail: n.trail.length ? n.trail.join(" / ") : null, href: n.href })),
    },
    {
      id: "people",
      heading: "People",
      options: data.people.map((p) => ({
        kind: "person" as const,
        key: `person-${p.id}`,
        label: p.name,
        detail: `${ROLE_LABEL[p.role]} · ${p.active ? "Active" : "Inactive"} · ${p.email}`,
        href: `/admin/users?q=${encodeURIComponent(p.email)}`,
      })),
    },
    {
      id: "pages",
      heading: "Booking pages",
      options: data.pages.map((pg) => ({
        kind: "page" as const,
        key: `page-${pg.id}`,
        label: pg.name,
        detail: pg.publicPath
          ? `${pg.teamName ? `Team: ${pg.teamName}` : "Personal"} · ${pg.publicPath}`
          : "Shared meeting type",
        href: pg.href,
        // A shared meeting type has one address per assigned person; only the viewer's own is copied.
        url: pg.publicPath ? `${appBaseUrl}${pg.publicPath}` : null,
      })),
    },
  ].filter((g) => g.options.length > 0);
  const options = groups.flatMap((g) => g.options);
  const activeIndex = options.length ? Math.min(active, options.length - 1) : -1;
  const activeOption = activeIndex >= 0 ? options[activeIndex] : null;
  const optionId = (index: number) => `${id}-option-${index}`;

  // Keep the active option visible while the keyboard moves through a long list.
  useEffect(() => {
    if (activeIndex >= 0) document.getElementById(optionId(activeIndex))?.scrollIntoView({ block: "nearest" });
  });

  function close() {
    dialogRef.current?.close();
  }

  function openOption(option: Option) {
    close();
    onNavigate?.();
    const target = new URL(option.href, window.location.href);
    if (target.hash && target.pathname === window.location.pathname && target.search === window.location.search) {
      // A card on the current page (a booking page on the Booking pages list): a fragment
      // navigation scrolls to it and fires hashchange, which focuses it (HashTargetFocus).
      if (target.hash === window.location.hash) window.dispatchEvent(new HashChangeEvent("hashchange"));
      else window.location.assign(target.href);
      return;
    }
    router.push(option.href);
  }

  async function copy(option: Option & { kind: "page" }) {
    if (!option.url) return;
    try {
      await navigator.clipboard.writeText(option.url);
      setCopied({ key: option.key, ok: true });
    } catch {
      setCopied({ key: option.key, ok: false });
    }
  }

  function onInputKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setActive(moveActive(activeIndex, e.key === "ArrowDown" ? 1 : -1, options.length));
    } else if (e.key === "Enter" && activeOption) {
      e.preventDefault();
      if (e.shiftKey && activeOption.kind === "page") void copy(activeOption);
      else openOption(activeOption);
    } else if (e.key === "Tab") {
      // The input is the only focusable element; keep focus in the dialog.
      e.preventDefault();
    }
  }

  const status = searchStatus({ term, options: options.length, loading, failed, copied: copied ? copied.ok : null });

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={`${id}-title`}
      onClose={() => {
        onClose();
        opener.current?.focus();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) close();
      }}
      className="m-auto mt-[12vh] w-[min(40rem,calc(100vw-2rem))] overflow-hidden rounded-2xl border border-border bg-surface p-0 text-ink shadow-overlay backdrop:bg-navy/40"
    >
      {/* Clicks inside keep focus on the input, so the keyboard keeps working. */}
      <div
        className="flex max-h-[76vh] flex-col"
        onMouseDown={(e) => {
          if (e.target !== inputRef.current) e.preventDefault();
        }}
      >
        <h2 id={`${id}-title`} className="sr-only">
          Quick search
        </h2>
        <div className="border-b border-border p-4">
          <label htmlFor={`${id}-input`} className="mb-1.5 block text-sm font-semibold text-navy">
            Search pages, people and booking pages
          </label>
          <input
            ref={inputRef}
            id={`${id}-input`}
            type="text"
            role="combobox"
            autoComplete="off"
            spellCheck={false}
            aria-expanded={options.length > 0}
            aria-controls={`${id}-listbox`}
            aria-autocomplete="list"
            aria-activedescendant={activeIndex >= 0 ? optionId(activeIndex) : undefined}
            aria-describedby={`${id}-keys`}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
              setCopied(null);
            }}
            onKeyDown={onInputKeyDown}
            placeholder="A page, a person or a booking page"
            className="h-11 w-full rounded-lg border border-border bg-surface px-3 text-base text-ink placeholder:text-muted"
          />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          <div id={`${id}-listbox`} role="listbox" aria-label="Results">
            {groups.map((group) => (
              <div key={group.id} role="group" aria-labelledby={`${id}-${group.id}`}>
                <div id={`${id}-${group.id}`} role="presentation" className="px-3 pb-1 pt-3 text-xs font-bold uppercase tracking-[0.12em] text-muted">
                  {group.heading}
                </div>
                {group.options.map((option) => {
                  const index = options.indexOf(option);
                  const selected = index === activeIndex;
                  return (
                    <div
                      key={option.key}
                      id={optionId(index)}
                      role="option"
                      aria-selected={selected}
                      aria-describedby={option.kind === "page" && option.url ? `${id}-copy-key` : undefined}
                      onClick={() => openOption(option)}
                      onMouseMove={() => {
                        if (!selected) setActive(index);
                      }}
                      // Focus stays in the input, so the selected option is the focus indicator: an
                      // outline as well as the tint, because forced colours remove backgrounds.
                      className={cn(
                        "flex min-h-11 cursor-pointer items-center gap-3 rounded-lg px-3 py-2",
                        selected ? "bg-primary-tint outline-2 -outline-offset-2 outline-primary" : "hover:bg-hover-tint",
                      )}
                    >
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className={cn("truncate text-sm font-semibold", selected ? "text-primary" : "text-navy")}>{option.label}</span>
                        {option.detail ? <span className="truncate text-xs text-muted">{option.detail}</span> : null}
                      </span>
                      {option.kind === "page" && option.url ? (
                        // Mouse shortcut; keyboard users press Shift+Enter (described on the option).
                        <span
                          aria-hidden="true"
                          onClick={(e) => {
                            e.stopPropagation();
                            void copy(option);
                          }}
                          className="shrink-0 rounded-md px-2 py-1 text-xs font-semibold text-primary hover:bg-surface"
                        >
                          {copied?.key === option.key ? (copied.ok ? "Copied" : "Copy failed") : "Copy link"}
                        </span>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
          {options.length === 0 ? (
            <p className="px-3 py-6 text-center text-sm text-muted">{loading ? "Searching…" : failed ? "Could not load people and booking pages. Try again." : "No results"}</p>
          ) : null}
        </div>
        <div id={`${id}-keys`} className="flex flex-wrap gap-x-4 gap-y-1 border-t border-border bg-surface-alt px-4 py-3 text-xs text-ink">
          <span>Up and Down to move</span>
          <span>Enter to open</span>
          <span id={`${id}-copy-key`}>Shift+Enter copies a booking page link</span>
          <span>Esc to close</span>
        </div>
        <p className="sr-only" aria-live="polite">
          {status}
        </p>
      </div>
    </dialog>
  );
}
