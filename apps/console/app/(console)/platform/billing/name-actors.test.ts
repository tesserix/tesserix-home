import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/audit-actors", () => ({
  resolveActors: vi.fn(async (actors: string[]) => new Map(actors.map((a) => [a, { label: a.startsWith("system:") ? "Former account (system:a)" : "Mahesh" }]))),
}));

import { resolveActors } from "@/lib/audit-actors";
import { nameActors } from "./name-actors";

describe("nameActors", () => {
  it("names staff subs and leaves the AI cap's actor alone", async () => {
    const named = await nameActors([{ actor: "sub-1" }, { actor: "system:ai-cap" }]);
    expect(named.map((s) => s.actor)).toEqual(["Mahesh", "system:ai-cap"]);
    expect(vi.mocked(resolveActors).mock.calls[0][0]).toEqual(["sub-1"]);
  });
});
