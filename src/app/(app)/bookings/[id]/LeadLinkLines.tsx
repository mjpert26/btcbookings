import { Suspense, type ReactNode } from "react";
import { withSessionUser } from "@/server/db/client";
import { leadLinkLines, loadLeadLink } from "@/server/salesforce/lead-link";
import type { BookingSlotProps } from "./slot-types";

/**
 * Admin-only lines of the Salesforce card about the Lead link (spec 4.3): the requested Lead
 * Id, how the Lead was matched, and why a Lead Id match was skipped or not honoured, in plain
 * words. Renders nothing for anyone but an admin (an admin signed in as someone has that
 * person's role) or when there is nothing to say. The lines load in their own Suspense
 * boundary, so the rest of the card never waits for them.
 */
export function LeadLinkLines({ booking, user }: BookingSlotProps): ReactNode {
  if (user.role !== "admin") return null;
  return (
    <Suspense fallback={null}>
      <Lines booking={booking} user={user} />
    </Suspense>
  );
}

async function Lines({ booking, user }: BookingSlotProps): Promise<ReactNode> {
  const info = await withSessionUser(user, (tx) => loadLeadLink(tx, booking.id));
  const lines = info ? leadLinkLines(info) : [];
  if (!lines.length) return null;
  return (
    <>
      {lines.map((line) => (
        <p
          key={line.key}
          className={[line.tone === "warning" ? "text-warning-strong" : "text-muted", line.mono ? "font-mono text-xs" : ""].filter(Boolean).join(" ")}
        >
          {line.text}
        </p>
      ))}
    </>
  );
}
