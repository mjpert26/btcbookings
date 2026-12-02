import type { PartnerEmailTemplate } from "@/server/salesforce/partner-extras";

/**
 * Partner notification emails (docs/partner-extras.md): the Meeting Booked email and the
 * four duplicate notices. The HTML is the legacy Calendly flow markup ("Email Pono - Meeting
 * Booked" and the four Klendify nodes), kept verbatim. Every placeholder value is
 * HTML-escaped and subjects never contain line breaks. English only: partner mail is not
 * localized.
 */

export type PartnerEmailData = {
  inviteeName: string;
  inviteeEmail: string;
  /** The Lead payload's Company (mapping, static value, company question, then "Unknown"). */
  company: string;
  /** The booking's host (BTC Scheduler user name). */
  repName: string;
  /** Start time in America/New_York, e.g. "Monday, October 5, 2026 at 10:00 AM" (without " ET"). */
  startEt: string;
};

export type RenderedPartnerEmail = { subject: string; html: string; text: string };

export function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** A single subject line: line breaks become spaces. */
function subjectLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

/**
 * Replaces {{name}} placeholders in one pass, so a value that itself contains "{{...}}" is
 * never substituted again. `markup` values are inserted as they are; `data` values are
 * HTML-escaped.
 */
function fill(template: string, data: Record<string, string>, markup: Record<string, string> = {}): string {
  return template.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (whole, key: string) => {
    if (Object.hasOwn(markup, key)) return markup[key];
    if (Object.hasOwn(data, key)) return escapeHtml(data[key]);
    return whole;
  });
}

const stripTags = (html: string) => html.replace(/<[^>]+>/g, "");

// Appendix A of the spec: "Email Pono - Meeting Booked", verbatim.
const MEETING_BOOKED_HTML = `<!DOCTYPE html>
<html>
<head><meta http-equiv="Content-Type" content="text/html; charset=utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Meeting Booked - Big Think Capital</title></head>
<body style="margin:0;padding:0;background-color:#eef1f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,Helvetica,sans-serif;color:#1f2937;">
<div style="display:none;font-size:0;line-height:0;color:#eef1f6;max-height:0;overflow:hidden;">Meeting booked with {{invitee_name}} - lead created at Big Think Capital.</div>
<table width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#eef1f6;padding:40px 16px;"><tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" border="0" style="background-color:#ffffff;border:1px solid #dbe2ea;box-shadow:0 2px 8px rgba(22,83,199,0.08),0 1px 2px rgba(22,83,199,0.06);max-width:600px;">
<tr><td style="background-color:#1653C7;padding:22px 40px;text-align:center;"><img alt="Big Think Capital" width="210" style="display:block;border:0;max-width:210px;height:auto;margin:0 auto;" src="https://afhsvhhyfhmafzohxzss.supabase.co/storage/v1/object/public/uploads/2026/07/800ca816-aaf5-46b6-9d3f-a00454c11887-btcwhitenobg.webp"></td></tr>
<tr><td style="padding:36px 40px 0 40px;text-align:center;">
<p style="margin:0 0 8px 0;font-size:15px;color:#6b7280;font-weight:600;">Meeting Booked</p>
<p style="margin:0;font-size:34px;font-weight:800;color:#1653C7;line-height:1.2;letter-spacing:-0.5px;">{{invitee_name}}</p>
<p style="margin:16px 0 0 0;font-size:15px;color:#4b5563;">A new lead was created at <strong style="color:#1f2937;">Big Think Capital</strong>.</p>
</td></tr>
<tr><td style="padding:36px 40px 0 40px;">
<table width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f9fafb;border-radius:12px;box-shadow:0 1px 3px rgba(22,83,199,0.06),0 1px 2px rgba(22,83,199,0.05);">
<tr><td style="padding:20px 20px 0 20px;">
<table width="100%" cellpadding="0" cellspacing="0" border="0">
<tr><td style="padding:14px 0;color:#6b7280;font-size:14px;">Lead</td><td style="padding:14px 0;color:#1f2937;font-size:14px;font-weight:600;text-align:right;">{{invitee_name}}</td></tr>
<tr><td style="padding:14px 0;color:#6b7280;font-size:14px;border-top:1px solid #e5e7eb;">Business</td><td style="padding:14px 0;color:#1f2937;font-size:14px;font-weight:600;text-align:right;border-top:1px solid #e5e7eb;">{{invitee_company}}</td></tr>
<tr><td style="padding:14px 0;color:#6b7280;font-size:14px;border-top:1px solid #e5e7eb;">Meeting With</td><td style="padding:14px 0;color:#1f2937;font-size:14px;font-weight:600;text-align:right;border-top:1px solid #e5e7eb;">{{rep_name}}</td></tr>
<tr><td style="padding:16px 0 20px 0;color:#1653C7;font-size:14px;font-weight:700;border-top:2px solid #1653C7;">Date &amp; Time</td><td style="padding:16px 0 20px 0;color:#1653C7;font-size:15px;font-weight:800;text-align:right;border-top:2px solid #1653C7;">{{start_time_et}} ET</td></tr>
</table></td></tr></table></td></tr>
<tr><td style="padding:36px 40px 0 40px;">&nbsp;</td></tr>
<tr><td style="background-color:#1653C7;padding:28px 40px;text-align:center;">
<table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
<td width="33%" align="center" style="color:#ffffff;font-size:12px;padding:4px;"><strong style="display:block;font-size:22px;color:#ffffff;margin-bottom:4px;">50K+</strong>Businesses Served</td>
<td width="34%" align="center" style="color:#ffffff;font-size:12px;padding:4px;border-left:1px solid rgba(255,255,255,0.25);border-right:1px solid rgba(255,255,255,0.25);"><strong style="display:block;font-size:22px;color:#ffffff;margin-bottom:4px;">$1.5B+</strong>Funded</td>
<td width="33%" align="center" style="color:#ffffff;font-size:12px;padding:4px;"><strong style="display:block;font-size:22px;color:#ffffff;margin-bottom:4px;">4K+</strong>5-Star Reviews</td>
</tr></table></td></tr>
<tr><td style="background-color:#f9fafb;padding:24px 40px;text-align:center;border-top:1px solid #e5e7eb;"><p style="margin:0;font-size:11px;color:#9ca3af;line-height:1.5;">This is an automated notification regarding a meeting booked through your Big Think Capital scheduling link. Reply to this email with any questions.</p></td></tr>
</table></td></tr></table></body></html>`;

