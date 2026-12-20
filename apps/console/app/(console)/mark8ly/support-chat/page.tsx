import { notFound } from "next/navigation";
import Link from "next/link";
import { getCurrentSession, hasCapability } from "@tesserix/platform-auth";

import { ConsolePageHeader } from "@/components/kit/page-header";
import { SupportChatWorkspace } from "@/components/support-chat/workspace";
import { PlatformApiError } from "@/lib/platform-api";
import { isEnvironment, listChats, type Chat, type ChatEnvironment } from "@/lib/support-chat";

export const dynamic = "force-dynamic";
export const metadata = { title: "Support chat" };

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/** `/mark8ly/support-chat` — live conversations with store owners, per environment. */
export default async function SupportChatPage({ searchParams }: { searchParams: SearchParams }) {
  const { environment: selected } = await searchParams;
  if (selected !== undefined && !isEnvironment(selected)) notFound();
  const environment: ChatEnvironment = selected === "development" ? "development" : "production";

  const session = await getCurrentSession();
  const canRespond = !!session && hasCapability(session.roles, "respond") && (environment === "production" || hasCapability(session.roles, "platform"));

  let chats: Chat[] = [];
  let cursor = 0;
  let failure = "";
  try {
    const list = await listChats(environment);
    chats = list.chats;
    cursor = list.cursor;
  } catch (error) {
    const status = error instanceof PlatformApiError ? error.status : 0;
    failure = status === 403
      ? environment === "development" ? "Development chats require both platform and support access." : "Support access is required to read chats."
      : status === 401 ? "Sign in again to read chats." : "Chats could not be read. This is not an empty queue. Try again shortly.";
  }

  return (
    <div className="space-y-6">
      <ConsolePageHeader title="Support chat" description="Live conversations with store owners and their staff. Chats are kept for 30 days and close after 30 minutes without a reply." />
      <nav aria-label="Environment" className="flex gap-2">
        {(["production", "development"] as const).map((stage) => (
          <Link key={stage} href={`/mark8ly/support-chat?environment=${stage}`} aria-current={stage === environment ? "page" : undefined}
            className={stage === environment ? "rounded bg-foreground px-3 py-2 text-sm font-medium text-background" : "rounded border px-3 py-2 text-sm"}>
            {stage === "development" ? "Development" : "Production"}
          </Link>
        ))}
      </nav>
      {environment === "development" && <p className="text-sm font-medium">Development queue · Chats here come from development stores only.</p>}
      {failure ? (
        <p role="alert" className="text-sm text-red-700">{failure}</p>
      ) : (
        <SupportChatWorkspace key={environment} environment={environment} initialChats={chats} cursor={cursor} myId={session?.sub ?? ""} canRespond={canRespond} />
      )}
    </div>
  );
}
