import { stringifyQuery } from "next/dist/server/server-route-utils";
import { formatUrl } from "next/dist/shared/lib/router/utils/format-url";
import { getPathMatch } from "next/dist/shared/lib/router/utils/path-match";
import { prepareDestination } from "next/dist/shared/lib/router/utils/prepare-destination";
import { describe, expect, it } from "vitest";
import nextConfig from "./next.config";

async function cspDirectives(): Promise<Record<string, string>> {
  const headerGroups = await nextConfig.headers!();
  const csp = headerGroups
    .flatMap((group) => group.headers)
    .find((header) => header.key === "Content-Security-Policy");

  return Object.fromEntries(
    csp!.value.split(";").map((directive) => {
      const [name, ...sources] = directive.trim().split(/\s+/);
      return [name, sources.join(" ")];
    }),
  );
}

/**
 * Resolve a request URL through the config's `redirects()` the way Next does.
 *
 * Deliberately Next's own `getPathMatch` + `prepareDestination` rather than a
 * hand-rolled matcher: the question these tests answer is "what will Next do
 * with this", and a reimplementation can only ever assert what the test author
 * already believed. Query-string preservation in particular is behaviour of
 * `prepareDestination`, not of anything in this repo.
 *
 * THE LAST THREE LINES MIRROR `resolve-routes.ts`'s redirect branch EXACTLY,
 * and it is worth saying why, because this is where the previous version of
 * this helper was wrong (#139).
 *
 * It called `prepareDestination({appendParamsToQuery: true})` and formatted the
 * result directly. That is the REWRITE path, not the redirect path. Next's
 * redirect branch passes `appendParamsToQuery: false` and then rebuilds
 * `search` from the merged query — because `prepareDestination` merges
 * `{...requestQuery, ...destinationQuery}` into `parsedDestination.query` but
 * leaves `parsedDestination.search` holding only the destination's OWN query
 * string, and `formatUrl` prefers `search` when it is set.
 *
 * The two agreed as long as no destination had a query string of its own — the
 * #199 destinations did not. The moment one does (`?source=mark8ly`), the old
 * helper reported the request's params as DROPPED when Next in fact carries
 * them. A test harness that answers the opposite of production about the one
 * behaviour it exists to check is worse than no harness, so it is fixed here
 * rather than worked around.
 *
 * Returns the absolute URL the browser is sent to, or null when nothing matches.
 */
async function resolveRedirect(url: string): Promise<string | null> {
  const [pathname, search = ""] = url.split("?");
  const query = Object.fromEntries(new URLSearchParams(search));

  for (const redirect of await nextConfig.redirects!()) {
    const match = getPathMatch(redirect.source, {
      removeUnnamedParams: true,
      strict: true,
    })(pathname);
    if (!match) continue;

    const { parsedDestination } = prepareDestination({
      appendParamsToQuery: false,
      destination: redirect.destination,
      params: match,
      query,
    });
    // `req` is only read for `initQuery` request metadata, which decides
    // whether a value gets percent-encoded. There is no request here, and a
    // plain object is what an unannotated one degrades to.
    const merged = stringifyQuery({} as never, parsedDestination.query);
    delete (parsedDestination as { query?: unknown }).query;
    parsedDestination.search = merged ? `?${merged}` : "";
    return formatUrl(parsedDestination);
  }
  return null;
}

describe("redirects", () => {
  it("still resolves the kept redirects", async () => {
    expect(await resolveRedirect("/launch")).toBe("/products");
  });
});

describe("renamed product pages", () => {
  it("sends the MediCare placeholder to Helivanta, the shipped hospital product", async () => {
    expect(await resolveRedirect("/products/medicare")).toBe("/products/helivanta");
  });
});

describe("content security policy", () => {
  it("no longer allows the retired OpenPanel script host", async () => {
    expect((await cspDirectives())["script-src"]).not.toContain(
      "analytics.tesserix.app",
    );
  });

  it("allows events to be posted to PostHog Cloud EU", async () => {
    expect((await cspDirectives())["connect-src"]).toContain(
      "https://eu.i.posthog.com",
    );
  });

  it("lets the Turnstile widget load and frame its challenge, and nothing more", async () => {
    const csp = await cspDirectives();
    for (const d of ["script-src", "frame-src"]) {
      expect(csp[d]).toContain("https://challenges.cloudflare.com");
    }
    expect(csp["connect-src"]).not.toContain("challenges.cloudflare.com");
  });
});

it("routes vending operators to dedicated sign-in", async () => {
  expect(await nextConfig.redirects!()).toContainEqual({
    source: "/vending-machine-checklist",
    destination: "https://questionnaire.tesserix.app/auth/vending-machine-checklist",
    permanent: false,
  });
});
