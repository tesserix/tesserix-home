import { redirect } from "next/navigation";
import { consolePath } from "@tesserix/console-core";

type SearchParams = Record<string, string | string[] | undefined>;

/**
 * The leads list moved to `/platform/crm`. Old bookmarks, and import result
 * links (`?import=<id>`), land on the same rows: every param is carried over.
 */
export default async function OrganisationsRedirect({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}): Promise<never> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(await searchParams)) {
    for (const entry of Array.isArray(value) ? value : value === undefined ? [] : [value]) {
      params.append(key, entry);
    }
  }
  const qs = params.toString();
  const base = consolePath("platform.crm");
  redirect(qs ? `${base}?${qs}` : base);
}
