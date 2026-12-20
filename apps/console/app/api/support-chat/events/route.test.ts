import { beforeEach, describe, expect, it, vi } from "vitest";

const getSession = vi.fn();
const check = vi.fn();
const watch = vi.fn();
vi.mock("@tesserix/platform-auth", () => ({
  CapabilityError: class CapabilityError extends Error {},
  getCurrentSession: () => getSession(),
}));
vi.mock("@/lib/auth/operator", () => ({ checkOperatorCapabilityLive: (...a: unknown[]) => check(...a) }));
vi.mock("@/lib/support-chat", async (orig) => ({ ...(await orig<typeof import("@/lib/support-chat")>()), watch: (...a: unknown[]) => watch(...a) }));

import { CapabilityError } from "@tesserix/platform-auth";
import { GET } from "./route";

const req = (qs: string, headers: Record<string, string> = {}) => {
  const r = new Request(`https://console.example/api/support-chat/events?${qs}`, { headers }) as unknown as import("next/server").NextRequest;
  Object.defineProperty(r, "nextUrl", { value: new URL(r.url) });
  return r;
};

describe("GET /api/support-chat/events", () => {
  beforeEach(() => {
    getSession.mockReset().mockResolvedValue({ sub: "op-1", email: "alice@tesserix.app", name: "Alice Doe" });
    check.mockReset().mockResolvedValue(undefined);
    watch.mockReset().mockResolvedValue({ events: [], cursor: 7 });
  });

  it("rejects an unknown environment before anything else", async () => {
    expect((await GET(req("environment=staging"))).status).toBe(400);
    expect(getSession).not.toHaveBeenCalled();
  });

  it("requires a session", async () => {
    getSession.mockResolvedValue(null);
    expect((await GET(req("environment=production"))).status).toBe(401);
  });

  it("needs platform access as well for the development queue", async () => {
    await GET(req("environment=development"));
    expect(check).toHaveBeenCalledWith(expect.anything(), "support");
    expect(check).toHaveBeenCalledWith(expect.anything(), "platform");
    check.mockClear();
    await GET(req("environment=production"));
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("answers 403 without touching the platform when a capability is missing", async () => {
    check.mockRejectedValue(new CapabilityError("support"));
    expect((await GET(req("environment=production"))).status).toBe(403);
    expect(watch).not.toHaveBeenCalled();
  });

  it("resumes from Last-Event-ID, identifies the agent by first name and frames one SSE event", async () => {
    const res = await GET(req("environment=production&after=2", { "last-event-id": "9" }));
    expect(watch).toHaveBeenCalledWith("production", 9, 20, "Alice");
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(await res.text()).toContain("id: 7\n");
  });
});
