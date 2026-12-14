import { ConsolePageHeader } from "@/components/kit/page-header";
import { listKeys } from "@/lib/crm-keys/keys";
import { AgentKeysView } from "./agent-keys-view";

export const dynamic = "force-dynamic";

/**
 * Keys Muse and the morning audit use to reach the CRM connector
 * (`rotate-credentials`, enforced by the console layout gate and by each
 * action). Each agent's changes are recorded as `agent:<id>`.
 */
export default async function AgentKeysPage() {
  let keys: Awaited<ReturnType<typeof listKeys>> = [];
  let failed = false;
  try {
    keys = await listKeys({ kind: "agent" });
  } catch (cause) {
    failed = true;
    console.error("[console] failed to read agent keys", cause);
  }
  return (
    <div className="flex flex-col gap-6">
      <ConsolePageHeader
        title="Agent keys"
        description="Keys Muse and the morning CRM audit use to reach the CRM. A key is shown once, when you create it."
      />
      {failed ? (
        <p className="text-sm text-muted-foreground">Could not load the keys. Try again shortly.</p>
      ) : (
        <AgentKeysView keys={keys} />
      )}
    </div>
  );
}
