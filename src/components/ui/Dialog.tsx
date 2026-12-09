"use client";

import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { buttonClass, type ButtonSize, type ButtonVariant } from "@/components/ui/Button";
import { trapTab } from "@/components/ui/focus-trap";
import { cn } from "@/lib/cn";

const DialogClose = createContext<() => void>(() => {});

/** Returns a function that closes the surrounding Dialog. */
export function useDialogClose(): () => void {
  return useContext(DialogClose);
}

/** Button that closes the surrounding Dialog. */
export function DialogCloseButton({ children, variant = "secondary" }: { children: ReactNode; variant?: ButtonVariant }) {
  const close = useDialogClose();
  return (
    <button type="button" className={buttonClass(variant)} onClick={close}>
      {children}
    </button>
  );
}

/**
 * Modal dialog built on the native <dialog> element opened with showModal(), which makes the
 * rest of the page inert and closes on Escape; Tab wraps inside it (trapTab).
 *
 * - With `trigger`, the dialog renders its own button and opens from it.
 * - Without `trigger`, it is controlled by `open` and `onOpenChange`, for example when a menu
 *   item opens it.
 *
 * The panel and backdrop fade in (btc-dialog in globals.css); the close button is a 40 px target.
 *
 * Focus returns on close to the trigger or, when controlled, to the element that had focus when
 * the dialog opened (for example the menu button).
 */
export function Dialog({
  trigger,
  triggerVariant = "secondary",
  triggerSize = "md",
  title,
  description,
  children,
  className,
  open: openProp,
  onOpenChange,
}: {
  trigger?: ReactNode;
  triggerVariant?: ButtonVariant;
  triggerSize?: ButtonSize;
  title: string;
  description?: ReactNode;
  children: ReactNode;
  className?: string;
  /** Controlled mode: whether the dialog is open. Use with onOpenChange and without trigger. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const id = useId();
  const ref = useRef<HTMLDialogElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  const [openState, setOpenState] = useState(false);
  const open = openProp ?? openState;

  const setOpen = useCallback(
    (value: boolean) => {
      setOpenState(value);
      onOpenChange?.(value);
    },
    [onOpenChange],
  );

  const close = useCallback(() => {
    ref.current?.close();
  }, []);

  useEffect(() => {
    const d = ref.current;
    if (!d || !open || d.open) return;
    returnTo.current = triggerRef.current ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    d.showModal();
  }, [open]);

  return (
    <>
      {trigger !== undefined ? (
        <button ref={triggerRef} type="button" className={buttonClass(triggerVariant, triggerSize)} onClick={() => setOpen(true)} aria-haspopup="dialog">
          {trigger}
        </button>
      ) : null}
      {open ? (
        <dialog
          ref={ref}
          aria-labelledby={`${id}-title`}
          aria-describedby={description ? `${id}-desc` : undefined}
          onClose={() => {
            setOpen(false);
            returnTo.current?.focus();
          }}
          onKeyDown={(e) => {
            if (ref.current) trapTab(e, ref.current);
          }}
          onClick={(e) => {
            if (e.target === ref.current) close();
          }}
          className={cn(
            "btc-dialog m-auto w-[min(32rem,calc(100vw-2rem))] rounded-card border border-border bg-surface p-0 text-ink shadow-overlay backdrop:bg-navy/50 backdrop:backdrop-blur-[2px]",
            className,
          )}
        >
          <div className="flex items-start justify-between gap-4 border-b border-border px-5 py-4">
            <div>
              <h2 id={`${id}-title`} className="text-lg font-semibold">
                {title}
              </h2>
              {description ? (
                <p id={`${id}-desc`} className="mt-1 text-sm text-muted">
                  {description}
                </p>
              ) : null}
            </div>
            <button type="button" onClick={close} className="-m-2 grid size-10 shrink-0 place-items-center rounded-md text-muted hover:bg-surface-alt hover:text-navy" aria-label="Close dialog">
              <svg aria-hidden="true" viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          </div>
          <DialogClose value={close}>
            <div className="px-5 py-4">{children}</div>
          </DialogClose>
        </dialog>
      ) : null}
    </>
  );
}
