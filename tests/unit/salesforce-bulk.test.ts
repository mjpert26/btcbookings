import { describe, expect, it } from "vitest";
import {
  SF_LEAD_MIN_ATTEMPTS,
  SF_LEAD_RETRY_DELAYS_SECONDS,
  sfLeadMaxAttempts,
  sfLeadRetryDelaySeconds,
  sfLeadRetryWindowSeconds,
} from "@/server/salesforce/retry";
import { checkN8nLeadConfig, n8nLeadActionUrl, n8nLeadUrl } from "@/server/salesforce/readiness";
import { mergeQuestionMappings, parsePageRef } from "@/server/salesforce/admin";

const DAY = 24 * 3600;

describe("lead retry schedule", () => {
  it("covers at least a day with the minimum budget and grows between attempts", () => {
    expect(SF_LEAD_MIN_ATTEMPTS).toBe(8);
    expect(sfLeadMaxAttempts()).toBeGreaterThanOrEqual(SF_LEAD_MIN_ATTEMPTS);
    expect(sfLeadRetryWindowSeconds(SF_LEAD_MIN_ATTEMPTS)).toBeGreaterThanOrEqual(DAY);
    const delays = Array.from({ length: 7 }, (_, i) => sfLeadRetryDelaySeconds(i + 1, 8, 8, () => 0));
    expect(delays).toEqual([...SF_LEAD_RETRY_DELAYS_SECONDS]);
    for (let i = 1; i < delays.length; i++) expect(delays[i]).toBeGreaterThan(delays[i - 1]);
    expect(delays[0]).toBe(60);
  });

  it("adds at most 10% jitter and repeats the last delay for larger budgets", () => {
    expect(sfLeadRetryDelaySeconds(1, 8, 8, () => 0.999)).toBeLessThanOrEqual(66);
    expect(sfLeadRetryDelaySeconds(12, 20, 20, () => 0)).toBe(12 * 3600);
  });

  it("starts the schedule again after a manual retry raises max_attempts", () => {
    // Retried after 8 attempts: max_attempts became 16, so attempt 9 is the first of the new budget.
    expect(sfLeadRetryDelaySeconds(9, 16, 8, () => 0)).toBe(60);
    expect(sfLeadRetryDelaySeconds(10, 16, 8, () => 0)).toBe(300);
    // A job created with fewer attempts than the budget counts from its first attempt.
    expect(sfLeadRetryDelaySeconds(2, 4, 8, () => 0)).toBe(300);
  });
});

describe("n8n lead readiness", () => {
  const ok = {
    signingSecret: "s".repeat(40),
    secretUnreadable: false,
    baseUrl: "https://api.bigthinkcapital.com/",
    leadPath: "/webhook/btc-scheduler/lead",
    leadActionPath: "/webhook/btc-scheduler/lead-action",
  };

  it("is ready with a secret and valid URLs", () => {
    expect(checkN8nLeadConfig(ok)).toEqual({
      ready: true,
      problems: [],
      leadUrl: "https://api.bigthinkcapital.com/webhook/btc-scheduler/lead",
      leadActionUrl: "https://api.bigthinkcapital.com/webhook/btc-scheduler/lead-action",
    });
    expect(n8nLeadUrl({ N8N_BASE_URL: "https://n8n.example.com//", N8N_LEAD_WEBHOOK_PATH: "/x" })).toBe("https://n8n.example.com/x");
  });

  it("warns when the signing secret is missing or unreadable, without showing it", () => {
    const missing = checkN8nLeadConfig({ ...ok, signingSecret: undefined });
    expect(missing.ready).toBe(false);
    expect(missing.problems[0]).toMatch(/N8N_SIGNING_SECRET/);
    expect(checkN8nLeadConfig({ ...ok, signingSecret: "  " }).ready).toBe(false);
    const unreadable = checkN8nLeadConfig({ ...ok, secretUnreadable: true });
    expect(unreadable.ready).toBe(false);
    expect(unreadable.problems.join(" ")).not.toContain(ok.signingSecret);
  });

  it("warns when the lead URL is not usable", () => {
    expect(checkN8nLeadConfig({ ...ok, leadPath: "" }).problems[0]).toMatch(/N8N_LEAD_WEBHOOK_PATH/);
    expect(checkN8nLeadConfig({ ...ok, leadPath: "webhook/lead" }).problems[0]).toMatch(/must start with/);
    expect(checkN8nLeadConfig({ ...ok, baseUrl: "ftp://n8n.example.com" }).ready).toBe(false);
  });

  it("warns when the lead action URL is not usable", () => {
    expect(checkN8nLeadConfig({ ...ok, leadActionPath: "" }).problems[0]).toMatch(/N8N_LEAD_ACTION_WEBHOOK_PATH/);
    expect(checkN8nLeadConfig({ ...ok, leadActionPath: "webhook/lead-action" }).problems[0]).toMatch(/must start with/);
    expect(n8nLeadActionUrl({ N8N_BASE_URL: "https://n8n.example.com/", N8N_LEAD_ACTION_WEBHOOK_PATH: "/a" })).toBe("https://n8n.example.com/a");
  });
});

