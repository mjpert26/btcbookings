import { describe, expect, it } from "vitest";
import { escapeHtml, renderPartnerEmail, type PartnerEmailData } from "@/server/email/templates/partner-notices";
import { partnerStartEt } from "@/server/email/partner-jobs";
import { PARTNER_EMAIL_TEMPLATES } from "@/server/salesforce/partner-extras";

/** Partner notification templates (docs/partner-extras.md): subjects, escaping and slots. */

const data: PartnerEmailData = {
  inviteeName: "Ana Ruiz",
  inviteeEmail: "ana@example.com",
  company: "Ruiz Bakery",
  repName: "Rep One",
  startEt: "Monday, October 5, 2026 at 10:00 AM",
};

const SUBJECTS = {
  partner_lead_created: "Meeting Booked - Ana Ruiz (Ruiz Bakery)",
  partner_duplicate_lead_recent: "Duplicate Lead Notification - Lead Not Accepted",
  partner_duplicate_lead_stale: "Duplicate Lead Received - Lead Accepted",
  partner_duplicate_opp_recent: "Duplicate Opportunity Received - Opportunity Not Accepted",
  partner_duplicate_opp_stale: "Duplicate Opportunity Received - Opportunity Accepted",
} as const;

describe("renderPartnerEmail", () => {
  it("uses the legacy subjects", () => {
    for (const t of PARTNER_EMAIL_TEMPLATES) expect(renderPartnerEmail(t, data).subject, t).toBe(SUBJECTS[t]);
  });

  it("escapes every placeholder value in the HTML", () => {
    const hostile = { ...data, inviteeName: `<b>Ana</b> & "Co" 'x'`, company: `<b>&"'</b>`, repName: "<i>Rep</i>", inviteeEmail: "a<b>@example.com" };
    for (const t of PARTNER_EMAIL_TEMPLATES) {
      const { html } = renderPartnerEmail(t, hostile);
      expect(html, t).not.toContain("<b>");
      expect(html, t).not.toContain("<i>");
      expect(html, t).toContain("&lt;b&gt;&amp;&quot;&#39;&lt;/b&gt;");
    }
    const booked = renderPartnerEmail("partner_lead_created", hostile).html;
    expect(booked.split("&lt;b&gt;Ana&lt;/b&gt; &amp; &quot;Co&quot; &#39;x&#39;")).toHaveLength(4);
    expect(booked).toContain("&lt;i&gt;Rep&lt;/i&gt;");
    expect(renderPartnerEmail("partner_duplicate_lead_stale", hostile).html).toContain("a&lt;b&gt;@example.com");
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
  });

  it("strips line breaks from subjects", () => {
    const s = renderPartnerEmail("partner_lead_created", { ...data, inviteeName: "Ana\r\nBcc: x@example.com", company: "Bakery\n" }).subject;
    expect(s).not.toMatch(/[\r\n]/);
    expect(s).toBe("Meeting Booked - Ana Bcc: x@example.com (Bakery )");
  });

  it("fills each slot of the Meeting Booked email", () => {
    const { html, text } = renderPartnerEmail("partner_lead_created", data);
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html).toContain("Meeting booked with Ana Ruiz - lead created at Big Think Capital.");
    expect(html.split(">Ana Ruiz</")).toHaveLength(3);
    expect(html).toContain(">Ruiz Bakery</td>");
    expect(html).toContain(">Rep One</td>");
    expect(html).toContain(">Monday, October 5, 2026 at 10:00 AM ET</td>");
    expect(html).toContain("btcwhitenobg.webp");
    expect(text).toBe(
      [
        "Meeting Booked",
        "Ana Ruiz",
        "A new lead was created at Big Think Capital.",
        "",
        "Lead: Ana Ruiz",
        "Business: Ruiz Bakery",
        "Meeting With: Rep One",
        "Date & Time: Monday, October 5, 2026 at 10:00 AM ET",
        "",
        "This is an automated notification regarding a meeting booked through your Big Think Capital scheduling link. Reply to this email with any questions.",
      ].join("\n"),
    );
  });

  it("fills the duplicate notice slots", () => {
    const SLOTS = {
      partner_duplicate_lead_recent: ["Duplicate Lead Notice", "has had activity within the <strong>last 3 days</strong>.", "<strong>remain with its current owner</strong>.", "border-left:4px solid #1976d2;", "Lead Details"],
      partner_duplicate_lead_stale: ["Duplicate Lead Merged", "<strong>not had activity within the last 3 days</strong>.", "<strong>merged this lead under your account</strong>.", "border-left:4px solid #2e7d32;", "Lead Details"],
      partner_duplicate_opp_recent: ["Duplicate Opportunity Notice", "<strong>already exists in our system as an opportunity</strong>", "<strong>remain with its current owner</strong>.", "border-left:4px solid #f57c00;", "Lead Details"],
      partner_duplicate_opp_stale: ["Duplicate Opportunity Merged", "<strong>not had activity within the last 7 days</strong>.", "<strong>merged this opportunity under your account</strong>.", "border-left:4px solid #2e7d32;", "Opportunity Details"],
    } as const;
    for (const [t, [title, p1, p2, style, heading]] of Object.entries(SLOTS)) {
      const { html, text } = renderPartnerEmail(t as keyof typeof SLOTS, data);
      expect(html, t).toContain(`<title>${title}</title>`);
      expect(html, t).toContain(p1);
      expect(html, t).toContain(p2);
      expect(html, t).toContain(`style="${style.startsWith("border") ? "background-color:" : ""}`);
      expect(html, t).toContain(style);
      expect(html, t).toContain(`letter-spacing:0.5px;">${heading}</p>`);
      expect(html, t).toContain("<strong>Company:</strong> Ruiz Bakery");
      expect(html, t).toContain("<strong>Email:</strong> ana@example.com");
      expect(text, t).toContain(`${heading}\nCompany: Ruiz Bakery\nEmail: ana@example.com`);
      expect(text, t).toContain(p1.replace(/<[^>]+>/g, ""));
      expect(text, t).toContain(p2.replace(/<[^>]+>/g, ""));
      expect(text, t).not.toMatch(/<[a-z]/);
      expect(text.startsWith("Hello,\n\nWe wanted to let you know"), t).toBe(true);
      expect(text, t).toContain("Best regards,\nBig Think Capital – Partner Support Team");
      expect(text.endsWith("© Big Think Capital · Melville, NY\nThis is an automated notification from our Partner Support system."), t).toBe(true);
    }
  });

  it("adds the period after the Opportunity Accepted merge sentence", () => {
    const { html, text } = renderPartnerEmail("partner_duplicate_opp_stale", data);
    expect(html).toContain("<strong>merged this opportunity under your account</strong>.");
    expect(text).toContain("merged this opportunity under your account.");
  });

  it("leaves no placeholder behind", () => {
    for (const t of PARTNER_EMAIL_TEMPLATES) {
      const r = renderPartnerEmail(t, data);
      for (const part of [r.subject, r.html, r.text]) expect(part, t).not.toContain("{{");
    }
  });

  it("does not substitute placeholders that appear inside a value", () => {
    const r = renderPartnerEmail("partner_lead_created", { ...data, inviteeName: "{{rep_name}}" });
    expect(r.html).toContain(">{{rep_name}}</p>");
    expect(r.html).toContain(">Rep One</td>");
  });
});

describe("partnerStartEt", () => {
  it("formats the start in Eastern Time on both sides of the DST changes", () => {
    // 2026-03-08: EST to EDT at 2:00 AM local.
    expect(partnerStartEt(new Date("2026-03-07T15:00:00Z"))).toBe("Saturday, March 7, 2026 at 10:00 AM");
    expect(partnerStartEt(new Date("2026-03-09T14:00:00Z"))).toBe("Monday, March 9, 2026 at 10:00 AM");
    // 2026-11-01: EDT to EST at 2:00 AM local.
    expect(partnerStartEt(new Date("2026-10-31T14:30:00Z"))).toBe("Saturday, October 31, 2026 at 10:30 AM");
    expect(partnerStartEt(new Date("2026-11-02T15:30:00Z"))).toBe("Monday, November 2, 2026 at 10:30 AM");
    // Afternoon and the literal " ET" the template adds.
    const html = renderPartnerEmail("partner_lead_created", { ...data, startEt: partnerStartEt(new Date("2026-11-02T20:05:00Z")) }).html;
    expect(html).toContain(">Monday, November 2, 2026 at 3:05 PM ET</td>");
  });
});
