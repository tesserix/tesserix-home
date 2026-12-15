import { describe, expect, it, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { OrganisationListRow } from "@/lib/db/crm-repo";
import { UNKNOWN_COUNTRY, UNKNOWN_FOLLOWERS } from "@/lib/db/crm-filters";
import { COUNTRY_LABELS } from "@/lib/db/crm-country";

const listOrganisations = vi.fn();
const fetchDueQueue = vi.fn();
const fetchDriftingQueue = vi.fn();
const session = { roles: ["read", "crm"] as string[] };

vi.mock("@/lib/db/crm-repo", () => ({
  listOrganisations: (...args: unknown[]) => listOrganisations(...args),
}));

vi.mock("@/lib/crm-queues", () => ({
  fetchDueQueue: (...args: unknown[]) => fetchDueQueue(...args),
  fetchDriftingQueue: (...args: unknown[]) => fetchDriftingQueue(...args),
}));

// The page reads the session only to decide whether to offer Import.
vi.mock("@tesserix/platform-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tesserix/platform-auth")>()),
  getCurrentSession: async () => ({ sub: "op-1", roles: session.roles }),
}));
vi.mock("@/lib/internal-access", () => ({ requiresCapability: () => true }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  usePathname: () => "/platform/crm",
  useSearchParams: () => new URLSearchParams(),
}));

import Page, { ORGANISATION_FILTERS } from "./page";

const EMPTY_QUEUE = { rows: [], total: 0, precedingCount: 0, nextCursor: null, previousCursor: null };

beforeEach(() => {
  listOrganisations.mockReset();
  fetchDueQueue.mockReset().mockResolvedValue(EMPTY_QUEUE);
  fetchDriftingQueue.mockReset().mockResolvedValue(EMPTY_QUEUE);
  session.roles = ["read", "crm"];
});

const ORG_ROW: OrganisationListRow = {
  id: "org-1",
  name: "Glebe Flowers",
  location: "Sydney",
  country: "AU",
  contactName: "Priya Raman",
  contactEmail: "priya@glebeflowers.example",
  contactHandle: "glebeflowers",
  contactCount: 1,
  // A website means this is a registered business, not a solo creator —
  // ORG_ROW renders name-first, which is what most of this file's tests
  // (all written before Task 7) assume when they check for `row.name`.
  websiteUrl: "https://glebeflowers.example",
  openOpportunities: 1,
  // A measured count, so the row renders a number rather than the blank cell
  // an unrecorded count gets — this file's tests are about the page, and a
  // null here would only exercise `FollowersCell`'s empty state.
  followersCount: 4200,
  products: [],
  createdAt: "2026-08-01T00:00:00.000Z",
};

function orgRows(count: number): OrganisationListRow[] {
  return Array.from({ length: count }, (_, index) => ({
    ...ORG_ROW,
    id: `org-${index}`,
    name: `Organisation ${index}`,
  }));
}

/** `listOrganisations` returns `{ rows, total, precedingCount, nextCursor,
 *  previousCursor }`. Defaults `total` to `rows.length`, `precedingCount` to
 *  0 and both cursors to `null` — the first-page case for these tests, which
 *  are about the page's own read of the rows/total it's handed. */
function orgPage(
  rows: OrganisationListRow[],
  overrides: {
    total?: number;
    precedingCount?: number;
    nextCursor?: string | null;
    previousCursor?: string | null;
  } = {},
) {
  return {
    rows,
    total: overrides.total ?? rows.length,
    precedingCount: overrides.precedingCount ?? 0,
    nextCursor: overrides.nextCursor ?? null,
    previousCursor: overrides.previousCursor ?? null,
  };
}