// Appendix B of the spec: the skeleton shared by the four Klendify duplicate notices, verbatim.
const DUPLICATE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>{{TITLE}}</title>
</head>
<body style="margin:0; padding:0; background-color:#f4f6f8; font-family: Arial, Helvetica, sans-serif; color:#333333;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f4f6f8; padding:24px 0;">
    <tr>
      <td align="center">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="background-color:#ffffff; border-radius:8px; box-shadow:0 2px 6px rgba(0,0,0,0.06); overflow:hidden;">

          <!-- Header -->
          <tr>
            <td style="background-color:#0a2540; padding:20px 30px; color:#ffffff;">
              <h1 style="margin:0; font-size:20px; font-weight:600;">Big Think Capital</h1>
              <p style="margin:4px 0 0 0; font-size:13px; color:#c9d4e2;">Partner Support Notification</p>
            </td>
          </tr>

          <!-- Body -->
          <tr>
            <td style="padding:30px;">
              <p style="margin:0 0 16px 0; font-size:15px; line-height:1.5;">Hello,</p>

              <p style="margin:0 0 16px 0; font-size:15px; line-height:1.5;">
                {{P1}}
              </p>

              <p style="margin:0 0 20px 0; font-size:15px; line-height:1.5;">
                {{P2}}
              </p>

              <!-- Details Box -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="{{BOX_STYLE}} border-radius:4px; margin:0 0 20px 0;">
                <tr>
                  <td style="padding:16px 20px;">
                    <p style="margin:0 0 10px 0; font-size:14px; font-weight:600; color:#0a2540; text-transform:uppercase; letter-spacing:0.5px;">{{BOX_HEADING}}</p>
                    <p style="margin:0 0 6px 0; font-size:14px; line-height:1.5;">
                      <strong>Company:</strong> {{invitee_company}}
                    </p>
                    <p style="margin:0; font-size:14px; line-height:1.5;">
                      <strong>Email:</strong> {{invitee_email}}
                    </p>
                  </td>
                </tr>
              </table>

              <p style="margin:0 0 16px 0; font-size:15px; line-height:1.5;">
                If you believe this was submitted in error or have additional context you'd like us to review, feel free to reply to this email and we'll be happy to take another look.
              </p>

              <p style="margin:24px 0 0 0; font-size:15px; line-height:1.5;">
                Best regards,<br>
                <strong>Big Think Capital – Partner Support Team</strong>
              </p>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background-color:#f4f6f8; padding:16px 30px; text-align:center; font-size:12px; color:#888888;">
              © Big Think Capital · Melville, NY<br>
              This is an automated notification from our Partner Support system.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

type DuplicateSlots = { subject: string; title: string; p1: string; p2: string; boxStyle: string; boxHeading: string };

