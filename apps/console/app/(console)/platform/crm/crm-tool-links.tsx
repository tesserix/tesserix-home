"use client";

import Link from "next/link";
import { Button } from "@tesserix/web";
import { consolePath } from "@tesserix/console-core";

/**
 * The CRM page's header door onto Import, for those who hold `crm-import`.
 * Do-not-contact is a CRM tab (`crm-tabs.tsx`), so it is not repeated here.
 *
 * ══ A CLIENT COMPONENT, FOR THE REASON `CatalogLink` IS ONE ══
 *
 * `page.tsx` is a server component and `@tesserix/web`'s `Button` is a value
 * export off a `"use client"` barrel; importing it there resolves to
 * `undefined` at render — the trap `page-header.tsx` documents at its own
 * import, which neither typecheck nor build catches.
 *
 * ══ `consolePath`, NOT A LITERAL ══
 *
 * The id is in the route registry with its capability declared. A hardcoded
 * `/platform/crm-import` here would be a second place the path lives, free
 * to drift from the one `visibleNav` gates on.
 */
export function CrmToolLinks({ canImport }: { canImport: boolean }) {
  if (!canImport) return null;
  return (
    <Button asChild size="sm" variant="outline">
      <Link href={consolePath("platform.crmImport")}>Import</Link>
    </Button>
  );
}
