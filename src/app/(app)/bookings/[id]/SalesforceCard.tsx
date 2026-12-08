import type { ReactNode } from "react";
import { Card, CardBody, CardHeader } from "@/components/ui/Card";
import { StatusBadge } from "@/components/ui/Badge";
import { LeadLinkLines } from "./LeadLinkLines";
import { OwnerSyncPanel } from "./OwnerSyncPanel";
import { RepNoShowCheckLines } from "./RepNoShowCheckLines";
import type { BookingSlotProps } from "./slot-types";

/**
 * The admin-only Salesforce card of the booking page. Its lines come from three work packages:
 * the Lead link (E), the owner sync (F) and the rep no-show check (I).
 */
export function SalesforceCard(props: BookingSlotProps): ReactNode {
  const { booking, user } = props;
  if (user.role !== "admin") return null;
  return (
    <Card aria-labelledby="sf-h">
      <CardHeader id="sf-h" title="Salesforce lead" description="Visible to admins only" />
      <CardBody className="space-y-1 text-sm">
        <p className="flex items-center gap-2">
          Status: {booking.sfLeadStatus ? <StatusBadge status={booking.sfLeadStatus} /> : <span className="text-muted">Not requested</span>}
        </p>
        {booking.sfLeadId ? <p className="font-mono text-xs text-muted">Lead {booking.sfLeadId}</p> : null}
        <LeadLinkLines {...props} />
        <OwnerSyncPanel {...props} />
        <RepNoShowCheckLines {...props} />
      </CardBody>
    </Card>
  );
}