const NOT_ACCEPTED_P2 =
  "Because of our duplicate management rules, the lead could not be reassigned to you and will <strong>remain with its current owner</strong>.";

const DUPLICATE_SLOTS: Record<Exclude<PartnerEmailTemplate, "partner_lead_created">, DuplicateSlots> = {
  partner_duplicate_lead_recent: {
    subject: "Duplicate Lead Notification - Lead Not Accepted",
    title: "Duplicate Lead Notice",
    p1: "We wanted to let you know that the lead submitted below <strong>already exists in our system</strong> and has had activity within the <strong>last 3 days</strong>.",
    p2: NOT_ACCEPTED_P2,
    boxStyle: "background-color:#f7f9fc; border-left:4px solid #1976d2;",
    boxHeading: "Lead Details",
  },
  partner_duplicate_lead_stale: {
    subject: "Duplicate Lead Received - Lead Accepted",
    title: "Duplicate Lead Merged",
    p1: "We wanted to let you know that the lead submitted below <strong>already exists in our system</strong> and has <strong>not had activity within the last 3 days</strong>.",
    p2: "Due to our duplicate-management rules, we have <strong>merged this lead under your account</strong>.",
    boxStyle: "background-color:#f1f8f4; border-left:4px solid #2e7d32;",
    boxHeading: "Lead Details",
  },
  partner_duplicate_opp_recent: {
    subject: "Duplicate Opportunity Received - Opportunity Not Accepted",
    title: "Duplicate Opportunity Notice",
    p1: "We wanted to let you know that the lead submitted below <strong>already exists in our system as an opportunity</strong> and has had activity within the <strong>last 7 days</strong>.",
    p2: NOT_ACCEPTED_P2,
    boxStyle: "background-color:#fff8e1; border-left:4px solid #f57c00;",
    boxHeading: "Lead Details",
  },
  partner_duplicate_opp_stale: {
    subject: "Duplicate Opportunity Received - Opportunity Accepted",
    title: "Duplicate Opportunity Merged",
    p1: "We wanted to let you know that the lead submitted below <strong>already exists in our system</strong> as an opportunity and has <strong>not had activity within the last 7 days</strong>.",
    // The legacy text has no period after "account"; it is added here.
    p2: "Due to our duplicate-management rules, we have <strong>merged this opportunity under your account</strong>.",
    boxStyle: "background-color:#f1f8f4; border-left:4px solid #2e7d32;",
    boxHeading: "Opportunity Details",
  },
};

function meetingBooked(d: PartnerEmailData): RenderedPartnerEmail {
  const values = {
    invitee_name: d.inviteeName,
    invitee_company: d.company,
    rep_name: d.repName,
    start_time_et: d.startEt,
  };
  return {
    subject: subjectLine(`Meeting Booked - ${d.inviteeName} (${d.company})`),
    html: fill(MEETING_BOOKED_HTML, values),
    text: [
      "Meeting Booked",
      d.inviteeName,
      "A new lead was created at Big Think Capital.",
      "",
      `Lead: ${d.inviteeName}`,
      `Business: ${d.company}`,
      `Meeting With: ${d.repName}`,
      `Date & Time: ${d.startEt} ET`,
      "",
      "This is an automated notification regarding a meeting booked through your Big Think Capital scheduling link. Reply to this email with any questions.",
    ].join("\n"),
  };
}

function duplicateNotice(slots: DuplicateSlots, d: PartnerEmailData): RenderedPartnerEmail {
  return {
    subject: subjectLine(slots.subject),
    html: fill(
      DUPLICATE_HTML,
      { invitee_company: d.company, invitee_email: d.inviteeEmail },
      { TITLE: slots.title, P1: slots.p1, P2: slots.p2, BOX_STYLE: slots.boxStyle, BOX_HEADING: slots.boxHeading },
    ),
    text: [
      "Hello,",
      "",
      stripTags(slots.p1),
      "",
      stripTags(slots.p2),
      "",
      slots.boxHeading,
      `Company: ${d.company}`,
      `Email: ${d.inviteeEmail}`,
      "",
      "If you believe this was submitted in error or have additional context you'd like us to review, feel free to reply to this email and we'll be happy to take another look.",
      "",
      "Best regards,",
      "Big Think Capital – Partner Support Team",
      "",
      "© Big Think Capital · Melville, NY",
      "This is an automated notification from our Partner Support system.",
    ].join("\n"),
  };
}

/** Renders one partner email. */
export function renderPartnerEmail(template: PartnerEmailTemplate, data: PartnerEmailData): RenderedPartnerEmail {
  if (template === "partner_lead_created") return meetingBooked(data);
  return duplicateNotice(DUPLICATE_SLOTS[template], data);
}
