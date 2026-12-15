import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/db/crm-writes", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db/crm-writes")>()),
  createOrganisation: vi.fn(),
}));
vi.mock("@/lib/crm-write", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/crm-write")>()),
  withCrmWrite: vi.fn(),
}));

import { revalidatePath } from "next/cache";
import { SuppressedContactError } from "@/lib/db/crm-repo";
import { createOrganisation, DuplicateContactError } from "@/lib/db/crm-writes";
import { withCrmWrite } from "@/lib/crm-write";
import { followUpSignupAction } from "./actions";

const INPUT = {
  sessionId: "sess-1",
  email: "priya@acme.in",
  name: "acme.in",
  lawfulBasis: "legitimate_interests",
};

describe("followUpSignupAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("creates the lead through withCrmWrite and returns the organisation id", async () => {
    vi.mocked(withCrmWrite).mockResolvedValue({ ok: true, value: { organisationId: "org-9" } });

    const result = await followUpSignupAction(INPUT);

    expect(result).toEqual({ ok: true, organisationId: "org-9" });
    expect(vi.mocked(withCrmWrite).mock.calls[0][1]).toEqual({ capability: "crm" });
    expect(revalidatePath).toHaveBeenCalledWith("/platform/crm");

    const run = vi.mocked(withCrmWrite).mock.calls[0][2];
    await run({ sub: "s", email: "e" });
    expect(createOrganisation).toHaveBeenCalledWith({
      name: "acme.in",
      contact: { email: "priya@acme.in", lawfulBasis: "legitimate_interests", source: "manual" },
      opportunity: { product: "mark8ly" },
    });
  });

  it("audits like the manual create", async () => {
    vi.mocked(withCrmWrite).mockResolvedValue({ ok: true, value: { organisationId: "org-9" } });
    await followUpSignupAction(INPUT);
    const description = vi.mocked(withCrmWrite).mock.calls[0][3]({ organisationId: "org-9" });
    expect(description.action).toBe("crm.organisation.create");
    expect(description.summary).toEqual({ organisations: 1 });
    expect(description.target).toBe("acme.in (org-9)");
  });

  it.each([
    ["blank name", { name: "   " }],
    ["name over 200", { name: "x".repeat(201) }],
    ["implausible email", { email: "not-an-email" }],
    ["missing lawful basis", { lawfulBasis: "" }],
    ["unknown lawful basis", { lawfulBasis: "because" }],
    ["pre-migration marker", { lawfulBasis: "not_recorded_pre_migration" }],
  ])("refuses %s before withCrmWrite", async (_label, over) => {
    const result = await followUpSignupAction({ ...INPUT, ...over });
    expect(result.ok).toBe(false);
    expect(withCrmWrite).not.toHaveBeenCalled();
  });

  it("returns the do-not-contact message", async () => {
    vi.mocked(withCrmWrite).mockImplementation(async (_t, _o, _r, _d, map) => {
      return map?.(new SuppressedContactError(undefined, "on the list")) ?? { ok: false, message: "x" };
    });
    expect(await followUpSignupAction(INPUT)).toEqual({ ok: false, message: "on the list" });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("returns the duplicate message", async () => {
    vi.mocked(withCrmWrite).mockImplementation(async (_t, _o, _r, _d, map) => {
      return map?.(new DuplicateContactError("email")) ?? { ok: false, message: "x" };
    });
    const result = await followUpSignupAction(INPUT);
    expect(result.ok === false && result.message).toMatch(/already/i);
  });

  it("passes the no-permission refusal through", async () => {
    vi.mocked(withCrmWrite).mockResolvedValue({
      ok: false,
      message: "You don't have permission to edit the CRM.",
    });
    expect(await followUpSignupAction(INPUT)).toEqual({
      ok: false,
      message: "You don't have permission to edit the CRM.",
    });
  });
});
