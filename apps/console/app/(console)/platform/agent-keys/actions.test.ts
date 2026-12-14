import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@tesserix/platform-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tesserix/platform-auth")>()),
  getCurrentSession: vi.fn(),
}));
vi.mock("@/lib/crm-keys/keys", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/crm-keys/keys")>()),
  issueAgentKey: vi.fn(),
  revokeKey: vi.fn(),
}));
vi.mock("@/lib/db/tesserix", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db/tesserix")>()),
  tesserixQuery: vi.fn(),
  isDatabaseConfigured: vi.fn(),
}));

import { getCurrentSession } from "@tesserix/platform-auth";
import { issueAgentKey, revokeKey } from "@/lib/crm-keys/keys";
import { tesserixQuery, isDatabaseConfigured } from "@/lib/db/tesserix";
import { issueAgentKeyAction, revokeAgentKeyAction } from "./actions";

function signIn(roles: readonly string[]) {
  vi.mocked(getCurrentSession).mockResolvedValue({
    sub: "sub-1",
    email: "ops@tesserix.app",
    roles,
    iat: 0,
    exp: 0,
  } as never);
}

const lastAuditAction = () => (vi.mocked(tesserixQuery).mock.calls.at(-1)?.[1] as unknown[] | undefined)?.[1];

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("AUTH_PROVIDER", "zitadel");
  vi.mocked(isDatabaseConfigured).mockReturnValue(true);
  vi.mocked(tesserixQuery).mockResolvedValue([]);
  vi.mocked(issueAgentKey).mockResolvedValue({ id: "k1", key: "txk_secret", prefix: "txk_secret" });
  vi.mocked(revokeKey).mockResolvedValue(true);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("agent key actions", () => {
  it("refuse a CRM editor, and touch nothing", async () => {
    signIn(["read", "crm"]);
    expect((await issueAgentKeyAction("muse")).ok).toBe(false);
    expect((await revokeAgentKeyAction("k1")).ok).toBe(false);
    expect(issueAgentKey).not.toHaveBeenCalled();
    expect(revokeKey).not.toHaveBeenCalled();
  });

  it("issue a key once for a super-admin, audited", async () => {
    signIn(["read", "platform", "rotate-credentials"]);
    expect(await issueAgentKeyAction("muse")).toEqual({ ok: true, key: "txk_secret" });
    expect(issueAgentKey).toHaveBeenCalledWith("muse", "ops@tesserix.app");
    expect(lastAuditAction()).toBe("crm.key.issue");
  });

  it("refuse an agent that does not exist", async () => {
    signIn(["read", "platform", "rotate-credentials"]);
    expect((await issueAgentKeyAction("someone" as never)).ok).toBe(false);
    expect(issueAgentKey).not.toHaveBeenCalled();
  });

  it("revoke an agent key, audited, and say so when nothing was revoked", async () => {
    signIn(["read", "platform", "rotate-credentials"]);
    expect(await revokeAgentKeyAction("k1")).toEqual({ ok: true });
    expect(revokeKey).toHaveBeenCalledWith("k1", "ops@tesserix.app");
    expect(lastAuditAction()).toBe("crm.key.revoke");

    vi.mocked(revokeKey).mockResolvedValue(false);
    expect((await revokeAgentKeyAction("gone")).ok).toBe(false);
  });
});