describe("OrganisationsPage", () => {
  it("renders the rows it is given", async () => {
    listOrganisations.mockResolvedValue(orgPage([ORG_ROW]));
    render(await Page({ searchParams: Promise.resolve({}) }));
    expect(screen.getByText("Glebe Flowers")).toBeInTheDocument();
  });

  it("passes the search term through to the repo rather than filtering in the page", async () => {
    // Filtering a returned page in TypeScript answers "matches among the
    // first N" rather than "the first N matches" — Ruling 11, the same
    // reason the queue filters in SQL.
    listOrganisations.mockResolvedValue(orgPage([]));
    render(await Page({ searchParams: Promise.resolve({ q: "priya" }) }));
    expect(listOrganisations).toHaveBeenCalledWith({ search: "priya" }, expect.any(Number), { cursor: undefined });
  });

  it("shows the filtered-empty state when a search matches nothing", async () => {
    listOrganisations.mockResolvedValue(orgPage([]));
    render(await Page({ searchParams: Promise.resolve({ q: "nobody" }) }));
    expect(screen.getByText("No matches")).toBeInTheDocument();
  });

  it("shows the plain empty state when there is no search and no data", async () => {
    listOrganisations.mockResolvedValue(orgPage([]));
    render(await Page({ searchParams: Promise.resolve({}) }));
    expect(screen.getByText("Nothing here yet")).toBeInTheDocument();
  });

  it("shows the instrumentation-unavailable state when the tables are missing", async () => {
    // 42P01 — the CRM migrations have not been run. This must not read as
    // "no organisations exist".
    const undefinedTable = Object.assign(new Error("relation does not exist"), {
      code: "42P01",
    });
    listOrganisations.mockRejectedValue(undefinedTable);
    render(await Page({ searchParams: Promise.resolve({}) }));
    expect(screen.getByText("Not set up yet")).toBeInTheDocument();
  });

  // This isn't in the brief — it's a ruling. A later task links an import's
  // result page to `/platform/crm?import=<uuid>`; without
  // mapping `?import=` to `OrganisationFilter.importId` that link lands on
  // the unfiltered list showing every organisation, which is exactly the
  // "reports 47 created, shows you nothing" dead end #213 exists to close.
  describe("review lists", () => {
    it("says what an empty review list means, rather than suggesting an import", async () => {
      listOrganisations.mockResolvedValue(orgPage([]));
      render(await Page({ searchParams: Promise.resolve({ review: "pending" }) }));
      expect(screen.getByText("Nothing is awaiting review.")).toBeInTheDocument();
      expect(screen.queryByText(/Import some leads/)).toBeNull();
    });

    it("says so for an empty rejected list too", async () => {
      listOrganisations.mockResolvedValue(orgPage([]));
      render(await Page({ searchParams: Promise.resolve({ review: "rejected" }) }));
      expect(screen.getByText("Nothing has been rejected.")).toBeInTheDocument();
    });

    it("maps ?review=pending and ?review=rejected to the review filter, and ignores anything else", async () => {
      listOrganisations.mockResolvedValue(orgPage([]));
      render(await Page({ searchParams: Promise.resolve({ review: "pending" }) }));
      expect(listOrganisations.mock.calls[0][0]).toEqual({ review: "pending" });

      listOrganisations.mockClear();
      render(await Page({ searchParams: Promise.resolve({ review: "rejected" }) }));
      expect(listOrganisations.mock.calls[0][0]).toEqual({ review: "rejected" });

      listOrganisations.mockClear();
      render(await Page({ searchParams: Promise.resolve({ review: "nonsense" }) }));
      expect(listOrganisations.mock.calls[0][0]).toEqual({});
    });

    it("shows the CRM tabs with Leads current and counts what awaits review", async () => {
      listOrganisations.mockImplementation(async (filter: { review?: string }) =>
        filter.review === "pending" ? orgPage([], { total: 3 }) : orgPage([ORG_ROW]),
      );
      render(await Page({ searchParams: Promise.resolve({}) }));

      const nav = screen.getByRole("navigation", { name: "CRM sections" });
      const current = nav.querySelector("a[aria-current='page']");
      expect(current?.textContent).toBe("Leads");
      expect(screen.getByRole("link", { name: /Awaiting review/ }).textContent).toContain("3");
    });

    it("marks the review list it is showing as the current tab", async () => {
      listOrganisations.mockResolvedValue(orgPage([]));
      render(await Page({ searchParams: Promise.resolve({ review: "rejected" }) }));

      const nav = screen.getByRole("navigation", { name: "CRM sections" });
      expect(nav.querySelector("a[aria-current='page']")?.textContent).toBe("Rejected");
    });
  });

  it("maps ?import= to OrganisationFilter.importId", async () => {
    listOrganisations.mockResolvedValue(orgPage([]));
    render(
      await Page({
        searchParams: Promise.resolve({ import: "8f14e45f-ceea-467e-b7ea-05a3778a1234" }),
      }),
    );
    expect(listOrganisations).toHaveBeenCalledWith(
      { importId: "8f14e45f-ceea-467e-b7ea-05a3778a1234" },
      expect.any(Number),
      { cursor: undefined },
    );
  });

  // Finding 1: real pagination lands in Task 2. The truncation notice this
  // replaced said only "there are more" — an operator sizing up a 259-lead
  // backlog needs the number, and a way to actually reach page 2.
  describe("pagination", () => {
    it("asks the repo for exactly PAGE_SIZE rows per page", async () => {
      listOrganisations.mockResolvedValue(orgPage([]));
      render(await Page({ searchParams: Promise.resolve({}) }));
      const [, limit] = listOrganisations.mock.calls[0];
      expect(limit).toBe(100);
    });

    it("shows which rows of the total are on screen, as a range", async () => {
      listOrganisations.mockResolvedValue(orgPage(orgRows(100), { total: 259, nextCursor: "abc" }));
      render(await Page({ searchParams: Promise.resolve({}) }));
      expect(screen.getByText(/1–100 of 259/i)).toBeInTheDocument();
    });

    it("reports the range for a later page, not the page size again", async () => {
      // The bug this pins: a bare `rows.length` made page 1 and page 2 both
      // read "100 of 259", so an operator could not tell which page they
      // were on.
      listOrganisations.mockResolvedValue(
        orgPage(orgRows(100), { total: 259, precedingCount: 100, nextCursor: "def" }),
      );
      render(await Page({ searchParams: Promise.resolve({ cursor: "abc" }) }));
      expect(screen.getByText(/101–200 of 259/i)).toBeInTheDocument();
    });

    it("reports the range for a short final page", async () => {
      listOrganisations.mockResolvedValue(orgPage(orgRows(59), { total: 259, precedingCount: 200 }));
      render(await Page({ searchParams: Promise.resolve({ cursor: "def" }) }));
      expect(screen.getByText(/201–259 of 259/i)).toBeInTheDocument();
    });

    it("offers a next control only when there is a next page", async () => {
      listOrganisations.mockResolvedValue(orgPage(orgRows(100), { total: 259, nextCursor: "abc" }));
      render(await Page({ searchParams: Promise.resolve({}) }));
      expect(screen.getByRole("link", { name: /next/i })).toBeInTheDocument();
    });

    it("offers no next control on the last page", async () => {
      listOrganisations.mockResolvedValue(orgPage(orgRows(9)));
      render(await Page({ searchParams: Promise.resolve({}) }));
      expect(screen.queryByRole("link", { name: /next/i })).toBeNull();
    });

    it("passes the cursor through to the repo", async () => {
      listOrganisations.mockResolvedValue(orgPage([]));
      render(await Page({ searchParams: Promise.resolve({ cursor: "abc" }) }));
      expect(listOrganisations).toHaveBeenCalledWith(expect.anything(), expect.any(Number), { cursor: "abc" });
    });

    it("offers a previous control only when there is a page behind this one", async () => {
      listOrganisations.mockResolvedValue(
        orgPage(orgRows(100), { total: 259, precedingCount: 100, nextCursor: "n", previousCursor: "p" }),
      );
      render(await Page({ searchParams: Promise.resolve({ cursor: "abc" }) }));
      const previous = screen.getByRole("link", { name: /previous page of organisations/i });
      expect(new URLSearchParams((previous.getAttribute("href") ?? "").split("?")[1]).get("cursor")).toBe("p");
    });

    it("offers no previous control on page one", async () => {
      listOrganisations.mockResolvedValue(orgPage(orgRows(100), { total: 259, nextCursor: "abc" }));
      render(await Page({ searchParams: Promise.resolve({}) }));
      expect(screen.queryByRole("link", { name: /previous/i })).toBeNull();
    });

    it("carries every other param onto the previous link too", async () => {
      // Same defect as the next link: a builder that named the params it
      // knew about would drop an operator's filters the moment they paged
      // BACK, which is the direction nothing exercised until now.
      listOrganisations.mockResolvedValue(
        orgPage(orgRows(100), { total: 259, precedingCount: 100, previousCursor: "p" }),
      );
      render(
        await Page({
          searchParams: Promise.resolve({ q: "priya", someFutureFilter: "x", cursor: "abc" }),
        }),
      );
      const previous = screen.getByRole("link", { name: /previous/i });
      const params = new URLSearchParams((previous.getAttribute("href") ?? "").split("?")[1]);
      expect(params.get("q")).toBe("priya");
      expect(params.get("someFutureFilter")).toBe("x");
      // The stale cursor is replaced, never appended alongside the new one.
      expect(params.getAll("cursor")).toEqual(["p"]);
    });

    // Not in the brief — a ruling. A later task adds four more filter params
    // (`product`, `country`, `followers`, `email`); a next-link builder that
    // named only `q` and `import` would silently drop an operator's other
    // filters the moment they page, landing them on an unfiltered page 2
    // with no reason to suspect the link rather than the data.
    it("preserves an unrelated search param when building the next link", async () => {
      listOrganisations.mockResolvedValue(orgPage(orgRows(100), { total: 259, nextCursor: "abc" }));
      render(
        await Page({ searchParams: Promise.resolve({ q: "priya", someFutureFilter: "x" }) }),
      );
      const next = screen.getByRole("link", { name: /next/i });
      const href = next.getAttribute("href") ?? "";
      const params = new URLSearchParams(href.split("?")[1]);
      expect(params.get("q")).toBe("priya");
      expect(params.get("someFutureFilter")).toBe("x");
      expect(params.get("cursor")).toBe("abc");
      // The leads list is the CRM page itself.
      expect(href.split("?")[0]).toBe("/platform/crm");
    });
  });

  it("shows the filtered-empty state, not the plain empty state, when an import filter matches nothing", async () => {
    listOrganisations.mockResolvedValue(orgPage([]));
    render(
      await Page({
        searchParams: Promise.resolve({ import: "8f14e45f-ceea-467e-b7ea-05a3778a1234" }),
      }),
    );
    expect(screen.getByText("No matches")).toBeInTheDocument();
    expect(screen.queryByText("Nothing here yet")).toBeNull();
  });

  describe("filter bar", () => {
    it("passes every recognised filter through to the repo", async () => {
      listOrganisations.mockResolvedValue(orgPage([]));
      render(
        await Page({
          searchParams: Promise.resolve({
            q: "priya",
            product: "mark8ly",
            country: "IN",
            followers: "over10k",
            email: "1",
          }),
        }),
      );
      expect(listOrganisations).toHaveBeenCalledWith(
        { search: "priya", product: "mark8ly", country: "IN", followers: "over10k", hasEmail: true },
        expect.any(Number),
        { cursor: undefined },
      );
    });

    it("drops an unrecognised follower band rather than passing it to SQL", async () => {
      // Same contract the queue's readQueueFilters follows: an unrecognised
      // value means no filter, never a value the repo has to defend against.
      listOrganisations.mockResolvedValue(orgPage([]));
      render(await Page({ searchParams: Promise.resolve({ followers: "banana" }) }));
      expect(listOrganisations).toHaveBeenCalledWith({}, expect.any(Number), { cursor: undefined });
    });

    it("passes the unknown country and follower sentinels through to the repo", async () => {
      // Each sentinel fails the recognised-value check its filter applies to
      // real values (COUNTRY_LABELS / FOLLOWER_BANDS), so both have to be
      // admitted explicitly — otherwise picking "Unknown" reads as no filter
      // at all and the surface silently ignores the option it just offered.
      listOrganisations.mockResolvedValue(orgPage([]));
      render(
        await Page({
          searchParams: Promise.resolve({
            country: UNKNOWN_COUNTRY,
            followers: UNKNOWN_FOLLOWERS,
          }),
        }),
      );
      expect(listOrganisations).toHaveBeenCalledWith(
        { country: UNKNOWN_COUNTRY, followers: UNKNOWN_FOLLOWERS },
        expect.any(Number),
        { cursor: undefined },
      );
    });

    it("offers Unknown on both the country and follower filters", async () => {
      // 208 of 259 organisations have no derived country and 51 no follower
      // count; without these options the filters hide them with nothing said.
      //
      // Asserted per descriptor rather than by opening both `Select`s and
      // counting "Unknown" in the DOM: Radix portals each open select's
      // content, and a rendered-text assertion passed even with the follower
      // option deleted, because the country select's own "Unknown" was still
      // mounted. The exact-value assertion below cannot confuse the two.
      const options = (key: string) =>
        ORGANISATION_FILTERS.find((d) => d.key === key)?.options?.map((o) => o.value);
      expect(options("country")).toEqual([...Object.keys(COUNTRY_LABELS), UNKNOWN_COUNTRY]);
      expect(options("followers")).toEqual([
        "under1k",
        "k1to10k",
        "over10k",
        UNKNOWN_FOLLOWERS,
      ]);
      // A data state, never a value: "0" or "None" would read as a measured
      // follower count of zero.
      for (const key of ["country", "followers"]) {
        const descriptor = ORGANISATION_FILTERS.find((d) => d.key === key);
        expect(descriptor?.options?.at(-1)?.label).toBe("Unknown");
      }

      // And it reaches the operator: the option lives inside a Radix
      // `Select`, which portals its content only once opened.
      listOrganisations.mockResolvedValue(orgPage([]));
      render(await Page({ searchParams: Promise.resolve({}) }));
    await act(async () => {}); // let the follow-ups strip settle before interacting
      fireEvent.click(screen.getByLabelText("Followers"));
      expect(screen.getByText("Unknown")).toBeInTheDocument();
    });

    it("resolves filtered-empty, not empty, when a filter matches nothing", async () => {
      listOrganisations.mockResolvedValue(orgPage([]));
      render(await Page({ searchParams: Promise.resolve({ product: "mark8ly" }) }));
      expect(screen.getByText("No matches")).toBeInTheDocument();
      expect(screen.queryByText("Nothing here yet")).toBeNull();
    });

    it("offers Unassigned as a product option", async () => {
      // Every migrated lead is unassigned; without this option the product
      // filter hides the entire current dataset. The option lives inside a
      // Radix `Select`, which portals its content only once opened.
      listOrganisations.mockResolvedValue(orgPage([]));
      render(await Page({ searchParams: Promise.resolve({}) }));
    await act(async () => {}); // let the follow-ups strip settle before interacting
      fireEvent.click(screen.getByLabelText("Product"));
      expect(screen.getByText(/unassigned/i)).toBeInTheDocument();
    });

    it("drops an unrecognised product rather than passing it to SQL", async () => {
      // Same contract as the followers rejection above: a product the
      // estate doesn't declare (and that isn't UNASSIGNED_PRODUCT) is not a
      // value the repo should ever have to defend against.
      listOrganisations.mockResolvedValue(orgPage([]));
      render(await Page({ searchParams: Promise.resolve({ product: "not-a-real-product" }) }));
      expect(listOrganisations).toHaveBeenCalledWith({}, expect.any(Number), { cursor: undefined });
    });

    it("drops an unrecognised country rather than passing it to SQL", async () => {
      // Country is a closed set (COUNTRY_LABELS); a code outside it must
      // read as unfiltered, not reach the repo's exact-match clause.
      listOrganisations.mockResolvedValue(orgPage([]));
      render(await Page({ searchParams: Promise.resolve({ country: "ZZ" }) }));
      expect(listOrganisations).toHaveBeenCalledWith({}, expect.any(Number), { cursor: undefined });
    });

    it("drops an Object.prototype member name as a country rather than passing it to SQL", async () => {
      // `rawCountry in COUNTRY_LABELS` walked the prototype chain, so
      // `?country=__proto__` (or `constructor`, `toString`) read as a
      // recognised code and reached the repo's exact-match clause.
      for (const key of ["__proto__", "constructor", "toString"]) {
        listOrganisations.mockClear();
        listOrganisations.mockResolvedValue(orgPage([]));
        render(await Page({ searchParams: Promise.resolve({ country: key }) }));
        expect(listOrganisations).toHaveBeenCalledWith({}, expect.any(Number), { cursor: undefined });
      }
    });

    it("only recognises email=1, dropping any other value rather than enabling the filter", async () => {
      // `hasEmail` is a boolean gate: anything other than the exact string
      // "1" (a stray "true", an accidental "0") must not silently turn the
      // filter on.
      listOrganisations.mockResolvedValue(orgPage([]));
      render(await Page({ searchParams: Promise.resolve({ email: "true" }) }));
      expect(listOrganisations).toHaveBeenCalledWith({}, expect.any(Number), { cursor: undefined });

      listOrganisations.mockClear();
      render(await Page({ searchParams: Promise.resolve({ email: "0" }) }));
      expect(listOrganisations).toHaveBeenCalledWith({}, expect.any(Number), { cursor: undefined });
    });
  });

  describe("handle-first identity for solo creators", () => {
    const soloCreatorRow: OrganisationListRow = {
      ...ORG_ROW,
      id: "org-solo",
      name: "Glebe Flowers",
      contactHandle: "glebeflowers",
      contactCount: 1,
      websiteUrl: null,
    };

    const realBusinessRow: OrganisationListRow = {
      ...ORG_ROW,
      id: "org-business",
      name: "Newtown Roasters",
      contactHandle: "newtownroasters",
      contactCount: 1,
      websiteUrl: "https://newtownroasters.example",
    };

    it("leads with the handle for a single-contact organisation with no website", async () => {
      // 201 of 259 production rows are exactly this shape: a solo creator whose
      // organisation name is derived from their profile.
      listOrganisations.mockResolvedValue(orgPage([soloCreatorRow]));
      render(await Page({ searchParams: Promise.resolve({}) }));
      const link = screen.getByRole("link", { name: /@glebeflowers/ });
      expect(link).toBeInTheDocument();
    });

    it("leads with the organisation name when it is a real business", async () => {
      // A row with a website or several contacts is a business, and its name is
      // the thing an operator recognises. 58 of 259 have a website.
      listOrganisations.mockResolvedValue(orgPage([realBusinessRow]));
      render(await Page({ searchParams: Promise.resolve({}) }));
      expect(screen.getByRole("link", { name: /Newtown Roasters/ })).toBeInTheDocument();
    });

    it("still shows the organisation name as secondary when leading with a handle", async () => {
      // Never hide it — the operator may have typed that name into search.
      listOrganisations.mockResolvedValue(orgPage([soloCreatorRow]));
      render(await Page({ searchParams: Promise.resolve({}) }));
      expect(screen.getByText("Glebe Flowers")).toBeInTheDocument();
    });

    it("leads with the organisation name when the org has more than one contact, even with no website and a handle present", async () => {
      // The case `contactCount === 1` exists to guard: several named contacts
      // means a real business regardless of website. Untested until now, this
      // clause could be removed or flipped to `!== 1` without any test here
      // catching it.
      const multiContactRow: OrganisationListRow = {
        ...ORG_ROW,
        id: "org-multi",
        name: "Newtown Roasters",
        contactHandle: "newtownroasters",
        contactCount: 2,
        websiteUrl: null,
      };
      listOrganisations.mockResolvedValue(orgPage([multiContactRow]));
      render(await Page({ searchParams: Promise.resolve({}) }));
      expect(screen.getByRole("link", { name: /Newtown Roasters/ })).toBeInTheDocument();
      expect(screen.queryByText("@newtownroasters")).toBeNull();
    });
  });
  // Task 2 (#252 section J). The organisations list is the only CRM surface
  // whose ordering an operator chooses, so `?sort=`/`?dir=` are new untrusted
  // input on a query string that already carries six filters and a cursor.
  describe("sorting", () => {
    it("passes a recognised sort through to the repo, paging by offset", async () => {
      listOrganisations.mockResolvedValue(orgPage([]));
      render(await Page({ searchParams: Promise.resolve({ sort: "followers", dir: "asc" }) }));
      expect(listOrganisations).toHaveBeenCalledWith({}, expect.any(Number), {
        sort: { key: "followers", direction: "asc" },
        page: 1,
      });
    });

    it("reads an unrecognised sort key as unsorted rather than letting it reach the repo", async () => {
      // Deliberate degradation, not a swallowed error: the repo throws
      // `UnknownSortKeyError` on a key it does not know, and a 500 is the
      // wrong answer to a hand-edited URL. Same contract every filter on this
      // surface follows — an unrecognised value means no filter at all.
      listOrganisations.mockResolvedValue(orgPage([]));
      render(await Page({ searchParams: Promise.resolve({ sort: "contacts", dir: "desc" }) }));
      expect(listOrganisations).toHaveBeenCalledWith({}, expect.any(Number), { cursor: undefined });
    });

    it("reads an Object.prototype member name as unsorted", async () => {
      // The same defect `?country=__proto__` had: `raw in RECORD` walks the
      // prototype chain, so `__proto__`, `constructor` and `toString` all read
      // as recognised keys — and here the value they would resolve to is
      // spliced into an ORDER BY.
      for (const key of ["__proto__", "constructor", "toString"]) {
        listOrganisations.mockClear();
        listOrganisations.mockResolvedValue(orgPage([]));
        render(await Page({ searchParams: Promise.resolve({ sort: key }) }));
        expect(listOrganisations, key).toHaveBeenCalledWith({}, expect.any(Number), {
          cursor: undefined,
        });
      }
    });

    it("gives each column the direction an operator means when ?dir= is absent", async () => {
      // Name reads A–Z; a follower count and a creation date read biggest and
      // newest first. One shared default would be wrong for one of them.
      const expected = { name: "asc", followers: "desc", created: "desc" } as const;
      for (const [key, direction] of Object.entries(expected)) {
        listOrganisations.mockClear();
        listOrganisations.mockResolvedValue(orgPage([]));
        render(await Page({ searchParams: Promise.resolve({ sort: key }) }));
        expect(listOrganisations, key).toHaveBeenCalledWith({}, expect.any(Number), {
          sort: { key, direction },
          page: 1,
        });
      }
    });

    it("falls back to that default when ?dir= is not a direction, keeping the sort", async () => {
      // The key is recognised; only the direction is junk. Dropping the sort
      // as well would answer a typo by silently reordering the whole table.
      listOrganisations.mockResolvedValue(orgPage([]));
      render(await Page({ searchParams: Promise.resolve({ sort: "name", dir: "sideways" }) }));
      expect(listOrganisations).toHaveBeenCalledWith({}, expect.any(Number), {
        sort: { key: "name", direction: "asc" },
        page: 1,
      });
    });

    it("drops the cursor when a sort is active rather than sending both", async () => {
      // A keyset position is meaningless under a different ORDER BY, and
      // `ListOrganisationsOptions` is a union precisely so the two cannot be
      // asked for at once.
      listOrganisations.mockResolvedValue(orgPage([]));
      render(
        await Page({ searchParams: Promise.resolve({ sort: "name", cursor: "abc" }) }),
      );
      expect(listOrganisations).toHaveBeenCalledWith({}, expect.any(Number), {
        sort: { key: "name", direction: "asc" },
        page: 1,
      });
    });

    it("reads ?page= under a sort", async () => {
      listOrganisations.mockResolvedValue(orgPage([]));
      render(await Page({ searchParams: Promise.resolve({ sort: "name", page: "3" }) }));
      expect(listOrganisations).toHaveBeenCalledWith({}, expect.any(Number), {
        sort: { key: "name", direction: "asc" },
        page: 3,
      });
    });

    it("ignores ?page= with no sort, where the cursor is the position", async () => {
      listOrganisations.mockResolvedValue(orgPage([]));
      render(await Page({ searchParams: Promise.resolve({ page: "3", cursor: "abc" }) }));
      expect(listOrganisations).toHaveBeenCalledWith({}, expect.any(Number), { cursor: "abc" });
    });

    it("reads a nonsense ?page= as the first page rather than throwing", async () => {
      // `listOrganisations` throws a RangeError on a page below 1. That is the
      // backstop; this surface must not reach it from a hand-edited URL.
      for (const raw of ["0", "-2", "abc", ""]) {
        listOrganisations.mockClear();
        listOrganisations.mockResolvedValue(orgPage([]));
        render(await Page({ searchParams: Promise.resolve({ sort: "name", page: raw }) }));
        expect(listOrganisations, `page=${raw}`).toHaveBeenCalledWith(
          {},
          expect.any(Number),
          { sort: { key: "name", direction: "asc" }, page: 1 },
        );
      }
    });

    it("clamps an absurd ?page= instead of handing the offset it implies to SQL", async () => {
      listOrganisations.mockResolvedValue(orgPage([]));
      render(
        await Page({
          searchParams: Promise.resolve({ sort: "name", page: "999999999999999999999999" }),
        }),
      );
      const [, , options] = listOrganisations.mock.calls[0];
      expect(options.page).toBeLessThanOrEqual(10_000);
      expect(Number.isSafeInteger(options.page)).toBe(true);
    });

    it("pages a sorted view by ?page=, carrying the sort and the filters", async () => {
      listOrganisations.mockResolvedValue(orgPage(orgRows(100), { total: 259 }));
      render(
        await Page({
          searchParams: Promise.resolve({ sort: "followers", dir: "desc", q: "priya" }),
        }),
      );
      const next = screen.getByRole("link", { name: /next/i });
      const params = new URLSearchParams((next.getAttribute("href") ?? "").split("?")[1]);
      expect(params.get("page")).toBe("2");
      expect(params.get("sort")).toBe("followers");
      expect(params.get("dir")).toBe("desc");
      expect(params.get("q")).toBe("priya");
    });

    it("leaves no cursor on a sorted page link", async () => {
      // A cursor left over from the unsorted view names a position in
      // `(created_at, id)` order, which is not the order this page is in. The
      // options union keeps it out of the query; carrying it in the link would
      // put it back on the URL for whoever shares that link and clears the sort.
      listOrganisations.mockResolvedValue(orgPage(orgRows(100), { total: 259 }));
      render(
        await Page({
          searchParams: Promise.resolve({ sort: "name", cursor: "abc" }),
        }),
      );
      const next = screen.getByRole("link", { name: /next/i });
      const params = new URLSearchParams((next.getAttribute("href") ?? "").split("?")[1]);
      expect(params.get("cursor")).toBeNull();
    });

    it("offers no next control on the last sorted page", async () => {
      // 259 rows at 100 a page: page 3 holds the last 59 and there is nothing
      // after it. Computed against this surface's own page size — against
      // `ENTITIES_LIMIT` it reads 100 rows ahead instead of 200 and offers a
      // Next to an empty page.
      listOrganisations.mockResolvedValue(
        orgPage(orgRows(59), { total: 259, precedingCount: 200 }),
      );
      render(await Page({ searchParams: Promise.resolve({ sort: "name", page: "3" }) }));
      expect(screen.queryByRole("link", { name: /next/i })).toBeNull();
      expect(screen.getByText(/201–259 of 259/i)).toBeInTheDocument();
    });

    it("offers a previous control back to page one from page two", async () => {
      listOrganisations.mockResolvedValue(
        orgPage(orgRows(100), { total: 259, precedingCount: 100 }),
      );
      render(await Page({ searchParams: Promise.resolve({ sort: "name", page: "2" }) }));
      const previous = screen.getByRole("link", { name: /previous page of organisations/i });
      const href = previous.getAttribute("href") ?? "";
      // Page 1 carries no `page` param — one canonical URL for the first page.
      expect(new URLSearchParams(href.split("?")[1]).get("page")).toBeNull();
      expect(new URLSearchParams(href.split("?")[1]).get("sort")).toBe("name");
    });

    // Read off the rendered header rather than off a props spy: `aria-sort`
    // is what the page's sort actually becomes, so an ordering computed
    // correctly and then dropped on the way to the markup fails here.
    it("marks the sorted column on the view it renders", async () => {
      listOrganisations.mockResolvedValue(orgPage([ORG_ROW]));
      render(await Page({ searchParams: Promise.resolve({ sort: "followers", dir: "asc" }) }));
      expect(
        screen.getByRole("columnheader", { name: "Followers" }).getAttribute("aria-sort"),
      ).toBe("ascending");
    });

    it("marks no column when nothing is sorted", async () => {
      listOrganisations.mockResolvedValue(orgPage([ORG_ROW]));
      render(await Page({ searchParams: Promise.resolve({}) }));
      for (const header of ["Name", "Followers", "Added"]) {
        // "none", not absent: the columns are still sortable, just unsorted.
        expect(screen.getByRole("columnheader", { name: header }).getAttribute("aria-sort")).toBe(
          "none",
        );
      }
    });
  });
});

