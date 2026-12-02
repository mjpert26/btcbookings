import Link from "next/link";
import { Notice } from "@/components/ui/Toast";
import { n8nLeadReadiness } from "@/server/salesforce/readiness";

/**
 * Warning for the Salesforce admin pages while lead requests cannot reach n8n: the signing
 * secret is missing (Admin > Settings or Vercel) or the lead webhook URL is unusable. Renders
 * nothing when the configuration is complete.
 */
export async function N8nLeadNotice({ className }: { className?: string }) {
  const readiness = await n8nLeadReadiness();
  if (readiness.ready) return null;
  return (
    <Notice tone="warning" title="Bookings cannot be sent to Salesforce yet" className={className}>
      <ul className="list-disc space-y-1 pl-5">
        {readiness.problems.map((p) => (
          <li key={p}>{p}</li>
        ))}
      </ul>
      <p className="mt-2">
        Lead jobs keep retrying for more than a day, then stop and can be retried from{" "}
        <Link href="/admin/salesforce/jobs?status=problem" className="font-semibold text-primary underline">
          Salesforce jobs
        </Link>
        . The signing secret is set in{" "}
        <Link href="/admin/settings" className="font-semibold text-primary underline">
          Admin &gt; Settings
        </Link>{" "}
        and must equal BTC_SCHEDULER_N8N_SIGNING_SECRET in n8n.
      </p>
    </Notice>
  );
}
