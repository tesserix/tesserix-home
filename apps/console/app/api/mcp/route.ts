import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { verifyApiKey, type KeyPrincipal } from "@/lib/crm-keys/keys";
import { presentedKey } from "@/lib/crm-keys/presented";
import { verifyConnectorToken } from "@/lib/crm-keys/oauth";
import { WWW_AUTHENTICATE } from "@/lib/crm-keys/discovery";
import { consumeWrite } from "@/lib/crm-connector/rate-limit";
import {
  TOOL_DESCRIPTIONS,
  TOOL_INPUTS,
  WRITE_TOOLS,
  runTool,
  toolsFor,
  type ToolName,
} from "@/lib/crm-connector/tools";

/**
 * The CRM connector: one MCP endpoint for Muse, the morning audit and people's
 * own Claude (docs/superpowers/plans/2026-12-14-crm-connector.md).
 *
 * Stateless Streamable HTTP with JSON responses: each POST carries a CRM key,
 * builds a server holding only the tools that key may use, answers, and is
 * gone. The session gate and CSRF skip this path (middleware.ts, csrf.ts);
 * the key is the only authentication.
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** No or bad credential: 401 with the pointer that starts Claude's OAuth sign-in. */
const unauthorized = () => json(401, { error: "invalid or missing CRM key" }, { "www-authenticate": WWW_AUTHENTICATE });

const text = (value: unknown) => [{ type: "text" as const, text: JSON.stringify(value) }];

function serverFor(principal: KeyPrincipal): McpServer {
  const server = new McpServer({ name: "tesserix-crm", version: "1" });
  for (const tool of toolsFor(principal)) {
    server.registerTool(
      tool,
      { description: TOOL_DESCRIPTIONS[tool], inputSchema: TOOL_INPUTS[tool].shape },
      async (args: unknown) => run(principal, tool, args),
    );
  }
  return server;
}

async function run(principal: KeyPrincipal, tool: ToolName, args: unknown) {
  if (WRITE_TOOLS.has(tool)) {
    const allowed = await consumeWrite(principal.keyId).catch((cause: unknown) => {
      console.error("[crm-connector] could not count a write", {
        cause: cause instanceof Error ? cause.message : String(cause),
      });
      return null;
    });
    if (!allowed) return { isError: true, content: text({ error: "The CRM could not complete that. Try again shortly." }) };
    if (!allowed.ok) {
      return {
        isError: true,
        content: text({ error: `Rate limited: this key may make 60 changes a minute. Retry in ${allowed.retryAfterSeconds} s.` }),
      };
    }
  }
  const result = await runTool(principal, tool, args);
  return result.ok ? { content: text(result.data) } : { isError: true, content: text({ error: result.error }) };
}

export async function POST(request: Request): Promise<Response> {
  const key = presentedKey(request.headers);
  if (!key) return unauthorized();

  let principal: KeyPrincipal | null;
  try {
    // A CRM key (Muse, the audit, a pasted personal key) or a Claude OAuth token.
    principal = key.startsWith("txk_") ? await verifyApiKey(key) : await verifyConnectorToken(key);
  } catch (cause) {
    console.error("[crm-connector] could not verify a key", { cause: cause instanceof Error ? cause.message : String(cause) });
    return json(503, { error: "the CRM is unavailable; try again shortly" });
  }
  if (!principal) return unauthorized();

  const server = serverFor(principal);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}

/** Stateless: no server-sent event stream and no sessions to end. */
export async function GET(): Promise<Response> {
  return json(405, { error: "use POST" });
}

export const DELETE = GET;
