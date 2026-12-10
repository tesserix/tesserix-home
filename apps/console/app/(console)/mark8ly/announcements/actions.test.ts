import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@tesserix/platform-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tesserix/platform-auth")>()),
  getCurrentSession: vi.fn(),
}));
vi.mock("@/lib/platform-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform-api")>()),
  createAnnouncement: vi.fn(),
  fetchAnnouncementAudience: vi.fn(),
}));

import { getCurrentSession } from "@tesserix/platform-auth";
import { createAnnouncement, fetchAnnouncementAudience } from "@/lib/platform-api";
import { createAnnouncementAction, previewAudienceAction } from "./actions";

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("AUTH_PROVIDER", "zitadel");
  vi.mocked(getCurrentSession).mockResolvedValue({
    sub: "sub-1",
    email: "ava@tesserix.app",
    roles: ["platform", "mass-send"],
    iat: 0,
    exp: 0,
  } as never);
  vi.mocked(createAnnouncement).mockResolvedValue({} as never);
  vi.mocked(fetchAnnouncementAudience).mockResolvedValue({} as never);
});

describe("mark8ly announcements are pinned to mark8ly", () => {
  const draft = { title: "t", body: "b", severity: "info" as const, statuses: [], publish: false };

  it("create sends exactly mark8ly, whatever the caller supplies", async () => {
    // A server action is a public endpoint: the client can post any shape.
    const forged = { ...draft, products: ["kora"] } as never;
    expect(await createAnnouncementAction(forged)).toEqual({ ok: true });
    expect(vi.mocked(createAnnouncement).mock.calls[0]![0].products).toEqual(["mark8ly"]);
  });

  it("create sends mark8ly when no products are supplied", async () => {
    await createAnnouncementAction(draft);
    expect(vi.mocked(createAnnouncement).mock.calls[0]![0].products).toEqual(["mark8ly"]);
  });

  it("preview counts mark8ly only", async () => {
    await previewAudienceAction(["active"]);
    expect(fetchAnnouncementAudience).toHaveBeenCalledWith(["mark8ly"], ["active"]);
  });
});
