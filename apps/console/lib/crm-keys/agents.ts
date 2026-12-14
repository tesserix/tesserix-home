/**
 * The agents that may hold a CRM key, and the key row shape the console shows.
 * Client-safe (no server-only imports), so the agent keys page can render it.
 */
export const AGENTS = {
  muse: { label: "Muse" },
  "claude-audit": { label: "Claude audit" },
} as const;
export type AgentId = keyof typeof AGENTS;

export function isAgentId(value: string): value is AgentId {
  return Object.hasOwn(AGENTS, value);
}

/** A key as listed on screen: never its hash, never the key itself. */
export interface KeyRow {
  id: string;
  kind: "agent" | "personal";
  agent: AgentId | null;
  ownerEmail: string | null;
  label: string;
  prefix: string;
  createdBy: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  /** Personal keys lapse after 90 days; agent keys have no expiry. */
  expiresAt: Date | null;
}