describe("parsePageRef", () => {
  const id = "3f1c2b7a-9d4e-4f60-8a1b-2c3d4e5f6a7b";

  it("reads event type ids, also inside admin links", () => {
    expect(parsePageRef(id)).toEqual({ kind: "id", id });
    expect(parsePageRef(`https://book.bigthinkcapital.com/admin/event-types/${id.toUpperCase()}/salesforce`)).toEqual({ kind: "id", id });
  });

  it("reads team and personal booking page links", () => {
    expect(parsePageRef("https://book.bigthinkcapital.com/t/rgrowth/financing-intro-call-rg?utm_source=x")).toEqual({
      kind: "path",
      ownerKind: "team",
      ownerSlug: "rgrowth",
      eventSlug: "financing-intro-call-rg",
      language: "en",
    });
    expect(parsePageRef("/t/rgrowth/financing-intro-call-rg/es/")).toMatchObject({ ownerKind: "team", language: "es" });
    expect(parsePageRef("book.bigthinkcapital.com/Jane-Doe/consult")).toEqual({ kind: "path", ownerKind: "user", ownerSlug: "jane-doe", eventSlug: "consult", language: "en" });
  });

  it("reads top-level team links and team links with a member", () => {
    // A top-level owner is a person or a team (one namespace); it is matched against both.
    expect(parsePageRef("/rgrowth/financing-intro-call-rg/es")).toEqual({ kind: "path", ownerKind: "user", ownerSlug: "rgrowth", eventSlug: "financing-intro-call-rg", language: "es" });
    expect(parsePageRef("/rgrowth/jane-doe/financing-intro-call-rg")).toEqual({ kind: "path", ownerKind: "team", ownerSlug: "rgrowth", eventSlug: "financing-intro-call-rg", language: "en" });
    expect(parsePageRef("/rgrowth/jane-doe/financing-intro-call-rg/es")).toMatchObject({ ownerKind: "team", eventSlug: "financing-intro-call-rg", language: "es" });
  });

  it("rejects anything else", () => {
    for (const bad of ["", "   ", "jane-doe", "/t/rgrowth", "/a/b/c/d", "/a/b/c/d/e", "/jane/consult/spanish/x", "/jane/con sult", "/b/" + "x".repeat(70) + "/y"]) {
      expect(parsePageRef(bad)).toBeNull();
    }
  });
});

describe("mergeQuestionMappings", () => {
  it("keeps the page's question mappings when a bulk apply replaces its settings", () => {
    expect(mergeQuestionMappings({ invitee_phone: "MobilePhone" }, ["csbs__ISO__c"], null)).toEqual({ invitee_phone: "MobilePhone" });
    expect(
      mergeQuestionMappings({ invitee_phone: "phone", invitee_name: "Title" }, ["csbs__ISO__c", "LeadSource"], {
        "q:phone_number": "Phone",
        "q:iso": "csbs__iso__c",
        "q:source": "leadsource",
        invitee_email: "Email",
      }),
    ).toEqual({ invitee_name: "Title", "q:phone_number": "Phone" });
  });
});
