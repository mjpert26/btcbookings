import { afterEach, describe, expect, it } from "vitest";
import { configureGraph, GraphClient, GraphError, isAccessDenied, orgPath } from "@/server/graph/client";
import { CalendarConnectionBroken } from "@/server/graph/tokens";

afterEach(() => configureGraph(null));

type Call = { url: string; auth: string };

/** A Graph stand-in: `delegated` decides whether the user has a healthy delegated connection. */
function install(opts: { delegated: boolean; mailbox: string | null; respond?: (url: string) => Response }) {
  const calls: Call[] = [];
  const denied: { userId: string; code: string | null }[] = [];
  configureGraph({
    fetch: async (url, init) => {
      calls.push({ url, auth: new Headers(init.headers).get("authorization") ?? "" });
      return opts.respond?.(url) ?? new Response(JSON.stringify({ id: "x" }), { status: 200 });
    },
    tokenProvider: async (userId) => {
      if (!opts.delegated) throw new CalendarConnectionBroken(userId, "No Outlook connection");
      return "delegated-token";
    },
    appTokenProvider: async () => "app-token",
    orgMailbox: async () => opts.mailbox,
    onOrgDenied: async (userId, code) => {
      denied.push({ userId, code });
    },
    sleep: async () => {},
  });
  return { calls, denied };
}

describe("orgPath", () => {
  it("rewrites /me paths to /users/{mailbox}", () => {
    expect(orgPath("/me/events", "a@b.com")).toBe("/users/a%40b.com/events");
    expect(orgPath("/me/calendar/getSchedule", "oid-1")).toBe("/users/oid-1/calendar/getSchedule");
    expect(orgPath("/me?$select=id", "oid-1")).toBe("/users/oid-1?$select=id");
    expect(orgPath("me/events", "oid-1")).toBe("/users/oid-1/events");
  });

  it("keeps other paths and absolute links", () => {
    expect(orgPath("/messages", "oid-1")).toBe("/messages");
    expect(orgPath("/mews", "oid-1")).toBe("/mews");
    const link = "https://graph.microsoft.com/v1.0/users/oid-1/calendarView/delta?$deltatoken=abc";
    expect(orgPath(link, "oid-1")).toBe(link);
  });
});

describe("Graph client route", () => {
  it("uses the delegated token when the user has a healthy connection, even with org access", async () => {
    const { calls } = install({ delegated: true, mailbox: "oid-1" });
    const client = new GraphClient("u1");
    await client.get("/me/events");
    expect(calls[0]).toEqual({ url: "https://graph.microsoft.com/v1.0/me/events", auth: "Bearer delegated-token" });
    expect(await client.resolveRoute()).toEqual({ kind: "delegated" });
  });

  it("uses the app-only token and /users/{mailbox} on the org path", async () => {
    const { calls } = install({ delegated: false, mailbox: "oid-1" });
    const client = new GraphClient("u1");
    await client.post("/me/events", { subject: "x" });
    expect(calls[0]).toEqual({ url: "https://graph.microsoft.com/v1.0/users/oid-1/events", auth: "Bearer app-token" });
    expect(await client.resolveRoute()).toEqual({ kind: "org", mailbox: "oid-1" });
  });

  it("fails as before when there is neither a delegated connection nor org access", async () => {
    const { calls } = install({ delegated: false, mailbox: null });
    await expect(new GraphClient("u1").get("/me/events")).rejects.toBeInstanceOf(CalendarConnectionBroken);
    expect(calls).toHaveLength(0);
  });

  it("marks the mailbox denied on a 403 access denied answer on the org path", async () => {
    const { denied } = install({
      delegated: false,
      mailbox: "oid-1",
      respond: () => new Response(JSON.stringify({ error: { code: "ErrorAccessDenied", message: "Access is denied." } }), { status: 403 }),
    });
    const err = await new GraphClient("u1").get("/me/calendar").catch((e: unknown) => e);
    expect(isAccessDenied(err)).toBe(true);
    expect(denied).toEqual([{ userId: "u1", code: "ErrorAccessDenied" }]);
  });

  it("does not mark the mailbox denied for opted-out requests or on the delegated path", async () => {
    const respond = () => new Response(JSON.stringify({ error: { code: "ErrorAccessDenied" } }), { status: 403 });
    const org = install({ delegated: false, mailbox: "oid-1", respond });
    await expect(new GraphClient("u1").post("/me/onlineMeetings", {}, { orgDeniedMarks: false })).rejects.toBeInstanceOf(GraphError);
    expect(org.denied).toEqual([]);
    const delegated = install({ delegated: true, mailbox: "oid-1", respond });
    await expect(new GraphClient("u1").get("/me/calendar")).rejects.toBeInstanceOf(GraphError);
    expect(delegated.denied).toEqual([]);
  });
});
