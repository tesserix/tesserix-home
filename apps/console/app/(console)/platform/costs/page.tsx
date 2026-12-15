import { ConsolePageHeader } from "@/components/kit/page-header";
import { getCostSnapshot } from "@/lib/costs/snapshot";
import { CostsView } from "./costs-view";

export const dynamic = "force-dynamic";

/**
 * The organisation's AWS bill per account and product (`billing`, enforced by
 * the console layout gate). Reads the stored snapshot; refreshes it from Cost
 * Explorer when it is 6 hours old (lib/costs/snapshot.ts).
 */
export default async function CostsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const one = (v: string | string[] | undefined) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const result = await getCostSnapshot();
  return (
    <div className="flex flex-col gap-6">
      <ConsolePageHeader
        title="Cloud costs"
        description="What each product costs to run on AWS, per account: this month so far and the last six months."
      />
      <CostsView result={result} filters={{ account: one(params.account), product: one(params.product) }} />
    </div>
  );
}
