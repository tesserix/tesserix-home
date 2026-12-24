// See page-header.tsx: @tesserix/web's table exports are client-only.
"use client";

import { SurfaceStateView } from "@/components/kit/states";
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from "@tesserix/web";
import type { SurfaceState } from "@/components/kit/surface-state";
import { costFormatter, tokenFormatter, type AiAgent } from "@/lib/ai-usage";

const HEAD = "h-9 px-3 py-2 font-medium";

function costLabel(agent: AiAgent): string {
  if (agent.requests === 0) return "—";
  if (agent.unpricedRequests === agent.requests) return "Unpriced";
  const cost = costFormatter(agent.costUsd);
  return agent.unpricedRequests > 0 ? `${cost} (partial)` : cost;
}

export function AgentsTable({
  agents,
  state,
  emptyMessage,
}: {
  agents: readonly AiAgent[];
  state: SurfaceState;
  emptyMessage: string;
}) {
  if (state.kind !== "ready") return <SurfaceStateView state={state} emptyMessage={emptyMessage} />;

  return (
    <div className="rounded-lg border">
      <Table>
        <TableCaption className="sr-only">AI agents and their usage</TableCaption>
        <TableHeader className="bg-muted/50 text-xs uppercase">
          <TableRow>
            <TableHead scope="col" className={`${HEAD} text-left`}>Agent</TableHead>
            <TableHead scope="col" className={`${HEAD} text-left`}>Product</TableHead>
            <TableHead scope="col" className={`${HEAD} text-left`}>Model</TableHead>
            <TableHead scope="col" className={`${HEAD} text-right`}>Requests</TableHead>
            <TableHead scope="col" className={`${HEAD} text-right`}>Tokens</TableHead>
            <TableHead scope="col" className={`${HEAD} text-right`}>Cost</TableHead>
            <TableHead scope="col" className={`${HEAD} text-left`}>Last seen (UTC)</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {agents.map((agent) => (
            <TableRow key={`${agent.product}/${agent.name}`} className="border-t align-top">
              <TableCell className="px-3 py-2">
                <div className="font-medium">{agent.title || agent.name}</div>
                {agent.title ? <div className="text-xs text-muted-foreground">{agent.name}</div> : null}
                {agent.registered ? (
                  <>
                    <div className="break-all text-xs text-muted-foreground">{agent.id}</div>
                    <div className="text-xs text-muted-foreground">
                      {[agent.releaseState, `v${agent.version}`].filter(Boolean).join(" · ")}
                    </div>
                  </>
                ) : (
                  <div className="text-xs text-muted-foreground">Not registered</div>
                )}
              </TableCell>
              <TableCell className="px-3 py-2">{agent.product}</TableCell>
              <TableCell className="px-3 py-2">{agent.model || "—"}</TableCell>
              <TableCell className="px-3 py-2 text-right tabular-nums">
                {agent.requests === 0 ? "Idle" : agent.requests.toLocaleString()}
              </TableCell>
              <TableCell className="px-3 py-2 text-right tabular-nums">
                {agent.requests === 0 ? "—" : tokenFormatter(agent.tokens)}
              </TableCell>
              <TableCell className="px-3 py-2 text-right tabular-nums">{costLabel(agent)}</TableCell>
              <TableCell className="whitespace-nowrap px-3 py-2 tabular-nums text-muted-foreground">
                {agent.lastSeen ? agent.lastSeen.slice(0, 19).replace("T", " ") : "—"}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
