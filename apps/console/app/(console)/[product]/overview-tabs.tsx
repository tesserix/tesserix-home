import Link from "next/link";
import { consolePath, type ProductId } from "@tesserix/console-core";

// mark8ly is the only product, so the tab hrefs come from its route ids rather
// than being built from `product`; `product` is carried for when a second one
// has its own tab row.
const TABS = [
  { key: "overview", label: "Overview", href: consolePath("mark8ly.overview") },
  { key: "signups", label: "Signups", href: consolePath("mark8ly.signups") },
] as const;

/** The Overview / Signups tab row shown on both product pages. */
export function ProductOverviewTabs({
  active,
}: {
  product: ProductId;
  active: "overview" | "signups";
}) {
  return (
    <nav aria-label="Product sections" className="flex items-center gap-2">
      {TABS.map((tab) => {
        const current = tab.key === active;
        return (
          <Link
            key={tab.key}
            href={tab.href}
            aria-current={current ? "page" : undefined}
            className={
              current
                ? "rounded-full border border-foreground/20 bg-muted px-3 py-1 text-sm font-medium"
                : "rounded-full border border-transparent px-3 py-1 text-sm text-muted-foreground hover:border-foreground/20"
            }
          >
            {tab.label}
          </Link>
        );
      })}
    </nav>
  );
}
