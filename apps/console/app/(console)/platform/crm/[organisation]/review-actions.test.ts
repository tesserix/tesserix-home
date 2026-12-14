import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@tesserix/platform-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tesserix/platform-auth")>()),
  getCurrentSession: vi.fn(),
}));
vi.mock("@/lib/db/crm-review", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db/crm-review")>()),
  reviewOrganisation: vi.fn(),
}));
vi.mock("@/lib/db/tesserix", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db/tesserix")>()),
  tesserixQuery: vi.fn(),
  isDatabaseConfigured: vi.fn(),
}));

import { getCurrentSession } from "@tesserix/platform-auth";
import { revalidatePath } from "next/cache";
import { reviewOrganisation } from "@/lib/db/crm-review";
import { tesserixQuery, isDatabaseConfigured } from "@/lib/db/tesserix";
import { reviewOrganisationAction } from "./review-actions";

const ORG = "11111111-1111-4111-8111-111111111111";

function signIn(roles: readonly string[] | undefined) {
  vi.mocked(getCurrentSession).mockResolvedValue({
    sub: "sub-1",
    email: "ava@tesserix.app",
    roles,
    iat: 0,
    exp: 0,
  } as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("AUTH_PROVIDER", "zitadel");
  vi.mocked(isDatabaseConfigured).mockReturnValue(true);
  vi.mocked(tesserixQuery).mockResolvedValue([]);
  vi.mocked(reviewOrganisation).mockResolvedValue({ from: "pending", to: "approved" });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("reviewOrganisationAction", () => {
  it("lets a CRM editor approve, records it as them, audits it, and refreshes the lists", async () => {
    signIn(["read", "crm"]);

    expect(await reviewOrganisationAction(ORG, "approved")).toEqual({ ok: true });
    expect(reviewOrganisation).toHaveBeenCalledWith({
      organisationId: ORG,
      decision: "approved",
      reason: undefined,
      actor: "ava@tesserix.app",
    });
    const [, params] = vi.mocked(tesserixQuery).mock.calls.at(-1)!;
    expect((params as unknown[])[1]).toBe("crm.organisation.review");
    expect(revalidatePath).toHaveBeenCalledWith(`/platform/crm/${ORG}`);
    expect(revalidatePath).toHaveBeenCalledWith("/platform/crm/organisations");
  });

  it("refuses someone without crm, and reviews nothing", async () => {
    signIn(["read"]);

    expect((await reviewOrganisationAction(ORG, "approved")).ok).toBe(false);
    expect(reviewOrganisation).not.toHaveBeenCalled();
  });

  it("asks for a reason before rejecting, without touching the database", async () => {
    signIn(["read", "crm"]);

    expect(await reviewOrganisationAction(ORG, "rejected", "  ")).toEqual({
      ok: false,
      message: "Give a reason for rejecting this lead.",
    });
    expect(reviewOrganisation).not.toHaveBeenCalled();
  });

  it("refuses a decision other than approved or rejected", async () => {
    signIn(["read", "crm"]);

    expect((await reviewOrganisationAction(ORG, "pending" as never)).ok).toBe(false);
    expect(reviewOrganisation).not.toHaveBeenCalled();
  });
});
