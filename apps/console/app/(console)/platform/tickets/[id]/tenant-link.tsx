import Link from "next/link";
import { consolePath } from "@tesserix/console-core";

/**
 * "View tenant" — only mark8ly has a tenants surface in the console, so a
 * mark8ly ticket links there with the tenant id as the search, and a ticket
 * from any other source shows the id as plain text. No per-tenant route id
 * exists, and inventing one would put a surface in the palette that nothing
 * serves.
 *
 * A server component. It touches neither `@tesserix/web` nor React state, so
 * it needs no `"use client"` — and must not acquire one, since the page that
 * renders it is an RSC.
 */
export interface TenantLinkProps {
  productId: string;
  tenantId: string;
}

export function TenantLink({ productId, tenantId }: TenantLinkProps) {
  // `parseTicketDetail` lets `tenant_id` be absent (it coerces to ""), so a
  // ticket genuinely may have no tenant. Say so rather than linking nowhere.
  if (tenantId === "") {
    return <span className="text-muted-foreground">No tenant</span>;
  }

  if (productId !== "mark8ly") {
    return <span className="font-mono text-xs break-words">{tenantId}</span>;
  }

  return (
    <Link
      data-testid="tenant-link"
      href={`${consolePath("mark8ly.tenants")}?q=${encodeURIComponent(tenantId)}`}
      className="text-xs underline underline-offset-2 hover:text-foreground"
    >
      View tenant →
    </Link>
  );
}
