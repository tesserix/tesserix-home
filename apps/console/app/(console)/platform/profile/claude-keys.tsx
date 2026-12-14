"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button, Input, Label } from "@tesserix/web";
import type { KeyRow } from "@/lib/crm-keys/agents";
import { issuePersonalKeyAction, revokePersonalKeyAction } from "./claude-key-actions";

const CONNECTOR_URL = "https://console.tesserix.app/api/mcp";

function claudeCodeCommand(key: string): string {
  return `claude mcp add --transport http crm ${CONNECTOR_URL} --header "Authorization: Bearer ${key}"`;
}

function desktopConfig(key: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        crm: {
          command: "npx",
          args: ["-y", "mcp-remote", CONNECTOR_URL, "--header", `Authorization: Bearer ${key}`],
        },
      },
    },
    null,
    2,
  );
}

/**
 * The signed-in person's keys for their own Claude. A key acts as them (with
 * their CRM access, re-checked on every use) and is recorded as "<email> via
 * Claude". Shown once, with setup lines for Claude Code and the desktop app.
 */
export function ClaudeKeys({ keys }: { keys: readonly KeyRow[] }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [label, setLabel] = useState("");
  const [fresh, setFresh] = useState<string | null>(null);

  const create = () =>
    startTransition(async () => {
      setError(null);
      const result = await issuePersonalKeyAction(label);
      if (!result.ok) return setError(result.message);
      setFresh(result.key);
      setLabel("");
      router.refresh();
    });

  const revoke = (id: string) =>
    startTransition(async () => {
      setError(null);
      const result = await revokePersonalKeyAction(id);
      if (!result.ok) return setError(result.message);
      router.refresh();
    });

  return (
    <section className="flex flex-col gap-3 border-t border-border pt-4">
      <div>
        <h2 className="text-sm font-medium">Claude keys</h2>
        <p className="mt-1 text-[13px] text-muted-foreground">
          Let your own Claude read and update the CRM as you. It can do only what you can, and its
          changes show as yours, via Claude.
        </p>
        <p className="mt-2 text-[13px] text-muted-foreground">
          <span className="font-medium text-foreground">Claude Duet, desktop and web:</span> add a custom
          connector with the URL <code className="font-mono">https://console.tesserix.app/api/mcp</code>, sign-in
          method OAuth, and Claude&apos;s published identity. You sign in with your console account; no key
          needed.
        </p>
        <p className="mt-1 text-[13px] text-muted-foreground">
          <span className="font-medium text-foreground">Claude Code:</span> create a key below and run the line
          it shows.
        </p>
      </div>

      {keys.length > 0 ? (
        <ul className="divide-y divide-border rounded-md border border-border">
          {keys.map((k) => (
            <li key={k.id} className="flex items-center justify-between gap-4 px-3 py-2 text-sm">
              <span>{k.label}</span>
              <span className="font-mono text-muted-foreground">{k.prefix}…</span>
              <span className="text-muted-foreground">
                {k.lastUsedAt ? `Last used ${k.lastUsedAt.toLocaleString()}` : "Never used"}
                {k.expiresAt ? ` · expires ${k.expiresAt.toLocaleDateString()}` : ""}
              </span>
              <Button
                size="sm"
                variant="outline"
                disabled={pending}
                aria-label={`Revoke ${k.label}`}
                onClick={() => revoke(k.id)}
              >
                Revoke
              </Button>
            </li>
          ))}
        </ul>
      ) : null}

      <div className="flex flex-wrap items-end gap-2">
        <div className="flex flex-col gap-1">
          <Label htmlFor="claude-key-name">Name</Label>
          <Input
            id="claude-key-name"
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            placeholder="e.g. Laptop"
            maxLength={60}
          />
        </div>
        <Button size="sm" disabled={pending} onClick={create}>
          Create key
        </Button>
      </div>

      {fresh ? (
        <div className="flex flex-col gap-2 rounded-md border border-border p-3">
          <p className="text-[13px]">
            Copy it now. You won&apos;t see this key again. It works for 90 days.
          </p>
          <p className="text-[13px] font-medium">Claude Code</p>
          <code className="block break-all rounded bg-muted px-2 py-1 font-mono text-xs">
            {claudeCodeCommand(fresh)}
          </code>
          <p className="text-[13px] font-medium">Claude desktop app (add to claude_desktop_config.json)</p>
          <pre className="overflow-x-auto rounded bg-muted px-2 py-1 font-mono text-xs">{desktopConfig(fresh)}</pre>
          <div className="flex gap-2">
            <Button size="sm" onClick={() => void navigator.clipboard?.writeText(fresh)}>
              Copy key
            </Button>
            <Button size="sm" variant="outline" onClick={() => setFresh(null)}>
              Done
            </Button>
          </div>
        </div>
      ) : null}

      {error ? <p className="text-[13px] text-destructive">{error}</p> : null}
    </section>
  );
}
