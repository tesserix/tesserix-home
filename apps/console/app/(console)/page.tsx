import { EstateMap } from "@/components/estate-map";
import { ConsolePageHeader } from "@/components/kit/page-header";

export default function ConsoleHome() {
  return (
    <div className="flex flex-col gap-6">
      <ConsolePageHeader
        title="Platform"
        description="The estate at a glance."
      />
      {/* No stat tiles here. Tenants, stores and leads are MARK8LY's business
          numbers, and a platform home that leads with one product's figures is
          the mistake the console spec exists to correct. They belong in
          Mark8ly's own rail; DashboardView and fetchDashboard are kept for it.

          What replaces them is the cross-product ticket queue (#133), which is
          a platform-wide signal rather than one product's. */}
      <EstateMap />
    </div>
  );
}