function queueRow(index: number) {
  return {
    id: `opp-${index}`,
    organisationId: `org-${index}`,
    organisationName: `Due Org ${index}`,
    product: null,
    stage: "contacted" as const,
    owner: null,
    nextActionAt: "2026-12-10T00:00:00.000Z",
    nextActionNote: `Call back ${index}`,
    lastContactedAt: null,
    quietSince: "2026-12-01T00:00:00.000Z",
    isStarred: false,
  };
}

describe("the follow-ups strip", () => {
  it("counts due and drifting, lists up to five due organisations, and links the queue", async () => {
    listOrganisations.mockResolvedValue(orgPage([ORG_ROW]));
    fetchDueQueue.mockResolvedValue({ ...EMPTY_QUEUE, rows: [0, 1, 2, 3, 4].map(queueRow), total: 7 });
    fetchDriftingQueue.mockResolvedValue({ ...EMPTY_QUEUE, total: 3 });

    render(await Page({ searchParams: Promise.resolve({}) }));

    const strip = await screen.findByRole("region", { name: "Follow-ups" });
    expect(strip).toHaveTextContent("7 due · 3 drifting");
    expect(fetchDueQueue).toHaveBeenCalledWith({}, 5);

    const due = within(strip).getAllByRole("listitem");
    expect(due).toHaveLength(5);
    const first = within(due[0]).getByRole("link", { name: "Due Org 0" });
    expect(first).toHaveAttribute("href", "/platform/crm/org-0");
    expect(due[0]).toHaveTextContent("Call back 0");
    // A fixed format in India time, the same on the server and in the browser.
    expect(due[0]).toHaveTextContent("10 Dec");

    expect(within(strip).getByRole("link", { name: /All follow-ups/ })).toHaveAttribute(
      "href",
      "/platform/crm/follow-ups",
    );
  });

  it("hides itself, never the list, when the queue read fails", async () => {
    listOrganisations.mockResolvedValue(orgPage([ORG_ROW]));
    fetchDueQueue.mockRejectedValue(new Error("platform-api down"));

    render(await Page({ searchParams: Promise.resolve({}) }));
    await act(async () => {});

    expect(screen.queryByRole("region", { name: "Follow-ups" })).toBeNull();
    expect(screen.getByText("Glebe Flowers")).toBeInTheDocument();
  });

  it("never holds up the list while the queue read hangs", async () => {
    listOrganisations.mockResolvedValue(orgPage([ORG_ROW]));
    fetchDueQueue.mockReturnValue(new Promise(() => {}));

    // The page itself must not wait on the strip: this resolves only if it doesn't.
    render(await Page({ searchParams: Promise.resolve({}) }));

    expect(screen.getByText("Glebe Flowers")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Follow-ups" })).toBeNull();
  });
});

describe("Import on the CRM page", () => {
  it("is not offered to a CRM editor without crm-import", async () => {
    listOrganisations.mockResolvedValue(orgPage([]));
    render(await Page({ searchParams: Promise.resolve({}) }));
    expect(screen.queryByRole("link", { name: "Import" })).toBeNull();
  });

  it("is offered to someone who holds crm-import", async () => {
    session.roles = ["read", "crm", "crm-import"];
    listOrganisations.mockResolvedValue(orgPage([]));
    render(await Page({ searchParams: Promise.resolve({}) }));
    expect(screen.getByRole("link", { name: "Import" })).toHaveAttribute("href", "/platform/crm-import");
  });
});
