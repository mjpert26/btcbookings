import "server-only";
import { Resend } from "resend";
import { PermanentJobError } from "@/server/jobs/types";
import { IntegrationSettingUnavailableError, integrationSettings, settingUnavailable, type IntegrationConfig } from "@/server/settings/integrations";

export type OutgoingEmail = {
  /** One recipient, or several (partner emails). */
  to: string | string[];
  /** Blind copies (partner emails). */
  bcc?: string[];
  /** Reply-To address; without it replies go to EMAIL_FROM. */
  replyTo?: string;
  subject: string;
  html: string;
  text: string;
  attachments?: { filename: string; content: string; contentType: string }[];
  /** Sent as the Resend Idempotency-Key header so job retries never send twice. */
  idempotencyKey: string;
  /** Short label for logs, e.g. the template name. */
  tag: string;
};

export type SendResult = { id: string | null; skipped: boolean };

export type EmailTransport = (email: OutgoingEmail) => Promise<SendResult>;

let override: EmailTransport | null = null;

/** For tests: capture outgoing email instead of calling Resend. Pass null to restore. */
export function setEmailTransport(transport: EmailTransport | null): void {
  override = transport;
}

/** "j***@example.com": enough to correlate logs without storing the address. */
export function redactEmail(address: string): string {
  const [local, domain] = address.split("@");
  if (!domain) return "***";
  return `${local.slice(0, 1)}***@${domain}`;
}

// Resend error names that will not succeed on retry.
const PERMANENT = new Set([
  "validation_error",
  "invalid_from_address",
  "invalid_attachment",
  "invalid_parameter",
  "missing_required_field",
  "invalid_idempotent_request",
  "restricted_api_key",
  "invalid_api_key",
]);

/** The part of the Resend SDK that sendEmail uses. */
export type ResendLike = { emails: Pick<Resend["emails"], "send"> };

export type SendEmailDeps = {
  /** Settings to use instead of integrationSettings(), e.g. a fresh read for a test send. */
  config?: Pick<IntegrationConfig, "RESEND_API_KEY" | "EMAIL_FROM">;
  /** Builds the Resend client for an API key. Tests inject a fake. */
  resend?: (apiKey: string) => ResendLike;
};

/**
 * Sends one email with Resend, using the RESEND_API_KEY and EMAIL_FROM settings (Admin >
 * Settings, else Vercel). Without an API key (until the owner configures Resend) it logs a
 * redacted line and reports success, so jobs complete normally. When the key may be set in
 * Admin > Settings but could not be read, it throws IntegrationSettingUnavailableError so
 * the job is retried instead.
 */
export async function sendEmail(email: OutgoingEmail, deps: SendEmailDeps = {}): Promise<SendResult> {
  if (override) return override(email);
  const e = deps.config ?? (await integrationSettings());
  if (!e.RESEND_API_KEY) {
    if (settingUnavailable(e, "RESEND_API_KEY")) throw new IntegrationSettingUnavailableError("RESEND_API_KEY");
    const to = Array.isArray(email.to) ? email.to : [email.to];
    const more = to.length > 1 ? ` (+${to.length - 1})` : "";
    console.info(`[email] RESEND_API_KEY not set; not sent: ${email.tag} to ${redactEmail(to[0] ?? "")}${more}`);
    return { id: null, skipped: true };
  }
  const resend = deps.resend ? deps.resend(e.RESEND_API_KEY) : new Resend(e.RESEND_API_KEY);
  const { data, error } = await resend.emails.send(
    {
      from: e.EMAIL_FROM,
      to: email.to,
      ...(email.bcc?.length ? { bcc: email.bcc } : {}),
      ...(email.replyTo ? { replyTo: email.replyTo } : {}),
      subject: email.subject,
      html: email.html,
      text: email.text,
      attachments: email.attachments?.map((a) => ({
        filename: a.filename,
        content: Buffer.from(a.content, "utf8"),
        contentType: a.contentType,
      })),
      tags: [{ name: "template", value: email.tag.replace(/[^A-Za-z0-9_-]/g, "_") }],
    },
    { idempotencyKey: email.idempotencyKey },
  );
  if (error) {
    const message = `Resend ${error.name}: ${error.message}`.slice(0, 500);
    if (PERMANENT.has(error.name)) throw new PermanentJobError(message);
    throw new Error(message);
  }
  return { id: data?.id ?? null, skipped: false };
}
