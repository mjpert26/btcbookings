import "server-only";
import { env, type Env } from "@/server/env";
import { integrationSettings } from "@/server/settings/integrations";

/**
 * Whether the app can send lead requests to n8n: the signing secret is set (Admin > Settings
 * overrides the Vercel environment) and the lead and lead-action webhook URLs (environment
 * only) are usable. Shown on the Salesforce admin pages, because lead jobs fail and retry while
 * any of them is missing.
 */

/** The n8n lead workflow URL: N8N_BASE_URL followed by N8N_LEAD_WEBHOOK_PATH. */
export function n8nLeadUrl(e: Pick<Env, "N8N_BASE_URL" | "N8N_LEAD_WEBHOOK_PATH">): string {
  return `${e.N8N_BASE_URL.replace(/\/+$/, "")}${e.N8N_LEAD_WEBHOOK_PATH}`;
}

/** The n8n Lead Actions workflow URL: N8N_BASE_URL followed by N8N_LEAD_ACTION_WEBHOOK_PATH. */
export function n8nLeadActionUrl(e: Pick<Env, "N8N_BASE_URL" | "N8N_LEAD_ACTION_WEBHOOK_PATH">): string {
  return `${e.N8N_BASE_URL.replace(/\/+$/, "")}${e.N8N_LEAD_ACTION_WEBHOOK_PATH}`;
}

export type N8nLeadReadiness = {
  ready: boolean;
  /** Sentences for the admin UI. They name settings, never their values. */
  problems: string[];
  leadUrl: string;
  leadActionUrl: string;
};

export function checkN8nLeadConfig(input: {
  signingSecret: string | undefined;
  /** The Admin > Settings value of N8N_SIGNING_SECRET could not be read on this server. */
  secretUnreadable: boolean;
  baseUrl: string;
  leadPath: string;
  leadActionPath: string;
}): N8nLeadReadiness {
  const problems: string[] = [];
  if (!input.signingSecret?.trim()) {
    problems.push(
      "The n8n signing secret (N8N_SIGNING_SECRET) is not set in Admin > Settings or in Vercel. Lead requests cannot be signed, so lead jobs fail and retry until it is set.",
    );
  } else if (input.secretUnreadable) {
    problems.push(
      "The n8n signing secret saved in Admin > Settings cannot be read on this server, so the Vercel value is used. Lead requests may be rejected by n8n until the saved value is readable again.",
    );
  }

  const leadUrl = n8nLeadUrl({ N8N_BASE_URL: input.baseUrl, N8N_LEAD_WEBHOOK_PATH: input.leadPath });
  if (!input.leadPath.trim()) {
    problems.push("The n8n lead webhook path (N8N_LEAD_WEBHOOK_PATH) is empty in Vercel. Lead jobs cannot reach the n8n lead workflow.");
  } else if (!input.leadPath.startsWith("/")) {
    problems.push(`The n8n lead webhook path (N8N_LEAD_WEBHOOK_PATH) must start with "/". Lead jobs are sent to ${leadUrl}.`);
  } else if (!isHttpUrl(leadUrl)) {
    problems.push("The n8n lead URL (N8N_BASE_URL and N8N_LEAD_WEBHOOK_PATH in Vercel) is not a valid http or https URL.");
  }

  const leadActionUrl = n8nLeadActionUrl({ N8N_BASE_URL: input.baseUrl, N8N_LEAD_ACTION_WEBHOOK_PATH: input.leadActionPath });
  if (!input.leadActionPath.trim()) {
    problems.push(
      "The n8n lead action webhook path (N8N_LEAD_ACTION_WEBHOOK_PATH) is empty in Vercel. Owner sync and rep no-show jobs cannot reach the n8n Lead Actions workflow.",
    );
  } else if (!input.leadActionPath.startsWith("/")) {
    problems.push(`The n8n lead action webhook path (N8N_LEAD_ACTION_WEBHOOK_PATH) must start with "/". Lead action jobs are sent to ${leadActionUrl}.`);
  } else if (!isHttpUrl(leadActionUrl)) {
    problems.push("The n8n lead action URL (N8N_BASE_URL and N8N_LEAD_ACTION_WEBHOOK_PATH in Vercel) is not a valid http or https URL.");
  }
  return { ready: problems.length === 0, problems, leadUrl, leadActionUrl };
}

function isHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

/** Current readiness, using the same settings resolver as the lead job. */
export async function n8nLeadReadiness(): Promise<N8nLeadReadiness> {
  const e = env();
  const cfg = await integrationSettings();
  return checkN8nLeadConfig({
    signingSecret: cfg.N8N_SIGNING_SECRET,
    secretUnreadable: cfg.unavailable.includes("N8N_SIGNING_SECRET"),
    baseUrl: e.N8N_BASE_URL,
    leadPath: e.N8N_LEAD_WEBHOOK_PATH,
    leadActionPath: e.N8N_LEAD_ACTION_WEBHOOK_PATH,
  });
}
