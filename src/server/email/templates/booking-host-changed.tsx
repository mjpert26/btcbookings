import { Section, Text } from "@react-email/components";
import { brand } from "@/theme/brand";
import { atClock, formatWhen } from "@/server/email/format";
import { translator } from "@/server/email/i18n";
import { colors, Details, EmailLayout, Paragraph, PrimaryButton, TextLink, type DetailRow } from "./layout";
import { locationText, type InviteeEmailData } from "./invitee";

/**
 * Invitee notice that a manual host change gave the meeting a new host (spec 9,
 * booking_host_changed). Localized en/es from messages/*.json (email.hostChanged.*). The time is
 * unchanged; the email shows it with the join link and the manage link.
 */
export type HostChangedEmailData = InviteeEmailData & {
  /** The host the change assigned. */
  newHostName: string;
  /** True when the organizer (primary host) changed; false for a collective co-host. */
  primaryChanged: boolean;
  /** The primary host after the change, who sends the calendar invitation. */
  organizerName: string;
};

export function hostChangedSubject(d: HostChangedEmailData): { subject: string; preview: string } {
  const t = translator(d.locale, "email.hostChanged");
  const when = formatWhen(d.start, d.end, d.timezone, d.locale);
  const vars = { event: d.eventName, date: when.date, at: atClock(d.locale, when.time), time: when.time, zone: when.zoneShort, name: d.newHostName };
  return { subject: t("subject", vars), preview: t("preview", vars) };
}

export function BookingHostChangedEmail(d: HostChangedEmailData) {
  const t = translator(d.locale, "email");
  const when = formatWhen(d.start, d.end, d.timezone, d.locale);
  const loc = locationText(d);
  const rows: DetailRow[] = [
    { label: t("when"), value: `${when.date}, ${when.range}` },
    ...(d.hostNames.length ? [{ label: t("with"), value: d.hostNames.join(", ") }] : []),
    ...(d.partnerName ? [{ label: t("partner"), value: d.partnerName }] : []),
    { label: t("where"), value: loc.url ? <TextLink href={loc.url}>{loc.text}</TextLink> : loc.text },
  ];
  return (
    <EmailLayout
      lang={d.locale}
      preview={hostChangedSubject(d).preview}
      logoUrl={d.logoUrl}
      heading={t("hostChanged.heading")}
      footer={t("footer", { brand: brand.name })}
    >
      <Paragraph>{t("greeting", { name: d.inviteeName })}</Paragraph>
      <Paragraph>{t(d.primaryChanged ? "hostChanged.body" : "hostChanged.bodyCoHost", { name: d.newHostName })}</Paragraph>
      <Paragraph>
        {d.primaryChanged ? t("hostChanged.invitation", { name: d.organizerName }) : t("hostChanged.invitationUpdated", { name: d.organizerName })}
      </Paragraph>
      <Text style={{ color: colors.navy, fontSize: 17, fontWeight: 700, margin: "20px 0 0" }}>{d.eventName}</Text>
      <Details rows={rows} />
      <Text style={{ color: colors.muted, fontSize: 13, margin: "0 0 20px" }}>{t("timezone", { tz: `${when.zoneName} (${d.timezone})` })}</Text>
      {d.manageUrl ? (
        <Section>
          <Paragraph>{t("manageIntro")}</Paragraph>
          <PrimaryButton href={d.manageUrl}>{t("manageLink")}</PrimaryButton>
        </Section>
      ) : null}
    </EmailLayout>
  );
}
