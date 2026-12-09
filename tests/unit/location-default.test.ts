import { describe, expect, it } from "vitest";
import { NEW_EVENT_TYPE } from "@/app/(app)/event-types/_values";
import { createEventTypeSchema } from "@/server/api/services/eventTypes";

describe("new booking pages default to Phone call", () => {
  it("defaults the form to a phone call", () => {
    expect(NEW_EVENT_TYPE.locationType).toBe("phone");
    expect(NEW_EVENT_TYPE.locationDetail).toBe("");
  });

  it("defaults the API and MCP create schema to a phone call", () => {
    const parsed = createEventTypeSchema.parse({ name: "Intro", slug: "intro-call" });
    expect(parsed.locationType).toBe("phone");
    expect(parsed.locationDetail).toBeNull();
  });
});
