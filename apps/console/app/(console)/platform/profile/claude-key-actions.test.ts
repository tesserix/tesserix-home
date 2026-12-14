import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@tesserix/platform-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tesserix/platform-auth")>()),
  getCurrentSession: vi.fn(),
}));
vi.mock("@/lib/crm-keys/keys", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/crm-keys/keys")>()),
  issuePersonalKey: vi.fn(),
  revokeKey: vi.fn(),
}));
vi.mock("@/lib/db/tesserix", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db/tesserix")>()),
  tesserixQuery: vi.fn(),
  isDatabaseConfigured: vi.fn(),
}));

import { getCurrentSession } from "@tesserix/platform-auth";
import { issuePersonalKey, revokeKey } from "@/lib/crm-keys/keys";
import { tesserixQuery, isDatabaseConfigured } from "@/lib/db/tesserix";
import { issuePersonalKeyAction, revokePersonalKeyAction } from "./claude-key-actions";

function signIn(roles: readonly string[]) {
  vi.mocked(getCurrentSession).mockResolvedValue({
    sub: "sub-ops",
    email: "ops@tesserix.app",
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
  vi.mocked(issuePersonalKey).mockResolvedValue({ id: "k1", key: "txk_mine", prefix: "txk_mine" });
  vi.mocked(revokeKey).mockResolvedValue(true);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("personal Claude keys", () => {
  it("are refused to someone without the CRM", async () => {
    signIn(["read"]);
    expect((await issuePersonalKeyAction("Claude")).ok).toBe(false);
    expect(issuePersonalKey).not.toHaveBeenCalled();
  });

  it("are issued to the signed-in person with the label typed, defaulting to Claude", async () => {
    signIn(["read", "crm"]);
    expect(await issuePersonalKeyAction("  Laptop  ")).toEqual({ ok: true, key: "txk_mine" });
    expect(issuePersonalKey).toHaveBeenCalledWith({ sub: "sub-ops", email: "ops@tesserix.app" }, "Laptop");
    await issuePersonalKeyAction("   ");
    expect(vi.mocked(issuePersonalKey).mock.calls.at(-1)?.[1]).toBe("Claude");
  });

  it("refuse a label that is not text, without throwing", async () => {
    signIn(["read", "crm"]);
    expect((await issuePersonalKeyAction(42 as never)).ok).toBe(false);
    expect(issuePersonalKey).not.toHaveBeenCalled();
  });

  it("refuse a label over 60 characters", async () => {
    signIn(["read", "crm"]);
    expect((await issuePersonalKeyAction("x".repeat(61))).ok).toBe(false);
    expect(issuePersonalKey).not.toHaveBeenCalled();
  });

  it("can only be revoked by their owner", async () => {
    signIn(["read", "crm"]);
    await revokePersonalKeyAction("k-theirs");
    expect(revokeKey).toHaveBeenCalledWith("k-theirs", "ops@tesserix.app", "sub-ops");

    vi.mocked(revokeKey).mockResolvedValue(false);
    expect((await revokePersonalKeyAction("k-theirs")).ok).toBe(false);
  });
});
