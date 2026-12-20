// Support chat as platform-api serves it (module supportchat). The console never talks to a store directly:
// every call is the signed-in operator's, and the environment tab decides which queue it reads.

import { PlatformApiError, platformRequest } from "./platform-api";

export type ChatEnvironment = "production" | "development";
export type ChatStatus = "queued" | "active" | "closed";

export interface Chat {
  id: string;
  environment: ChatEnvironment;
  tenant_id: string;
  tenant_name: string;
  store_name: string;
  requester_id: string;
  requester_name: string;
  requester_email?: string;
  status: ChatStatus;
  close_reason?: string;
  assignee_id?: string;
  assignee_name?: string;
  queue_position?: number;
  queued_at: string;
  accepted_at?: string;
  closed_at?: string;
  customer_seen_at: string;
  agent_seen_at?: string;
  last_message_at: string;
  last_message?: string;
  reply_deadline?: string;
  created_at: string;
}

export interface Attachment {
  id: string;
  filename: string;
  content_type: string;
  size_bytes: number;
  status: "pending" | "scanning" | "clean" | "blocked" | "rejected";
}

export interface Message {
  id: number;
  chat_id: string;
  author_type: "customer" | "agent" | "system";
  author_name: string;
  body: string;
  client_id?: string;
  created_at: string;
  attachments?: Attachment[];
}

export interface Batch {
  events: { seq: number; chat_id: string; type: string; payload: Record<string, unknown> }[];
  cursor: number;
}

export const isEnvironment = (v: unknown): v is ChatEnvironment => v === "production" || v === "development";

const UUID = /^[0-9a-fA-F-]{36}$/;
export const isChatId = (v: unknown): v is string => typeof v === "string" && UUID.test(v);

function post(path: string, body: unknown): RequestInit {
  return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

export async function listChats(environment: ChatEnvironment, statuses: ChatStatus[] = []): Promise<{ chats: Chat[]; cursor: number }> {
  const q = new URLSearchParams({ environment });
  if (statuses.length) q.set("status", statuses.join(","));
  return (await platformRequest("support chats", `/v1/chats?${q}`)) as { chats: Chat[]; cursor: number };
}

export async function fetchThread(id: string): Promise<{ chat: Chat; messages: Message[] }> {
  return (await platformRequest("support chat", `/v1/chats/${id}`)) as { chat: Chat; messages: Message[] };
}

export async function watch(environment: ChatEnvironment, after: number, waitSeconds: number, agentName: string): Promise<Batch> {
  const q = new URLSearchParams({ environment, after: String(after), wait: String(waitSeconds) });
  // The name travels in a header so it never lands in URLs or access logs.
  return (await platformRequest("support chat stream", `/v1/chats/events?${q}`, { headers: { "X-Agent-Name": agentName } })) as Batch;
}

export const acceptChat = (id: string, agentName: string) => platformRequest("accept chat", `/v1/chats/${id}/accept`, post("", { agent_name: agentName }));
export const acceptNext = (environment: ChatEnvironment, agentName: string) =>
  platformRequest("accept next chat", "/v1/chats/accept-next", post("", { environment, agent_name: agentName })) as Promise<{ chat: Chat }>;
export const releaseChat = (id: string, agentName: string) => platformRequest("release chat", `/v1/chats/${id}/release`, post("", { agent_name: agentName }));
export const closeChat = (id: string, agentName: string) => platformRequest("close chat", `/v1/chats/${id}/close`, post("", { agent_name: agentName }));
export const sendReply = (id: string, agentName: string, body: string, clientId: string, attachmentIds: string[] = []) =>
  platformRequest("send reply", `/v1/chats/${id}/messages`, post("", { agent_name: agentName, body, client_id: clientId, attachment_ids: attachmentIds })) as Promise<{ message: Message }>;

export const requestUpload = (id: string, agentName: string, filename: string, contentType: string, sizeBytes: number) =>
  platformRequest("request upload", `/v1/chats/${id}/attachments`, post("", { agent_name: agentName, filename, content_type: contentType, size_bytes: sizeBytes })) as Promise<{
    attachment: Attachment; upload_url: string; upload_headers: Record<string, string>;
  }>;
export const completeUpload = (id: string, agentName: string, attachmentId: string) =>
  platformRequest("complete upload", `/v1/chats/${id}/attachments/${attachmentId}/complete`, post("", { agent_name: agentName })) as Promise<{ attachment: Attachment }>;
export const attachmentStatus = (id: string, attachmentId: string) =>
  platformRequest("attachment status", `/v1/chats/${id}/attachments/${attachmentId}`) as Promise<{ attachment: Attachment }>;
export const attachmentUrl = (id: string, attachmentId: string) =>
  platformRequest("attachment download", `/v1/chats/${id}/attachments/${attachmentId}/download`) as Promise<{ url: string }>;
export const sendTyping = (id: string, agentName: string, typing: boolean) =>
  platformRequest("typing", `/v1/chats/${id}/typing`, post("", { agent_name: agentName, typing }));

/** The platform's stable conflict code, e.g. CHAT_NOT_QUEUED, for the UI to branch on. */
export function chatErrorCode(error: unknown): string | undefined {
  return error instanceof PlatformApiError ? error.code : undefined;
}

const MESSAGES: Record<string, string> = {
  CHAT_NOT_QUEUED: "Another agent already took this chat.",
  CHAT_CLOSED: "This chat has ended.",
  CHAT_NOT_ACTIVE: "This chat is not in progress.",
  NOT_ASSIGNEE: "This chat belongs to another agent.",
  AGENT_AT_LIMIT: "You already have the maximum number of active chats. Finish one first.",
  QUEUE_EMPTY: "Nobody is waiting in the queue.",
};

export function chatErrorMessage(error: unknown, fallback: string): string {
  const code = chatErrorCode(error);
  return (code && MESSAGES[code]) || fallback;
}

/** What merchants see next to a reply: the first name, never an email address. */
export function agentName(session: { name?: string; email: string }): string {
  const raw = (session.name?.trim() || session.email.split("@")[0] || "Support").split(/\s+/)[0];
  return raw.slice(0, 60);
}
