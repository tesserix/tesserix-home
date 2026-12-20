// Pure state for the agent workspace: how stream events change the chat list, what deserves an alert.

import type { Chat, ChatStatus, Message } from "./support-chat";

export const TYPING_TTL_MS = 5_000;
export const PRESENCE_WINDOW_MS = 60_000;

export interface WorkspaceState {
  chats: Record<string, Chat>;
  unread: Record<string, number>;
  typing: Record<string, number>;
}

export type Alert = { kind: "new-chat"; chat: Chat } | { kind: "message"; chat: Chat; message: Message };

export interface StreamEvent {
  seq: number;
  chat_id: string;
  type: string;
  payload: Record<string, unknown>;
}

export const initialState = (chats: readonly Chat[]): WorkspaceState => ({
  chats: Object.fromEntries(chats.map((c) => [c.id, c])),
  unread: {},
  typing: {},
});

/** Queue positions are derived, so they stay right as chats are accepted without another round trip. */
export function withPositions(chats: Record<string, Chat>): Chat[] {
  const waiting = Object.values(chats).filter((c) => c.status === "queued").sort((a, b) => a.queued_at.localeCompare(b.queued_at) || a.id.localeCompare(b.id));
  const pos = new Map(waiting.map((c, i) => [c.id, i + 1]));
  return Object.values(chats).map((c) => ({ ...c, queue_position: pos.get(c.id) }));
}

export type Bucket = "waiting" | "mine" | "others" | "closed";

export function bucketOf(chat: Chat, myId: string): Bucket {
  if (chat.status === "queued") return "waiting";
  if (chat.status === "closed") return "closed";
  return chat.assignee_id === myId ? "mine" : "others";
}

export function inBucket(chats: Record<string, Chat>, bucket: Bucket, myId: string): Chat[] {
  const rows = withPositions(chats).filter((c) => bucketOf(c, myId) === bucket);
  return bucket === "waiting"
    ? rows.sort((a, b) => a.queued_at.localeCompare(b.queued_at))
    : rows.sort((a, b) => b.last_message_at.localeCompare(a.last_message_at));
}

export function applyBatch(state: WorkspaceState, events: readonly StreamEvent[], selectedId: string | null, myId: string, now: number): { state: WorkspaceState; alerts: Alert[] } {
  const chats = { ...state.chats };
  const unread = { ...state.unread };
  const typing = { ...state.typing };
  const alerts: Alert[] = [];

  for (const ev of events) {
    const chat = ev.payload.chat as Chat | undefined;
    if (chat) chats[chat.id] = { ...chats[chat.id], ...chat };
    switch (ev.type) {
      case "chat.created":
        if (chat) alerts.push({ kind: "new-chat", chat });
        break;
      case "chat.released":
        if (chat) alerts.push({ kind: "new-chat", chat });
        break;
      case "message.created": {
        const message = ev.payload.message as Message | undefined;
        if (!message || !chat) break;
        delete typing[chat.id];
        if (message.author_type === "customer" && chat.id !== selectedId && chat.assignee_id === myId) {
          unread[chat.id] = (unread[chat.id] ?? 0) + 1;
          alerts.push({ kind: "message", chat, message });
        }
        break;
      }
      case "typing":
        if (ev.payload.party === "customer") {
          if (ev.payload.typing === true) typing[ev.chat_id] = now + TYPING_TTL_MS;
          else delete typing[ev.chat_id];
        }
        break;
      case "chat.closed":
        delete typing[ev.chat_id];
        break;
    }
  }
  return { state: { chats, unread, typing }, alerts };
}

export function customerOnline(chat: Chat, now: number): boolean {
  return chat.status !== "closed" && now - Date.parse(chat.customer_seen_at) < PRESENCE_WINDOW_MS;
}

export function waitLabel(since: string, now: number): string {
  const mins = Math.max(0, Math.floor((now - Date.parse(since)) / 60_000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m`;
  return `${Math.floor(mins / 60)}h ${mins % 60}m`;
}

export const CLOSE_LABEL: Record<string, string> = {
  resolved: "Resolved",
  customer_closed: "Closed by store",
  customer_timeout: "Timed out (30 min)",
  abandoned: "Left the queue",
};

export const STATUS_LABEL: Record<ChatStatus, string> = { queued: "Waiting", active: "Live", closed: "Ended" };
