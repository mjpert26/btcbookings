"use client";

import { useEffect, useRef, type ComponentProps } from "react";
import { useFormStatus } from "react-dom";
import { buttonClass, type ButtonSize, type ButtonVariant } from "@/components/ui/Button";
import { useFormState } from "@/components/ui/Form";
import { Spinner } from "@/components/ui/Spinner";
import { pulse } from "@/lib/motion";

/**
 * Submit button that shows a pending state as soon as its form is submitted: inside an
 * ActionForm, and in a plain form whose action is a server action (useFormStatus). When an
 * ActionForm reports success and the button that submitted is still on screen, it pulses once
 * to confirm.
 */
export function SubmitButton({
  children,
  pendingLabel = "Saving…",
  variant = "primary",
  size = "md",
  className,
  onClick,
  ...props
}: ComponentProps<"button"> & { pendingLabel?: string; variant?: ButtonVariant; size?: ButtonSize }) {
  const { pending: actionPending, state } = useFormState();
  const { pending: formPending } = useFormStatus();
  const pending = actionPending || formPending;
  const ref = useRef<HTMLButtonElement>(null);
  // Only the button that submitted pulses, not every submit button in the form. Implicit
  // submission (Enter in a field) also fires a click on the default button.
  const submitted = useRef(false);

  // Each result is a new object, so a repeated success pulses again.
  useEffect(() => {
    if (state.status === "idle" || !submitted.current) return;
    submitted.current = false;
    if (state.status === "success") pulse(ref.current);
  }, [state]);

  return (
    <button
      {...props}
      ref={ref}
      type="submit"
      aria-disabled={pending || undefined}
      onClick={(e) => {
        if (pending) e.preventDefault();
        else submitted.current = true;
        onClick?.(e);
      }}
      className={buttonClass(variant, size, className)}
    >
      {pending ? (
        <>
          <Spinner />
          <span>{pendingLabel}</span>
        </>
      ) : (
        children
      )}
    </button>
  );
}
