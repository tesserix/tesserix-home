import { resolveActors } from "@/lib/audit-actors";

/** Switch rows hold the operator's sub; show their name. `system:` actors (the AI cap) stay as they are. */
export async function nameActors<T extends { actor: string }>(switches: readonly T[]): Promise<T[]> {
  const subs = switches.map((s) => s.actor).filter((a) => !a.startsWith("system:"));
  const actors = await resolveActors(subs).catch(() => new Map<string, { label: string }>());
  return switches.map((s) => ({ ...s, actor: actors.get(s.actor)?.label ?? s.actor }));
}
