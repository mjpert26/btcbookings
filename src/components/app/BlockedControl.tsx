import { Button, type ButtonSize, type ButtonVariant } from "@/components/ui/Button";
import { IMPERSONATION_BLOCKED } from "@/lib/impersonation";

/**
 * A control that is not available while an admin is signed in as someone else (Outlook, API
 * keys, connected apps): shown disabled, with the reason. The server refuses the action too.
 */
export function BlockedControl({ label, size = "sm", variant = "ghost" }: { label: string; size?: ButtonSize; variant?: ButtonVariant }) {
  return (
    <span className="inline-flex flex-col items-start gap-1">
      <Button size={size} variant={variant} disabled>
        {label}
      </Button>
      <span className="text-xs text-muted">{IMPERSONATION_BLOCKED}</span>
    </span>
  );
}
