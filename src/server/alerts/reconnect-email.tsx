import { render } from "@react-email/render";
import { brand } from "@/theme/brand";
import { EmailLayout, Paragraph, PrimaryButton } from "@/server/email/templates/layout";

/** Internal (English) email to a host whose Outlook connection turned broken. */
export type ReconnectEmailData = { hostName: string; reconnectUrl: string; logoUrl: string };

export const RECONNECT_SUBJECT = `Reconnect Outlook to ${brand.productName}`;

export function OutlookReconnectEmail(d: ReconnectEmailData) {
  return (
    <EmailLayout
      lang="en"
      preview="Your Outlook calendar is no longer connected."
      logoUrl={d.logoUrl}
      heading="Your Outlook connection needs attention"
      footer={`${brand.productName} alert. You receive this email because your Outlook connection stopped working.`}
    >
      <Paragraph>Hi {d.hostName},</Paragraph>
      <Paragraph>
        {brand.productName} can no longer reach your Outlook calendar. Until you reconnect, invitees cannot book time with
        you: your own booking pages show no available times, team pages skip you, and meetings are not added to your
        calendar.
      </Paragraph>
      <Paragraph>Sign in again with your Microsoft account to reconnect. It takes less than a minute.</Paragraph>
      <PrimaryButton href={d.reconnectUrl}>Reconnect Outlook</PrimaryButton>
    </EmailLayout>
  );
}

export async function renderReconnectEmail(d: ReconnectEmailData): Promise<{ subject: string; html: string; text: string }> {
  const element = OutlookReconnectEmail(d);
  const [html, text] = await Promise.all([render(element), render(element, { plainText: true })]);
  return { subject: RECONNECT_SUBJECT, html, text };
}
