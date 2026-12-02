import { NextResponse } from "next/server";
import { getBookingRowByToken } from "@/server/booking/manage";
import { buildIcs } from "@/server/booking/ics";
import { buildInviteeData } from "@/server/email/jobs";
import { locationText } from "@/server/email/templates/invitee";
import { service } from "@/server/db/client";
import { NO_STORE } from "@/server/booking/http";
import { chainRoot } from "@/server/booking/view";
import { integrationSettings } from "@/server/settings/integrations";

export const dynamic = "force-dynamic";

/**
 * GET /b/[token]/ics: the invitee's calendar file for a confirmed booking. Pages and emails
 * no longer link here (Outlook sends the invitation); the route stays for links already sent.
 */
export async function GET(_req: Request, ctx: RouteContext<"/b/[token]/ics">) {
  const { token } = await ctx.params;
  const booking = await getBookingRowByToken(token);
  if (!booking || (booking.status !== "confirmed" && booking.status !== "flagged")) {
    return new NextResponse("Not found", { status: 404, headers: NO_STORE });
  }
  const [data, chain, emailFrom] = await Promise.all([
    buildInviteeData(service(), booking),
    chainRoot(service(), booking.id),
    // Only the sender address is kept; it is public (the From line of every invitee email).
    integrationSettings().then((s) => s.EMAIL_FROM),
  ]);
  const loc = locationText(data);
  const ics = buildIcs({
    uid: `${chain.rootId}@btc-scheduler`,
    sequence: chain.depth,
    start: booking.start_at,
    end: booking.end_at,
    title: data.eventName,
    description: data.hostNames.join(", "),
    location: loc.url ?? loc.text,
    organizerName: data.hostNames[0],
    organizerEmail: emailFrom,
  });
  return new NextResponse(ics, {
    headers: {
      ...NO_STORE,
      "Content-Type": "text/calendar; charset=utf-8",
      "Content-Disposition": 'attachment; filename="meeting.ics"',
    },
  });
}

