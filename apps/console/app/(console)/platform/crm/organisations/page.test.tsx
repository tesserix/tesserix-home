import { describe, expect, it, vi } from "vitest";

const redirect = vi.fn((url: string) => {
  throw new Error(`NEXT_REDIRECT:${url}`);
});
vi.mock("next/navigation", () => ({ redirect: (url: string) => redirect(url) }));

import OrganisationsRedirect from "./page";

async function landing(searchParams: Record<string, string | string[] | undefined>) {
  await expect(OrganisationsRedirect({ searchParams: Promise.resolve(searchParams) })).rejects.toThrow(
    "NEXT_REDIRECT",
  );
  return redirect.mock.calls.at(-1)![0];
}

// The leads list moved to /platform/crm. Old bookmarks and the import result
// links (`?import=<id>`) must still land on the same rows.
describe("/platform/crm/organisations", () => {
  it("redirects to the CRM page", async () => {
    expect(await landing({})).toBe("/platform/crm");
  });

  it("keeps the query string, repeated params included", async () => {
    expect(await landing({ import: "11111111-1111-1111-1111-111111111111", review: "pending" })).toBe(
      "/platform/crm?import=11111111-1111-1111-1111-111111111111&review=pending",
    );
    expect(await landing({ product: ["a", "b"] })).toBe("/platform/crm?product=a&product=b");
  });
});
