"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button, Callout, CalloutDescription } from "@tesserix/web";
import { AGENTS, type AgentId, type KeyRow } from "@/lib/crm-keys/agents";
import { issueAgentKeyAction, revokeAgentKeyAction } from "./actions";

/**
 * One section per agent: its active keys (by prefix only — the full key is
 * never stored) with Revoke, and Create key. A new key is shown once.
 */
export function AgentKeysView({ keys }: { keys: readonly KeyRow[] }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [fresh, setFresh] = useState<{ agent: AgentId; key: string } | null>(null);

  const create = (agent: AgentId) =>
    startTransition(async () => {
      setError(null);
      const result = await issueAgentKeyAction(agent);
      if (!result.ok) return setError(result.message);
      setFresh({ agent, key: result.key });
      router.refresh();
    });

  const revoke = (id: string) =>
    startTransition(async () => {
      setError(null);
      const result = await revokeAgentKeyAction(id);
      if (!result.ok) return setError(result.message);
      router.refresh();
    });

  return (
    <div className="flex flex-col gap-8">
      {error ? (
        <Callout variant="destructive">
          <CalloutDescription>{error}</CalloutDescription>
        </Callout>
      ) : null}
      {(Object.keys(AGENTS) as AgentId[]).map((agent) => {
        const agentKeys = keys.filter((k) => k.agent === agent);
        return (
          <section key={agent} className="flex flex-col gap-3">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold">{AGENTS[agent].label}</h2>
              <Button size="sm" variant="outline" disabled={pending} onClick={() => create(agent)}>
                Create key
              </Button>
            </div>
            {fresh?.agent === agent ? (
              <Callout>
                <CalloutDescription>
                  <span className="block">Copy it now. You won&apos;t see this key again.</span>
                  <code className="mt-2 block break-all rounded bg-muted px-2 py-1 font-mono text-sm">
                    {fresh.key}
                  </code>
                  <span className="mt-2 flex gap-2">
                    <Button size="sm" onClick={() => void navigator.clipboard?.writeText(fresh.key)}>
                      Copy
                    </Button>
                    <Button size="sm" variant="outline" onClick={() => setFresh(null)}>
                      Done
                    </Button>
                  </span>
                </CalloutDescription>
              </Callout>
            ) : null}
            {agentKeys.length === 0 ? (
              <p className="text-sm text-muted-foreground">No active keys.</p>
            ) : (
              <ul className="divide-y divide-border rounded-md border border-border">
                {agentKeys.map((k) => (
                  <li key={k.id} className="flex items-center justify-between gap-4 px-3 py-2 text-sm">
                    <span className="font-mono">{k.prefix}…</span>
                    <span className="text-muted-foreground">
                      Created by {k.createdBy} on {k.createdAt.toLocaleDateString()}
                    </span>
                    <span className="text-muted-foreground">
                      {k.lastUsedAt ? `Last used ${k.lastUsedAt.toLocaleString()}` : "Never used"}
                    </span>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={pending}
                      aria-label={`Revoke ${k.prefix}`}
                      onClick={() => revoke(k.id)}
                    >
                      Revoke
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        );
      })}
    </div>
  );
}
